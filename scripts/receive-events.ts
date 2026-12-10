import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { Webhook } from "standardwebhooks";
import { callbackUrl, maxWebhookBytes } from "../src/server/events/webhook.js";

async function main(): Promise<void> {
  const [callback, runId] = process.argv.slice(2);
  if (!callback || !runId) throw new Error("Usage: pnpm events:receiver <public HTTPS callback URL> <run_id>");
  const publicCallback = callbackUrl(callback);
  const mcp = process.env.MCP_URL ?? "http://127.0.0.1:8790/mcp";
  const port = Number(process.env.EVENT_RECEIVER_PORT ?? 8791);
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  const verifier = new Webhook(secret);
  const received = new Set<string>();
  const names = ["study.completed", "study.failed"];
  const registered: string[] = [];

  async function rpc(method: "events/subscribe" | "events/unsubscribe", name: string): Promise<void> {
    const response = await fetch(mcp, {
      method: "POST", signal: AbortSignal.timeout(15_000), redirect: "error",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params: {
        name, arguments: { run_id: runId }, delivery: {
          mode: "webhook", url: publicCallback.href, ...(method === "events/subscribe" && { secret }),
        },
      } }),
    }).catch(() => { throw new Error("Could not reach the MCP server."); });
    const text = await response.text();
    const json = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? text.split("\n").find((line) => line.startsWith("data: "))?.slice(6) : text;
    let reply;
    try {
      reply = json ? JSON.parse(json) : {};
    } catch {
      throw new Error("The MCP server returned an invalid response.");
    }
    if (response.ok && reply.result) return;
    const reason = reply.error?.data?.reason;
    const detail = typeof reason === "string" && /^[a-z_]{1,40}$/.test(reason) ? reason : `HTTP ${response.status}`;
    throw new Error(`${method} for ${name} failed (${detail}).`);
  }

  const receiver = createServer(async (request, response) => {
    if (request.method !== "POST" || request.url?.split("?")[0] !== publicCallback.pathname) {
      response.writeHead(404).end();
      return;
    }
    try {
      const chunks: Buffer[] = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        if (size > maxWebhookBytes) {
          response.writeHead(413).end();
          return;
        }
        chunks.push(Buffer.from(chunk));
      }
      const id = String(request.headers["webhook-id"] ?? "");
      const payload = verifier.verify(Buffer.concat(chunks), {
        "webhook-id": id,
        "webhook-timestamp": String(request.headers["webhook-timestamp"] ?? ""),
        "webhook-signature": String(request.headers["webhook-signature"] ?? ""),
      }) as { type?: string; challenge?: string; eventId?: string; name?: string };
      if (payload.type === "verification" && typeof payload.challenge === "string") {
        console.log("Verified signed callback.");
        response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify({ challenge: payload.challenge }));
        return;
      }
      if (payload.eventId !== id || !payload.name || !names.includes(payload.name)) {
        response.writeHead(400).end();
        return;
      }
      console.log(received.has(id) ? `Already received ${id}.` : `Verified ${payload.name} (${id}).`);
      received.add(id);
      response.writeHead(204).end();
    } catch {
      response.writeHead(400).end();
    }
  });

  const stop = async () => {
    await Promise.allSettled(registered.splice(0).map((name) => rpc("events/unsubscribe", name)));
    receiver.close();
  };
  receiver.listen(port, "127.0.0.1");
  await once(receiver, "listening");
  console.log(`Receiving on 127.0.0.1:${port}.`);
  try {
    for (const name of names) {
      await rpc("events/subscribe", name);
      registered.push(name);
    }
    console.log("Subscribed. Press Ctrl-C to unsubscribe and stop.");
    process.once("SIGINT", stop);
    process.once("SIGTERM", stop);
  } catch (error) {
    await stop();
    throw error;
  }
}

void main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : "The event receiver could not start.");
  process.exitCode = 1;
});
