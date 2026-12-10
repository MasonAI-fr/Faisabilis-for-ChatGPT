import type { Server } from "node:http";
import { join } from "node:path";
import { ProtocolError, ProtocolErrorCode, type McpServer, type ServerCapabilities } from "@modelcontextprotocol/server";
import { z } from "zod";
import { engineRunId } from "../../shared/contracts.js";
import type { Config } from "../config.js";
import { EngineError, type EngineClient } from "../engine.js";
import type { Store } from "../store.js";
import { eventDefinitions } from "./definitions.js";
import { StudyEvents } from "./service.js";
import { CallbackError, sameValue, type WebhookClient } from "./webhook.js";

const replayInput = z.strictObject({ run_id: engineRunId });
const reportPath = /^\/files\/event-reports\/(evt_[a-f0-9]{24})\.pdf$/;
const params = { params: z.unknown() };

export function createEventHandlers(
  config: Config, store: Store, engine: EngineClient, options: { now?: () => number; webhook?: WebhookClient },
) {
  const events = new StudyEvents(store, engine, config.publicUrl, join(config.dataDir, "server.log"), options.now, options.webhook);

  return {
    register(server: McpServer, principal: string): void {
      const rpc = server.server;
      // The capability is defined by the Events extension and is absent from the SDK's type.
      rpc.registerCapabilities({ events: {} } as ServerCapabilities & { events: Record<string, never> });
      rpc.setRequestHandler("events/list", { params: z.object({ cursor: z.string().nullish() }) }, () => ({
        events: eventDefinitions,
      }));
      rpc.setRequestHandler("events/subscribe", params, async (input) => {
        try {
          return await events.subscribe(principal, input);
        } catch (error) {
          if (error instanceof CallbackError) throw new ProtocolError(-32015, error.message, { reason: error.reason });
          throw error;
        }
      });
      rpc.setRequestHandler("events/unsubscribe", params, (input) => {
        try {
          events.unsubscribe(principal, input);
          return {};
        } catch (error) {
          if (error instanceof CallbackError) {
            throw new ProtocolError(ProtocolErrorCode.InvalidParams, "Invalid subscription identity.", { reason: error.reason });
          }
          throw error;
        }
      });
    },

    mount(http: Server): void {
      http.once("listening", () => events.start());
      http.once("close", () => events.stop());
    },

    async route(request: Request, pathname: string): Promise<Response | undefined> {
      if (pathname === "/dev/replay-event") {
        if (!config.devSecret) return new Response("Not found.", { status: 404 });
        if (request.method !== "POST") return new Response("Method not allowed.", { status: 405, headers: { Allow: "POST" } });
        if (!sameValue(request.headers.get("x-dev-secret") ?? "", config.devSecret)) {
          return new Response("Forbidden.", { status: 403 });
        }
        const input = replayInput.safeParse(await request.json().catch(() => undefined));
        if (!input.success) return Response.json({ status: "invalid_run_id" }, { status: 400 });
        try {
          const result = await events.replay(input.data.run_id);
          const status = result.status === "run_not_found" ? 404 : result.status === "not_finished" ? 409 : 200;
          return Response.json(result, { status });
        } catch (error) {
          if (error instanceof EngineError) return Response.json({ status: "engine_unavailable" }, { status: 503 });
          throw error;
        }
      }

      const eventId = reportPath.exec(pathname)?.[1];
      if (!eventId || (request.method !== "GET" && request.method !== "HEAD")) return undefined;
      const asset = store.eventReportAsset(eventId);
      if (asset === null) return new Response("Report not found.", { status: 404 });
      const pdf = await engine.eventReportPdf(asset, request.method).catch(() => undefined);
      if (pdf?.status === 404) {
        await pdf.body?.cancel();
        return new Response("Report not found.", { status: 404 });
      }
      if (!pdf?.ok || pdf.headers.get("content-type")?.split(";")[0] !== "application/pdf") {
        await pdf?.body?.cancel();
        return new Response("Report unavailable.", { status: 503 });
      }
      return new Response(pdf.body, { headers: {
        "Content-Type": "application/pdf", "Cache-Control": "private, max-age=1800", "X-Content-Type-Options": "nosniff",
      } });
    },
  };
}
