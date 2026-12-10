import { appendFile } from "node:fs/promises";
import { DEFAULT_MAX_REQUEST_BODY_SIZE } from "@modelcontextprotocol/server";
import { callbackErrorReasons } from "./events/webhook.js";

const methods = new Set([
  "initialize", "notifications/initialized", "notifications/cancelled", "notifications/progress", "ping", "server/discover",
  "tools/list", "tools/call", "resources/list", "resources/templates/list", "resources/read",
  "resources/subscribe", "resources/unsubscribe", "prompts/list", "prompts/get", "completion/complete",
  "logging/setLevel", "subscriptions/listen", "events/list", "events/subscribe", "events/unsubscribe", "events/poll", "events/stream",
]);
const safeReasons = new Set<string>(callbackErrorReasons);
const maxEventResponseBytes = 256 * 1024;
const maxBatchSize = 100;

type Call = { method: string; id?: string | number };

function object(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function decode(text: string | undefined): unknown {
  try {
    return text === undefined ? undefined : JSON.parse(text);
  } catch {
    return undefined;
  }
}

async function readText(message: Request | Response, maxBytes: number): Promise<string | undefined> {
  const reader = message.body?.getReader();
  if (!reader) return undefined;
  const decoder = new TextDecoder();
  let bytes = 0;
  let text = "";
  try {
    if (Number(message.headers.get("content-length")) > maxBytes) return undefined;
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return text + decoder.decode();
      bytes += value.byteLength;
      if (bytes > maxBytes) return undefined;
      text += decoder.decode(value, { stream: true });
    }
  } catch {
    return undefined;
  } finally {
    // A clone's cancellation can wait on the other branch, which the server still needs to use.
    void reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

function safeMethod(method: string): string {
  if (methods.has(method)) return method;
  return method.startsWith("events/") ? "events/unknown" : "unknown";
}

async function requestCalls(request: Request, inspectBody: boolean): Promise<Call[]> {
  if (inspectBody && request.method === "POST") {
    const parsed = decode(await readText(request.clone(), DEFAULT_MAX_REQUEST_BODY_SIZE));
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    if (messages.length <= maxBatchSize) {
      const calls = messages.map((message): Call => {
        const packet = object(message);
        if (typeof packet?.method !== "string") return { method: "unknown" };
        const id = typeof packet.id === "string" || typeof packet.id === "number" ? packet.id : undefined;
        return { method: safeMethod(packet.method), id };
      });
      if (calls.length && parsed !== undefined) return calls;
    }
  }
  const header = request.headers.get("MCP-Method");
  return [{ method: header ? safeMethod(header) : `HTTP ${request.method}` }];
}

async function eventReplies(response: Response): Promise<Array<Record<string, unknown>>> {
  const text = await readText(response.clone(), maxEventResponseBytes);
  if (text === undefined) return [];
  const frames = response.headers.get("content-type")?.startsWith("text/event-stream")
    ? text.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trim())
    : [text];
  return frames.flatMap((frame) => {
    const decoded = decode(frame);
    return (Array.isArray(decoded) ? decoded : [decoded]).map(object).filter((record) => record !== undefined);
  });
}

function eventOutcome(call: Call, replies: Array<Record<string, unknown>>, response?: Response) {
  const reply = replies.find((message) => message.id === call.id) ?? replies.find((message) => message.id === null);
  const error = object(reply?.error);
  if (typeof error?.code === "number") {
    const reason = object(error.data)?.reason;
    return { outcome: "rpc_error", rpc_code: error.code, reason: typeof reason === "string" && safeReasons.has(reason) ? reason : undefined };
  }
  if (reply && Object.hasOwn(reply, "result")) return { outcome: "ok" };
  return { outcome: response?.ok ? "no_rpc_result" : "http_error" };
}

export async function logMcpRequest(
  path: string, request: Request, inspectBody: boolean, respond: () => Promise<Response>,
): Promise<Response> {
  const timestamp = new Date().toISOString();
  const received = requestCalls(request, inspectBody);
  let response: Response | undefined;
  try {
    response = await respond();
    return response;
  } finally {
    try {
      const calls = await received;
      const replies = response && calls.some(({ method }) => method.startsWith("events/")) ? await eventReplies(response) : [];
      const lines = calls.map((call) => JSON.stringify({
        timestamp, method: call.method, http_status: response?.status ?? 500,
        ...(call.method.startsWith("events/") && eventOutcome(call, replies, response)),
      }));
      await appendFile(path, lines.join("\n") + "\n", { mode: 0o600 });
    } catch {
      console.error("Faisabilis could not write the MCP request log.");
    }
  }
}
