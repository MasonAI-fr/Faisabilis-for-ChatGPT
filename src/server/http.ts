import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { ReadableStream as NodeReadableStream } from "node:stream/web";
import { createMcpHandler, localhostAllowedOrigins, McpServer, validateOriginHeader } from "@modelcontextprotocol/server";
import { OpenAIExtensions } from "@openai/mcp-extensions/server";
import { registerAerialPreview } from "./aerial-preview.js";
import type { Config } from "./config.js";
import { EngineClient } from "./engine.js";
import { createEventHandlers } from "./events/index.js";
import type { WebhookClient } from "./events/webhook.js";
import { Geography } from "./geography.js";
import { logMcpRequest } from "./mcp-log.js";
import { instructions, registerTools } from "./register.js";
import { Store } from "./store.js";
import { Studies } from "./studies.js";
import { registerStudyResults } from "./tools/register.js";
import { StudyResults } from "./tools/study-results.js";

type Options = { engine?: EngineClient; geography?: Geography; now?: () => number; webhook?: WebhookClient };
const aerialPath = /^\/files\/aerial\/([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12})\.jpg$/;

export function createFaisabilisServer(config: Config, options: Options = {}) {
  const store = new Store(config.dataDir);
  const engine = options.engine ?? new EngineClient(config.engineUrl);
  const studies = new Studies(config, store, engine, options.geography ?? new Geography(), options.now);
  const events = createEventHandlers(config, store, engine, options);
  const results = new StudyResults(config, store);
  const mcp = createMcpHandler(() => {
    const server = new McpServer({ name: "faisabilis", title: "Faisabilis", version: "0.1.2" }, {
      instructions, logger: {},
    });
    new OpenAIExtensions(server);
    registerAerialPreview(server, config.publicUrl.origin);
    registerTools(server, studies);
    events.register(server, "demo");
    registerStudyResults(server, results, config.publicUrl.origin);
    return server;
  }, { legacy: "stateless", logger: {} });
  const origins = [config.publicUrl.hostname, "chatgpt.com", ...localhostAllowedOrigins()];
  const mcpLogPath = join(config.dataDir, "server.log");

  async function route(request: Request): Promise<Response> {
    const { pathname } = new URL(request.url);
    if (pathname === "/mcp") {
      const origin = validateOriginHeader(request.headers.get("Origin"), origins);
      const response = await logMcpRequest(mcpLogPath, request, origin.ok, async () => {
        if (!origin.ok) return new Response("Origin is not allowed.", { status: 403 });
        if (request.method === "OPTIONS") return new Response(null, { status: 204 });
        return mcp.fetch(request);
      });
      if (origin.ok && origin.origin) {
        response.headers.set("Access-Control-Allow-Origin", origin.origin);
        response.headers.set("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
        response.headers.set("Access-Control-Allow-Headers",
          "Content-Type, MCP-Protocol-Version, MCP-Session-Id, MCP-Method, MCP-Name, Last-Event-ID");
        response.headers.set("Access-Control-Expose-Headers", "MCP-Protocol-Version, MCP-Session-Id");
        response.headers.append("Vary", "Origin");
      }
      return response;
    }
    const eventResponse = await events.route(request, pathname);
    if (eventResponse) return eventResponse;
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed.", { status: 405, headers: { Allow: "GET, HEAD" } });
    }
    if (pathname === "/healthz") {
      const healthy = store.healthy() && await engine.healthy();
      return Response.json({ status: healthy ? "ok" : "unavailable" }, { status: healthy ? 200 : 503 });
    }
    const quoteId = aerialPath.exec(pathname)?.[1];
    if (quoteId && store.hasAerial(quoteId)) {
      const bytes = await readFile(join(config.dataDir, "aerial", `${quoteId}.jpg`)).catch((error: NodeJS.ErrnoException) => {
        if (error.code === "ENOENT") return undefined;
        throw error;
      });
      if (bytes) {
        return new Response(request.method === "HEAD" ? null : new Uint8Array(bytes), {
          headers: {
            "Content-Type": "image/jpeg", "Content-Length": String(bytes.length),
            "X-Content-Type-Options": "nosniff", "Cache-Control": "public, max-age=1800",
            "Access-Control-Allow-Origin": "*",
          },
        });
      }
    }
    return await results.file(request, pathname) ?? new Response("Not found.", { status: 404 });
  }

  const http = createServer(async (incoming, outgoing) => {
    try {
      const method = incoming.method ?? "GET";
      const headers = new Headers();
      for (const [key, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(", ") : value);
      }
      const url = new URL(config.publicUrl.origin);
      // Use the configured origin so request headers cannot modify generated URLs.
      const rawUrl = incoming.url ?? "/";
      if (!rawUrl.startsWith("/")) {
        outgoing.writeHead(400).end("Invalid request path.");
        return;
      }
      const request = new Request(url.origin + rawUrl, {
        method,
        headers,
        ...(!["GET", "HEAD"].includes(method)
          ? { body: Readable.toWeb(incoming) as ReadableStream, duplex: "half" } : {}),
      });
      const response = await route(request);
      outgoing.writeHead(response.status, Object.fromEntries(response.headers));
      if (response.body && method !== "HEAD") {
        const stream = Readable.fromWeb(response.body as NodeReadableStream<Uint8Array>);
        await pipeline(stream, outgoing);
      } else {
        outgoing.end();
      }
    } catch {
      if (outgoing.headersSent) outgoing.destroy();
      else outgoing.writeHead(500, { "Content-Type": "text/plain" }).end("Faisabilis could not complete this request.");
    }
  });
  events.mount(http);
  return { http, store };
}
