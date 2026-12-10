import assert from "node:assert/strict";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { Webhook } from "standardwebhooks";
import { createFakeEngine } from "../scripts/fake-engine.js";
import { readConfig } from "../src/server/config.js";
import { dataCenterDraft } from "../src/server/engine.js";
import { WebhookClient, type WebhookPost } from "../src/server/events/webhook.js";
import { createFaisabilisServer } from "../src/server/http.js";
import { localDay } from "../src/server/store.js";

type Rpc<Result> = { result?: Result; error?: { code: number; data?: { reason: string } } };
type Capabilities = { capabilities: { events: object; tools: object }; resultType?: string };
type Catalog = { events: Array<{
  name: string;
  description: string;
  delivery: string[];
  inputSchema: { type: string; additionalProperties: boolean; properties: { run_id: { type: string } } };
  payloadSchema: { type: string; additionalProperties: boolean; required: string[] };
}> };
type Subscription = { id: string; cursor: null; truncated: boolean; refreshBefore: string };
type Posted = { bytes: Buffer; headers: Record<string, string>; path: string };
const publicCallback = "https://callback.example.test/studies";
const protocolVersion = "2026-07-28";

async function listen(http: Server) {
  http.listen(0, "127.0.0.1");
  await once(http, "listening");
  const address = http.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

async function close(http: Server) {
  const closed = once(http, "close");
  http.close();
  http.closeAllConnections();
  await closed;
}

async function harness(t: TestContext, enableReplay = true) {
  let time = Date.now();
  const now = () => time;
  const path = await mkdtemp(join(tmpdir(), "faisabilis-events-"));
  const fake = createFakeEngine(now);
  const engineUrl = await listen(fake.http);
  const secret = `whsec_${randomBytes(32).toString("base64")}`;
  const devSecret = randomBytes(32).toString("base64url");
  const config = readConfig({
    DATA_DIR: path, ENGINE_URL: engineUrl, PUBLIC_URL: "https://faisabilis.example.test/mcp",
    DEV_SECRET: enableReplay ? devSecret : undefined,
  });
  const received = { verification: [] as Posted[], events: [] as Posted[], mismatch: false, mixedAddresses: false };
  const eventStatuses = new Map<string, number>();
  const post: WebhookPost = async (target, body, headers, _signal, verification) => {
    assert.equal(target.address, "8.8.8.8");
    const posted = { bytes: Buffer.from(body), headers, path: target.url.pathname };
    if (verification) {
      received.verification.push(posted);
      const payload = new Webhook(secret).verify(posted.bytes, headers) as { type: string; challenge: string };
      assert.equal(payload.type, "verification");
      assert.match(headers["webhook-id"] ?? "", /^msg_verification_/);
      return { status: 200, challenge: received.mismatch ? `${payload.challenge.slice(1)}x` : payload.challenge };
    }
    received.events.push(posted);
    const status = eventStatuses.get(posted.path) ?? 204;
    if (status === 0) throw new Error("Synthetic connection failure");
    return { status };
  };
  const lookup = async () => received.mixedAddresses ? [{ address: "8.8.8.8" }, { address: "192.168.1.1" }]
    : [{ address: "8.8.8.8" }];
  const options = { now, webhook: new WebhookClient(lookup, post, now) };
  let server = createFaisabilisServer(config, options);
  let origin = await listen(server.http);
  t.after(async () => {
    await close(server.http);
    server.store.close();
    await close(fake.http);
    await rm(path, { recursive: true, force: true });
  });

  let rpcId = 0;
  async function rpc<Result = unknown>(method: string, params: object = {}, modern = false): Promise<Rpc<Result>> {
    const meta = { "io.modelcontextprotocol/protocolVersion": protocolVersion, "io.modelcontextprotocol/clientCapabilities": {} };
    const response = await fetch(`${origin}/mcp`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...(modern && {
        "MCP-Protocol-Version": protocolVersion, "MCP-Method": method,
      }) },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params: modern ? { ...params, _meta: meta } : params }),
    });
    const body = await response.text();
    const packet = response.headers.get("content-type")?.startsWith("text/event-stream")
      ? body.split("\n").find((line) => line.startsWith("data: "))?.slice(6) : body;
    assert.ok(packet);
    return JSON.parse(packet) as Rpc<Result>;
  }

  function seedRun(status: "running" | "completed" | "cancelled" | "failed" = "running") {
    const stamp = new Date(now()).toISOString();
    const run = {
      run_uuid: randomUUID(), project_id: fake.state.runs.size + 1, status, current_step: "test",
      progress_pct: status === "completed" ? 100 : 0, created_at: stamp, updated_at: stamp, cancellable_until: stamp,
      ...(status === "completed" && { completed_at: stamp }), ...(status === "cancelled" && { cancelled_at: stamp }),
      ...(status === "failed" && { failed_at: stamp, error_message: "Échec de l’étude fictive." }),
    };
    fake.state.runs.set(run.run_uuid, run);
    const plot = { commune: "Commune fictive", insee: "40991", cadastral_ids: ["40991000AB0007"], map_url: "https://example.test/plot" };
    const draft = dataCenterDraft({ id: "40991000AB0007", commune: plot.commune, insee: plot.insee });
    const quoteId = randomUUID();
    server.store.saveQuote({ quote_id: quoteId, draft, plot, status: "studyable", credits: 5, created_at: now() });
    const attempt = server.store.startAttempt(now(), quoteId, 5);
    const day = localDay(now());
    server.store.admit(undefined, run.run_uuid, run.run_uuid, quoteId, day);
    const admitted = server.store.reusableStudy(run.run_uuid, day, quoteId);
    assert.ok(admitted);
    server.store.saveLaunch(admitted, run, 5, null, attempt, false);
    return run.run_uuid;
  }

  function read(query: string) {
    const db = new DatabaseSync(join(path, "plugin.db"), { readOnly: true });
    try {
      return db.prepare(query).all();
    } finally {
      db.close();
    }
  }

  function params(runId?: string, name = "study.completed", url = publicCallback) {
    return { name, arguments: runId ? { run_id: runId } : {}, delivery: { mode: "webhook", url, secret } };
  }

  async function replay(runId: string, authorized = true): Promise<{ code: number; status?: string; eventId?: string }> {
    const response = await fetch(`${origin}/dev/replay-event`, {
      method: "POST", headers: { "Content-Type": "application/json", ...(authorized && { "x-dev-secret": devSecret }) },
      body: JSON.stringify({ run_id: runId }),
    });
    if (!response.ok) return { code: response.status };
    return { code: response.status, ...(await response.json() as { status: string; eventId: string }) };
  }

  return {
    rpc, params, seedRun, read, replay, received, now, fake: fake.state, secret, eventStatuses,
    advance: (ms: number) => { time += ms; },
    fetch: (pathname: string, init?: RequestInit) => fetch(`${origin}${pathname}`, init),
    log: () => readFile(join(path, "server.log"), "utf8"),
    restart: async () => {
      await close(server.http);
      server.store.close();
      server = createFaisabilisServer(config, options);
      origin = await listen(server.http);
    },
  };
}

async function waitFor(predicate: () => boolean | Promise<boolean>) {
  for (let attempt = 0; attempt < 100; attempt++) {
    if (await predicate()) return;
    await setTimeout(10);
  }
  assert.ok(await predicate(), "the watcher did not deliver the event");
}

test("both MCP protocol eras advertise events and list the two webhook schemas on /mcp", async (t) => {
  const h = await harness(t, false);
  const legacy = await h.rpc<Capabilities>("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "events-test", version: "1.0.0" },
  });
  assert.deepEqual(legacy.result?.capabilities.events, {});
  assert.ok(legacy.result?.capabilities.tools);
  const modern = await h.rpc<Capabilities>("server/discover", {}, true);
  assert.deepEqual(modern.result?.capabilities.events, {});
  assert.equal(modern.result?.resultType, "complete");
  const expected = ["study.completed", "study.failed"];
  for (const useModern of [false, true]) {
    for (const params of [{}, { cursor: null }]) {
      const { result } = await h.rpc<Catalog>("events/list", params, useModern);
      assert.ok(result);
      assert.deepEqual(result.events.map(({ name }) => name), expected);
      for (const event of result.events) {
        assert.deepEqual(Object.keys(event), ["name", "description", "delivery", "inputSchema", "payloadSchema"]);
        assert.ok(event.description);
        assert.deepEqual(event.delivery, ["webhook"]);
        for (const schema of [event.inputSchema, event.payloadSchema]) {
          assert.equal(schema.type, "object");
          assert.equal(schema.additionalProperties, false);
          assert.equal(Object.hasOwn(schema, "$schema"), false);
        }
        assert.equal(event.inputSchema.properties.run_id.type, "string");
        assert.ok(event.payloadSchema.required.includes("run_id"));
      }
    }
  }
  assert.deepEqual(await h.replay("absent"), { code: 404 });
});

test("the local MCP log records each method and event outcome without request data", async (t) => {
  const h = await harness(t);
  const headers = { "Content-Type": "application/json", Accept: "application/json, text/event-stream" };
  const batch = await h.fetch("/mcp", {
    method: "POST", headers, body: JSON.stringify([
      { jsonrpc: "2.0", id: "sensitive-request-id", method: "tools/list" },
      { jsonrpc: "2.0", id: 2, method: "events/list", params: { cursor: null } },
    ]),
  });
  assert.equal(batch.status, 200);
  await batch.text();

  const valid = h.params();
  await h.rpc("events/subscribe", { ...valid, delivery: { ...valid.delivery, secret: "bad-format" } });
  await h.rpc("events/subscribe", valid, true);
  const { secret: _secret, ...destination } = valid.delivery;
  await h.rpc("events/unsubscribe", { ...valid, delivery: destination });
  await h.rpc("events/list", { cursor: true }, true);
  await h.rpc(`events/${h.secret}`);
  const denied = await h.fetch("/mcp", {
    method: "POST", headers: { ...headers, Origin: "https://other.example.test", "MCP-Method": "events/subscribe" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "events/subscribe", params: valid }),
  });
  assert.equal(denied.status, 403);

  const log = await h.log();
  for (const data of [h.secret, "bad-format", publicCallback, "sensitive-request-id", "study.completed"]) {
    assert.equal(log.includes(data), false);
  }
  const entries = log.trim().split("\n").map((line) => {
    const { timestamp, ...entry } = JSON.parse(line);
    assert.ok(Number.isFinite(Date.parse(timestamp)));
    return entry;
  });
  assert.deepEqual(entries, [
    { method: "tools/list", http_status: 200 },
    { method: "events/list", http_status: 200, outcome: "ok" },
    { method: "events/subscribe", http_status: 200, outcome: "rpc_error", rpc_code: -32015, reason: "invalid_secret" },
    { method: "events/subscribe", http_status: 200, outcome: "ok" },
    { method: "events/unsubscribe", http_status: 200, outcome: "ok" },
    { method: "events/list", http_status: 200, outcome: "rpc_error", rpc_code: -32602 },
    { method: "events/unknown", http_status: 200, outcome: "rpc_error", rpc_code: -32601 },
    { method: "events/subscribe", http_status: 403, outcome: "http_error" },
  ]);
});

test("a valid public callback and a signed challenge are required before storing a subscription", async (t) => {
  const h = await harness(t);
  const valid = h.params();
  for (const secret of [undefined, "bad-format", `whsec_${randomBytes(23).toString("base64")}`, `${h.secret}=`]) {
    const { error } = await h.rpc("events/subscribe", { ...valid, delivery: { ...valid.delivery, secret } });
    assert.equal(error?.code, -32015);
    assert.equal(error.data?.reason, "invalid_secret");
  }
  for (const url of ["https://127.0.0.1/", "https://10.0.1.1/", "https://169.254.169.254/", "https://[::1]/", "https://[::ffff:127.0.0.1]/"]) {
    const { error } = await h.rpc("events/subscribe", h.params(undefined, "study.completed", url), true);
    assert.equal(error?.code, -32015);
    assert.equal(error.data?.reason, "non_public_address");
  }
  h.received.mixedAddresses = true;
  assert.equal((await h.rpc("events/subscribe", valid)).error?.data?.reason, "non_public_address");
  h.received.mixedAddresses = false;
  assert.equal(h.received.verification.length, 0);

  h.received.mismatch = true;
  assert.equal((await h.rpc("events/subscribe", valid)).error?.data?.reason, "challenge_failed");
  assert.equal(h.received.verification.length, 1);
  assert.equal(h.read("SELECT id FROM subscriptions").length, 0);
  assert.equal(h.read("SELECT event_id FROM deliveries").length, 0);

  h.received.mismatch = false;
  const first = (await h.rpc<Subscription>("events/subscribe", valid)).result;
  assert.ok(first);
  assert.match(first.id, /^sub_[\da-f]{64}$/);
  assert.equal(first.cursor, null);
  assert.equal(first.truncated, false);
  const refresh = (await h.rpc<Subscription>("events/subscribe", {
    ttlMs: 90_000, delivery: { url: valid.delivery.url, secret: h.secret, mode: "webhook" }, name: valid.name,
  }, true)).result;
  assert.ok(refresh);
  assert.equal(first.id, refresh.id);
  assert.equal(refresh.refreshBefore, new Date(h.now() + 90_000).toISOString());
  assert.equal(h.received.verification.length, 2);
  assert.equal(h.received.verification[1]?.headers["X-MCP-Subscription-Id"], first.id);
  assert.equal(h.read("SELECT id FROM subscriptions").length, 1);
});

test("retries keep the same signed event bytes across restart and acknowledged replays are idempotent", async (t) => {
  const h = await harness(t);
  const runId = h.seedRun("completed");
  const params = h.params();
  assert.ok((await h.rpc("events/subscribe", params)).result);
  assert.deepEqual(await h.replay(runId, false), { code: 403 });
  h.eventStatuses.set("/studies", 503);
  const first = await h.replay(runId);
  assert.equal(first.status, "pending");
  assert.equal(first.eventId, `evt_${createHash("sha256").update(`${runId}:study.completed`).digest("hex").slice(0, 24)}`);
  assert.equal((await h.replay(runId)).status, "pending");
  const original = h.received.events[0];
  assert.ok(original);
  assert.equal(h.received.events.length, 1);

  h.advance(15_000);
  h.eventStatuses.set("/studies", 0);
  assert.equal((await h.replay(runId)).status, "pending");
  assert.equal(h.received.events.length, 2);
  h.advance(29_999);
  assert.equal((await h.replay(runId)).status, "pending");
  assert.equal(h.received.events.length, 2);
  h.advance(1);
  h.eventStatuses.delete("/studies");
  await h.restart();
  await waitFor(() => h.read("SELECT event_id FROM deliveries WHERE result = 'delivered'").length === 1);

  const retry = h.received.events[2];
  assert.ok(retry);
  for (const attempt of h.received.events) {
    assert.deepEqual(attempt.bytes, original.bytes);
    assert.equal(attempt.headers["webhook-id"], original.headers["webhook-id"]);
  }
  assert.notEqual(retry.headers["webhook-timestamp"], original.headers["webhook-timestamp"]);
  assert.notEqual(retry.headers["webhook-signature"], original.headers["webhook-signature"]);
  const verifier = new Webhook(h.secret);
  const payload = verifier.verify(retry.bytes, retry.headers) as {
    eventId: string; name: string; data: { best_option: object; url: string; status: string; run_id: string };
  };
  assert.deepEqual(verifier.verify(original.bytes, original.headers), payload);
  assert.equal(payload.name, "study.completed");
  assert.equal(payload.data.status, "completed");
  assert.equal(payload.data.run_id, runId);
  assert.deepEqual(payload.data.best_option, { name: "Option de test 2", it_power_mw: 16, total_power_mw: 24, connection_voltage_kv: 20 });
  const pdf = await h.fetch(new URL(payload.data.url).pathname);
  assert.equal(pdf.headers.get("content-type"), "application/pdf");
  assert.match(await pdf.text(), /^%PDF/);
  assert.equal((await h.replay(runId)).status, "already_delivered");
  assert.equal(h.read("SELECT event_id FROM events").length, 1);
  assert.equal(h.read("SELECT attempt FROM deliveries").length, 3);
  assert.equal(h.received.events.length, 3);

  const readDeliveryLog = async () => (await h.log()).trim().split("\n").map((line) => JSON.parse(line))
    .filter(({ type }) => type === "event_delivery");
  await waitFor(async () => (await readDeliveryLog()).length === 3);
  const attempts = (await readDeliveryLog()).map(({ timestamp: _timestamp, ...entry }) => entry);
  assert.deepEqual(attempts, [503, null, 204].map((http_status, index) => ({
    type: "event_delivery", event_name: "study.completed", run_id: runId, event_id: first.eventId,
    attempt: index + 1, http_status,
  })));
  const log = await h.log();
  assert.equal(log.includes(h.secret), false);
  assert.equal(log.includes(original.bytes.toString()), false);
});

test("subscribing after completion delivers the same event before and after the watcher has stored it", async (t) => {
  const h = await harness(t);
  const runId = h.seedRun("completed");
  assert.equal(h.read("SELECT event_id FROM events").length, 0);

  assert.ok((await h.rpc("events/subscribe", h.params(runId))).result);
  await waitFor(() => h.read("SELECT event_id FROM deliveries WHERE result = 'delivered'").length === 1);
  assert.ok((await h.rpc("events/subscribe", h.params(runId, "study.completed", `${publicCallback}/later`))).result);
  await waitFor(() => h.read("SELECT event_id FROM deliveries WHERE result = 'delivered'").length === 2);

  const [first, late] = h.received.events;
  assert.ok(first && late);
  assert.deepEqual(late.bytes, first.bytes);
  assert.equal(late.headers["webhook-id"], first.headers["webhook-id"]);
  const payload = new Webhook(h.secret).verify(late.bytes, late.headers) as { name: string; data: { run_id: string; status: string } };
  assert.equal(payload.name, "study.completed");
  assert.equal(payload.data.run_id, runId);
  assert.equal(payload.data.status, "completed");
  assert.equal(h.read("SELECT event_id FROM events").length, 1);
});

test("late run-specific subscribers receive only the matching terminal event", async (t) => {
  const h = await harness(t);
  const runId = h.seedRun("failed");
  assert.equal((await h.replay(runId)).status, "no_subscribers");
  assert.ok((await h.rpc("events/subscribe", h.params(runId))).result);
  assert.ok((await h.rpc("events/subscribe", h.params(undefined, "study.failed"))).result);
  const failed = h.params(runId, "study.failed");
  assert.ok((await h.rpc("events/subscribe", failed)).result);
  await waitFor(() => h.read("SELECT event_id FROM deliveries WHERE result = 'delivered'").length === 1);
  const event = h.received.events[0];
  assert.ok(event);
  const payload = new Webhook(h.secret).verify(event.bytes, event.headers) as { data: { message: string; status: string } };
  assert.equal(payload.data.message, "Échec de l’étude fictive.");
  assert.equal(payload.data.status, "failed");
  assert.equal(h.read("SELECT event_id FROM events").length, 1);

  const { name, arguments: args, delivery: { mode, url } } = failed;
  const unsub = { name, arguments: args, delivery: { mode, url } };
  assert.deepEqual((await h.rpc("events/unsubscribe", unsub)).result, {});
  assert.deepEqual((await h.rpc("events/unsubscribe", unsub)).result, {});
  assert.equal(h.read("SELECT id FROM subscriptions WHERE active = 0").length, 1);
  assert.equal((await h.replay(runId)).status, "already_delivered");
});

test("the watcher sends cancelled runs and honors permanent callback failures and the retry limit", async (t) => {
  const h = await harness(t);
  const runId = h.seedRun("cancelled");
  for (const [suffix, status] of [["gone", 410], ["too-big", 413], ["busy", 503]] as const) {
    h.eventStatuses.set(`/studies/${suffix}`, status);
    assert.ok((await h.rpc("events/subscribe", h.params(undefined, "study.failed", `${publicCallback}/${suffix}`))).result);
  }
  await h.restart();
  await waitFor(() => h.read("SELECT attempt FROM deliveries WHERE finished_at IS NOT NULL").length === 3);
  const finished = h.received.events[0];
  assert.ok(finished);
  const payload = new Webhook(h.secret).verify(finished.bytes, finished.headers) as { data: { status: string } };
  assert.equal(payload.data.status, "cancelled");
  assert.equal(h.read("SELECT id FROM subscriptions WHERE active = 0").length, 1);
  for (const interval of [15_000, 30_000, 60_000, 120_000, 240_000]) {
    h.advance(interval);
    await h.replay(runId);
  }
  assert.equal(h.received.events.filter(({ path }) => path.endsWith("/busy")).length, 5);
  assert.equal(h.received.events.filter(({ path }) => path.endsWith("/gone")).length, 1);
  assert.equal(h.received.events.filter(({ path }) => path.endsWith("/too-big")).length, 1);
  assert.equal((await h.replay(runId)).status, "failed");
});
