import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { createFakeEngine } from "../scripts/fake-engine.js";
import { smokeEngine } from "../scripts/smoke-engine.js";
import {
  cancelStudyOutput, checkPlotOutput, launchStudyOutput, listStudiesOutput, studyStatusOutput,
} from "../src/shared/contracts.js";
import { readConfig } from "../src/server/config.js";
import { dataCenterDraft, EngineClient, EngineError } from "../src/server/engine.js";
import { Geography } from "../src/server/geography.js";
import { createFaisabilisServer } from "../src/server/http.js";

const reference = { commune: "Pont-des-Pins", section: "ab", number: "7" };
const commune = { code: "40991", nom: "Pont-des-Pins", departement: { nom: "Département fictif" } };
const parcelId = "40991000AB0007";
const officialImage = Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]);

function publicServices(input: RequestInfo | URL): Promise<Response> {
  const url = new URL(input instanceof Request ? input.url : input);
  if (url.hostname === "geo.api.gouv.fr") {
    if (url.pathname === `/communes/${commune.code}`) return Promise.resolve(Response.json(commune));
    const name = url.searchParams.get("nom");
    switch (name) {
      case commune.nom: return Promise.resolve(Response.json([commune, { ...commune, code: "40993", nom: "Pont-des-Pins-Port" }]));
      case "Pont": return Promise.resolve(Response.json([commune, { ...commune, code: "40992", nom: "Pont-des-Roches" }]));
      default: return Promise.resolve(Response.json([]));
    }
  }
  if (url.hostname === "apicarto.ign.fr") {
    assert.equal(url.searchParams.get("code_insee"), commune.code);
    assert.equal(url.searchParams.get("section"), "AB");
    const number = url.searchParams.get("numero");
    const found = number !== null && ["0007", "0008", "0009"].includes(number);
    return Promise.resolve(Response.json({
      features: found ? [{
        properties: { idu: `40991000AB${number}`, contenance: 12345 },
        geometry: {
          type: "MultiPolygon",
          coordinates: [[[[1.1, 43.1], [1.101, 43.1], [1.101, 43.101], [1.1, 43.101], [1.1, 43.1]]]],
        },
      }] : [],
    }));
  }
  assert.equal(url.hostname, "data.geopf.fr");
  assert.equal(url.searchParams.get("LAYERS"), "ORTHOIMAGERY.ORTHOPHOTOS");
  assert.equal(url.searchParams.get("CRS"), "EPSG:4326");
  const bounds = url.searchParams.get("BBOX")?.split(",").map(Number);
  assert.ok(bounds?.[0] && bounds[1] && bounds[2] && bounds[3]);
  assert.ok(bounds[0] < 43.1 && bounds[1] < 1.1 && bounds[2] > 43.101 && bounds[3] > 1.101);
  return Promise.resolve(new Response(officialImage, { headers: { "Content-Type": "image/jpeg" } }));
}

async function listen(server: Server): Promise<URL> {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return new URL(`http://127.0.0.1:${address.port}`);
}

function close(server: Server): Promise<void> {
  return new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  });
}

async function harness(t: TestContext, { limit = 3, startAt = new Date(2026, 0, 15, 10).getTime() } = {}) {
  const dir = await mkdtemp(join(tmpdir(), "faisabilis-core-"));
  let now = startAt;
  const fake = createFakeEngine(() => now);
  const engineUrl = await listen(fake.http);
  const config = readConfig({
    DATA_DIR: dir, ENGINE_URL: engineUrl.origin, PUBLIC_URL: "https://preview.example.test/mcp",
    DAILY_STUDY_LIMIT: String(limit),
  });
  const engine = new EngineClient(config.engineUrl, 500);
  const options = { engine, geography: new Geography(publicServices), now: () => now };
  let server = createFaisabilisServer(config, options);
  let base = await listen(server.http);
  t.after(async () => {
    await close(server.http);
    server.store.close();
    await close(fake.http);
    await rm(dir, { recursive: true, force: true });
  });
  let rpcId = 0;
  async function rpc(method: string, params: object = {}, headers: Record<string, string> = {}) {
    const response = await fetch(new URL("/mcp", base), {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++rpcId, method, params }),
    });
    const text = await response.text();
    assert.equal(response.status, 200, text);
    const data = response.headers.get("Content-Type")?.startsWith("text/event-stream")
      ? text.split("\n").find((line) => line.startsWith("data: "))?.slice(6) : text;
    assert.ok(data, text);
    const packet = JSON.parse(data) as { error?: object; result?: unknown };
    assert.ok(packet.result, JSON.stringify(packet.error));
    return packet.result;
  }
  const call = async (name: string, args = {}): Promise<CallToolResult> => await rpc("tools/call", { name, arguments: args }) as CallToolResult;
  return {
    call, rpc, fetch: (path: string, opts?: RequestInit) => fetch(new URL(path, base), opts),
    fake: fake.state,
    engine,
    tick: (ms: number) => { now += ms; },
    check: async (input = reference) => checkPlotOutput.parse((await call("check_plot", input)).structuredContent),
    attempts: () => {
      const db = new DatabaseSync(join(dir, "plugin.db"), { readOnly: true });
      try {
        return db.prepare("SELECT outcome FROM launch_attempts ORDER BY id").all().map((row) => row.outcome);
      } finally {
        db.close();
      }
    },
    restart: async () => {
      await close(server.http);
      server.store.close();
      server = createFaisabilisServer(config, options);
      base = await listen(server.http);
    },
  };
}

function expectError(result: CallToolResult, pattern: RegExp): void {
  assert.equal(result.isError, true, JSON.stringify(result.structuredContent));
  assert.equal(result.content?.[0]?.type, "text");
  if (result.content?.[0]?.type === "text") assert.match(result.content[0].text, pattern);
}

test("engine smoke releases its preparation if full response parsing fails", async (t) => {
  const fake = createFakeEngine();
  const engine = new EngineClient(await listen(fake.http));
  t.after(() => close(fake.http));
  fake.state.malformedPreparationPreview = true;
  const draft = dataCenterDraft({ id: parcelId, commune: commune.nom, insee: commune.code });
  await assert.rejects(
    smokeEngine(engine, draft, { lon: 1.1, lat: 43.1 }, () => {}),
    (error) => error instanceof EngineError && error.kind === "invalid_response",
  );
  assert.equal(fake.state.recoverCalls, 1);
  assert.equal(fake.state.releases, 1);
  assert.equal([...fake.state.preparations.values()][0]?.status, "released");
  assert.equal(fake.state.runCalls, 0);
});

test("MCP exposes the registered tools and sends workflow instructions on initialize", async (t) => {
  const h = await harness(t);
  const initialization = await h.rpc("initialize", {
    protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "phase-one-tests", version: "1.0.0" },
  }) as { instructions?: string; capabilities: { experimental?: Record<string, unknown> } };
  const instructions = initialization.instructions?.slice(0, 512) ?? "";
  for (const clause of [
    /what can be built on a plot in France/, /data center study is available in ChatGPT today/,
    /check_plot/, /Only a study can say what is allowed/, /document and page/, /plot and price/, /approval for each launch_study/,
    /For monitoring requests, subscribe to study\.completed and study\.failed for the run_id/, /confirm once/, /End the turn/,
    /study_status only when asked/, /Do not poll or search the web/,
  ]) {
    assert.match(instructions, clause);
  }
  assert.match(initialization.instructions ?? "", /Reuse a matching study reported by already_studied/);
  assert.match(initialization.instructions ?? "", /read summary, rules and power with get_study/);
  const settings = { readTool: "settings.read", updateTool: "settings.update" };
  assert.deepEqual(initialization.capabilities.experimental?.["openai/settings"], settings);
  const discovery = await h.rpc("server/discover", {
    _meta: {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientInfo": { name: "phase-four-tests", version: "1.0.0" },
      "io.modelcontextprotocol/clientCapabilities": {},
    },
  }, { "MCP-Protocol-Version": "2026-07-28", "MCP-Method": "server/discover" }) as {
    capabilities: { extensions?: Record<string, unknown> };
  };
  assert.deepEqual(discovery.capabilities.extensions?.["openai/settings"], settings);
  const { tools } = await h.rpc("tools/list") as {
    tools: Array<{ name: string; title?: string; description?: string; inputSchema?: object; outputSchema?: object;
      annotations?: Record<string, boolean>; _meta?: { ui?: { resourceUri?: string; visibility?: string[] } } }>;
  };
  assert.deepEqual(tools.map(({ name }) => name), [
    "check_plot", "launch_study", "study_status", "cancel_study", "list_studies",
    "settings.read", "settings.update", "get_study", "show_study", "panel_study", "panel_source_page",
  ]);
  for (const tool of tools) {
    assert.ok(tool.title && tool.inputSchema && tool.outputSchema && tool.annotations);
    assert.match(tool.description ?? "", /^Use this when/);
  }
  for (const name of Object.values(settings)) {
    assert.deepEqual(tools.find((tool) => tool.name === name)?._meta?.ui?.visibility, ["app"]);
  }
  assert.equal(tools[0]?.annotations?.openWorldHint, true);
  assert.equal(tools[0]?.annotations?.readOnlyHint, true);
  const uri = tools[0]?._meta?.ui?.resourceUri;
  assert.ok(uri);
  const { contents } = await h.rpc("resources/read", { uri }) as {
    contents: Array<{ uri: string; mimeType: string; text: string;
      _meta: { ui: { csp: { resourceDomains: string[]; connectDomains: string[] } } } }>;
  };
  assert.equal(contents[0]?.uri, uri);
  assert.equal(contents[0]?.mimeType, "text/html;profile=mcp-app");
  assert.match(contents[0]?.text ?? "", /<img id="aerial-image"/);
  assert.match(contents[0]?.text ?? "", /ui\/notifications\/tool-result/);
  assert.deepEqual(contents[0]?._meta.ui.csp, { resourceDomains: ["https://preview.example.test"], connectDomains: [] });
  assert.equal(tools[1]?._meta?.ui?.resourceUri, undefined);
  assert.deepEqual(tools[1]?.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false });
  assert.deepEqual(await (await h.fetch("/healthz")).json(), { status: "ok" });
});

test("check_plot shows official identifiers, area, zone, photo and price without a preparation", async (t) => {
  const h = await harness(t);
  const result = await h.call("check_plot", { ...reference, target_it_mw: 6 });
  const data = checkPlotOutput.parse(result.structuredContent);
  assert.equal(data.plot.commune, commune.nom);
  assert.equal(data.plot.department, commune.departement.nom);
  assert.deepEqual(data.plot.cadastral_ids, [parcelId]);
  assert.equal(data.plot.area_m2, 12345);
  assert.deepEqual(data.plot.zone, {
    label: "UX-test", description: "Secteur d’activité (exemple fictif)", regulation_document: "synthetic-plan.pdf",
  });
  assert.deepEqual(data.study, { status: "studyable", credits_required: 5, duration_note: "about one hour" });
  assert.equal(data.already_studied, null);
  assert.match(data.permission_note, /not known at this stage/);
  assert.equal(result.content?.[1]?.type, "image");
  assert.deepEqual(h.fake.drafts[0]?.program.activity.data_center, { it_power_mw: 6 });
  assert.equal(h.fake.prepareCalls, 0);
  assert.ok(data.plot.aerial_url);
  const path = new URL(data.plot.aerial_url).pathname;
  assert.equal(path, `/files/aerial/${data.quote_id}.jpg`);
  const photo = await h.fetch(path);
  assert.equal(photo.headers.get("content-type"), "image/jpeg");
  assert.deepEqual(new Uint8Array(await photo.arrayBuffer()), officialImage);
  assert.equal((await h.fetch(path, { method: "HEAD" })).status, 200);
  assert.equal((await h.fetch("/files/aerial/00000000-0000-0000-0000-000000000000.jpg")).status, 404);
  assert.equal((await h.fetch("/files/downloads/assets/1")).status, 404);
  const byId = checkPlotOutput.parse((await h.call("check_plot", { cadastral_id: parcelId.toLowerCase() })).structuredContent);
  assert.deepEqual(byId.plot.cadastral_ids, data.plot.cadastral_ids);
});

test("check_plot asks for missing or ambiguous input and reports an unknown commune or parcel", async (t) => {
  const h = await harness(t);
  expectError(await h.call("check_plot", { section: "AB", number: "7" }), /Give the commune/);
  expectError(await h.call("check_plot", { commune: commune.nom }), /Give a parcel section/);
  expectError(await h.call("check_plot", { ...reference, commune: "Unknownville" }), /Commune not found/);
  expectError(await h.call("check_plot", { ...reference, number: "9999" }), /Parcel not found/);
  expectError(await h.call("check_plot", { ...reference, cadastral_id: parcelId }), /Use either/);
  const result = await h.call("check_plot", { ...reference, commune: "Pont" });
  expectError(result, /Which commune/);
  const details = result.structuredContent;
  assert.ok(typeof details === "object" && details !== null && "commune_candidates" in details);
  assert.deepEqual(details.commune_candidates, [
    { commune: commune.nom, insee: commune.code, department: commune.departement.nom },
    { commune: "Pont-des-Roches", insee: "40992", department: commune.departement.nom },
  ]);
  assert.equal(h.fake.drafts.length, 0);
});

test("a non-studyable check is a normal result with a meaningful explanation", async (t) => {
  const h = await harness(t);
  h.fake.plotStatus = "contact";
  const reply = await h.call("check_plot", reference);
  assert.ok(!reply.isError);
  const result = checkPlotOutput.parse(reply.structuredContent);
  assert.equal(result.study.status, "contact");
  assert.equal(result.study.credits_required, undefined);
  assert.match(JSON.stringify(reply.content), /Contact Faisabilis/);
  expectError(await h.call("launch_study", { quote_id: result.quote_id, approved_credits: 0 }), /no available study price/);
  assert.equal(h.fake.prepareCalls, 0);
});

test("three concurrent approved calls and a fresh equivalent quote share exactly one paid run", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  const args = { quote_id: quote.quote_id, approved_credits: quote.study.credits_required };
  const results = await Promise.all(Array.from({ length: 3 }, () => h.call("launch_study", args)));
  const launches = results.map((result) => launchStudyOutput.parse(result.structuredContent));
  assert.equal(new Set(launches.map(({ study }) => study.run_id)).size, 1);
  assert.deepEqual(launches.map(({ replayed }) => replayed).sort(), [false, true, true]);
  assert.equal(h.fake.preparations.size, 1);
  assert.equal(h.fake.runCalls, 1);
  assert.deepEqual(h.attempts(), ["launched", "returned_existing", "returned_existing"]);
  assert.match([...h.fake.preparations.keys()][0] ?? "", /^cgpt-[a-f0-9]{32}-01$/);
  const fingerprint = [...h.fake.preparations.values()][0]?.input_fingerprint;
  assert.ok(fingerprint);
  assert.match(fingerprint, /^fake-v1:/);
  assert.equal(fingerprint.length, 40);
  const trackedRun = h.fake.runs.get(launches[0]?.study.run_id ?? "");
  assert.ok(trackedRun);
  trackedRun.status = "running";
  const checkedAgain = checkPlotOutput.parse((await h.call("check_plot", { cadastral_id: parcelId })).structuredContent);
  assert.equal(checkedAgain.already_studied?.run_id, launches[0]?.study.run_id);
  assert.equal(checkedAgain.already_studied?.status, "running");
  const replay = launchStudyOutput.parse((await h.call("launch_study", { ...args, quote_id: checkedAgain.quote_id })).structuredContent);
  assert.equal(replay.attempts_recorded, 4);
  assert.equal(replay.study.run_id, launches[0]?.study.run_id);
  assert.equal(h.fake.runs.size, 1);
});

test("a paid launch returns one confirmation with the price, cancellation deadline and expected duration", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  const reply = await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: 5 });
  const launch = launchStudyOutput.parse(reply.structuredContent);
  const message = reply.content?.[0];
  assert.equal(reply.content?.length, 1);
  assert.ok(message?.type === "text");
  assert.match(message.text, /The data center study has started/);
  assert.match(message.text, /The price is 5 credits/);
  assert.match(message.text, /The free cancellation deadline is .+ UTC/);
  assert.match(message.text, /about one hour/);
  assert.match(message.text, /If the user requested monitoring, subscribe to study\.completed and study\.failed for this run_id/);
  assert.match(launch.next, /end the turn.*study_status only when the user asks/);
});

test("a lost launch response recovers the same run from SQLite after a restart", async (t) => {
  const h = await harness(t, { limit: 1 });
  const quote = await h.check();
  const args = { quote_id: quote.quote_id, approved_credits: quote.study.credits_required };
  h.fake.timeoutAfterRun = true;
  expectError(await h.call("launch_study", args), /Retry with the same quote/);
  const runId = [...h.fake.runs.keys()][0];
  assert.ok(runId);
  await h.restart();
  const replay = launchStudyOutput.parse((await h.call("launch_study", args)).structuredContent);
  assert.equal(replay.study.run_id, runId);
  assert.equal(replay.replayed, true);
  assert.equal(replay.attempts_recorded, 2);
  assert.equal(h.fake.preparations.size, 1);
  assert.equal(h.fake.runs.size, 1);
  assert.equal(h.fake.recoverCalls, 1);
  assert.deepEqual(h.attempts(), ["retryable", "returned_existing"]);
});

test("a lost preparation response recovers the hold under the same request ID", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  const args = { quote_id: quote.quote_id, approved_credits: quote.study.credits_required };
  h.fake.timeoutAfterPreparation = true;
  expectError(await h.call("launch_study", args), /Retry with the same quote/);
  const launched = launchStudyOutput.parse((await h.call("launch_study", args)).structuredContent);
  assert.equal(launched.replayed, false);
  assert.equal(h.fake.prepareCalls, 1);
  assert.equal(h.fake.recoverCalls, 1);
  assert.equal(h.fake.runs.size, 1);
  assert.deepEqual(h.attempts(), ["retryable", "launched"]);
});

test("a changed price is released and a new approval uses the next preparation number", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  h.fake.preparationCredits = 6;
  expectError(await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: 5 }), /price changed from 5 to 6 credits/);
  assert.deepEqual(h.attempts(), ["refused_changed"]);
  assert.equal(h.fake.releases, 1);
  assert.equal(h.fake.runCalls, 0);
  h.fake.quoteCredits = 6;
  const fresh = await h.check();
  const launched = launchStudyOutput.parse((await h.call("launch_study", { quote_id: fresh.quote_id, approved_credits: 6 })).structuredContent);
  assert.equal(launched.study.credits_charged, 6);
  assert.deepEqual([...h.fake.preparations.keys()].map((key) => key.slice(-2)), ["01", "02"]);
  assert.equal(h.fake.runs.size, 1);
});

test("a changed parcel releases the preparation before any run", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  h.fake.preparationParcelId = "different-upstream-parcel";
  expectError(await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: 5 }), /different parcel/);
  assert.equal(h.fake.releases, 1);
  assert.equal(h.fake.runCalls, 0);
  assert.deepEqual(h.attempts(), ["refused_changed"]);
});

test("the daily limit blocks a different study and permits replay of the approved run", async (t) => {
  const h = await harness(t, { limit: 1 });
  const quote = await h.check();
  const other = await h.check({ ...reference, number: "8" });
  const first = await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: 5 });
  assert.ok(!first.isError);
  expectError(await h.call("launch_study", { quote_id: other.quote_id, approved_credits: 5 }), /daily limit is 1 study.*Faisabilis plugin details/);
  const repeated = launchStudyOutput.parse((await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: 5 })).structuredContent);
  assert.equal(repeated.study.run_id, launchStudyOutput.parse(first.structuredContent).study.run_id);
  assert.equal(h.fake.prepareCalls, 1);
  assert.deepEqual(h.attempts(), ["launched", "refused_limit", "returned_existing"]);
});

test("changing the native daily limit from two to three admits a previously refused third study", async (t) => {
  const h = await harness(t, { limit: 4 });
  const initial = (await h.call("settings.read")).structuredContent as {
    values: { dailyStudyLimit: number }; schema: { properties: Record<string, object> };
  };
  assert.equal(initial.values.dailyStudyLimit, 4);
  assert.deepEqual(initial.schema.properties.dailyStudyLimit, {
    type: "integer", minimum: 0, maximum: 10, title: "Daily study limit",
    description: "Maximum new paid studies per day. Set to zero to pause new launches.",
  });
  const setLimit = (dailyStudyLimit: number) => h.call("settings.update", { set: { dailyStudyLimit } });
  assert.deepEqual((await setLimit(2)).structuredContent, { values: { dailyStudyLimit: 2 } });
  assert.equal((await setLimit(11)).isError, true);
  assert.equal((await setLimit(2.5)).isError, true);

  const args = await Promise.all(["7", "8", "9"].map(async (number) => {
    const quote = await h.check({ ...reference, number });
    return { quote_id: quote.quote_id, approved_credits: quote.study.credits_required };
  }));
  const [first, second, third] = args;
  assert.ok(first && second && third);
  const a = launchStudyOutput.parse((await h.call("launch_study", first)).structuredContent);
  const b = launchStudyOutput.parse((await h.call("launch_study", second)).structuredContent);
  assert.notEqual(a.study.run_id, b.study.run_id);
  expectError(await h.call("launch_study", third), /daily limit is 2 studies.*Faisabilis plugin details/);
  assert.deepEqual(h.attempts(), ["launched", "launched", "refused_limit"]);
  assert.equal(h.fake.prepareCalls, 2);

  assert.deepEqual((await setLimit(3)).structuredContent, { values: { dailyStudyLimit: 3 } });
  const c = launchStudyOutput.parse((await h.call("launch_study", third)).structuredContent);
  assert.equal(c.replayed, false);
  assert.equal(c.attempts_recorded, 2);
  assert.equal(h.fake.runs.size, 3);
  assert.deepEqual(h.attempts(), ["launched", "launched", "refused_limit", "launched"]);
  await h.restart();
  const restored = (await h.call("settings.read")).structuredContent as { values: { dailyStudyLimit: number } };
  assert.equal(restored.values.dailyStudyLimit, 3);
});

test("lowering the daily limit during preparation releases the hold before launch", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  let preparationReady!: () => void;
  let continueLaunch!: () => void;
  const ready = new Promise<void>((resolve) => { preparationReady = resolve; });
  const pause = new Promise<void>((resolve) => { continueLaunch = resolve; });
  const prepare = h.engine.prepare.bind(h.engine);
  h.engine.prepare = async (...args) => {
    const result = await prepare(...args);
    preparationReady();
    await pause;
    return result;
  };

  const launch = h.call("launch_study", { quote_id: quote.quote_id, approved_credits: quote.study.credits_required });
  try {
    await Promise.race([ready, launch.then(() => { throw new Error("Launch completed before preparation was paused."); })]);
    const paused = await h.call("settings.update", { set: { dailyStudyLimit: 0 } });
    assert.deepEqual(paused.structuredContent, { values: { dailyStudyLimit: 0 } });
  } finally {
    continueLaunch();
  }
  expectError(await launch, /daily limit is 0 studies/);
  assert.equal(h.fake.releases, 1);
  assert.equal(h.fake.runCalls, 0);
  assert.deepEqual(h.attempts(), ["refused_limit"]);
});

test("check_plot reports today's matching study and its refreshed status", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  const launched = launchStudyOutput.parse((await h.call("launch_study", {
    quote_id: quote.quote_id, approved_credits: quote.study.credits_required,
  })).structuredContent);
  const run = h.fake.runs.get(launched.study.run_id);
  assert.ok(run);
  run.status = "running";
  const reply = await h.call("check_plot", { cadastral_id: parcelId });
  const repeated = checkPlotOutput.parse(reply.structuredContent);
  assert.equal(repeated.already_studied?.study_id, launched.study.study_id);
  assert.equal(repeated.already_studied?.status, "running");
  const text = reply.content?.[0];
  assert.ok(text?.type === "text");
  assert.match(text.text, /already launched today.*status is running/);
  const newProgramme = await h.call("check_plot", { cadastral_id: parcelId, target_it_mw: 6 });
  assert.equal(checkPlotOutput.parse(newProgramme.structuredContent).already_studied, null);
  h.tick(24 * 60 * 60_000);
  assert.equal((await h.check()).already_studied, null);
  assert.equal(h.fake.runCalls, 1);
});

test("invalid, unknown, wrong-price and expired launch calls are individually recorded", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  expectError(await h.call("launch_study", { quote_id: quote.quote_id }), /exact whole-number credit price/);
  expectError(await h.call("launch_study", { quote_id: "unknown", approved_credits: 5 }), /Quote not found. Check the plot again/);
  expectError(await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: 4 }), /quote shows 5 credits/);
  h.tick(31 * 60_000);
  expectError(await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: 5 }), /quote expired.*Check the plot again/);
  assert.deepEqual(h.attempts(), ["refused_input", "refused_quote", "refused_price", "refused_quote"]);
  assert.equal(h.fake.prepareCalls, 0);
});

test("study_status reads activity, and list_studies refreshes delivered IT power", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  const { study } = launchStudyOutput.parse((await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: 5 })).structuredContent);
  const run = h.fake.runs.get(study.run_id);
  assert.ok(run);
  run.status = "running";
  run.current_step = "faisabilis_agent_study:rulebook#2/3";
  run.progress_pct = 42;
  h.tick(6 * 60_000);
  const data = studyStatusOutput.parse((await h.call("study_status", { study_id: study.study_id })).structuredContent);
  assert.deepEqual(data, {
    status: "running", step: { key: run.current_step, label: "Reading the planning regulation" },
    progress_pct: 42, elapsed_minutes: 6, pages_read: 7, official_sources: 2,
    current_document: "Règlement de la commune fictive",
  });
  const running = await h.call("list_studies");
  assert.equal(listStudiesOutput.parse(running.structuredContent).studies[0]?.status, "running");
  assert.deepEqual(running._meta?.runs, { [study.study_id]: { project_id: study.project_id, progress_pct: 42 } });
  assert.doesNotMatch(JSON.stringify(running.structuredContent), /progress_pct/);
  run.status = "completed";
  run.progress_pct = 95;
  const partial = listStudiesOutput.parse((await h.call("list_studies")).structuredContent);
  assert.equal(partial.studies[0]?.outcome, undefined);
  run.progress_pct = 100;
  run.completed_at = new Date(Date.parse(study.launched_at) + 9 * 60_000).toISOString();
  h.fake.optionPowers = [16.123491, 8];
  const finished = await h.call("list_studies");
  const listed = listStudiesOutput.parse(finished.structuredContent);
  assert.equal(listed.studies[0]?.status, "completed");
  assert.equal(listed.studies[0]?.best_it_power_mw, 16.12);
  assert.deepEqual(finished._meta?.runs, { [study.study_id]: {
    project_id: study.project_id, progress_pct: 100, best_it_power_mw: 16.123491,
  } });
  assert.equal(listed.studies[0]?.outcome, "buildable");
  assert.equal(listed.studies[0]?.finished_at, run.completed_at);
  assert.equal(listed.studies[0]?.attempts_recorded, 1);
  assert.equal(listed.studies[0]?.plot.commune, commune.nom);
  h.fake.optionPowers = [0, 0];
  const noCapacity = listStudiesOutput.parse((await h.call("list_studies")).structuredContent);
  assert.equal(noCapacity.studies[0]?.outcome, "no_capacity");
  assert.equal(noCapacity.studies[0]?.best_it_power_mw, 0);
});

test("cancel_study stops a queued run for free and refuses when the window has closed", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  const other = await h.check({ ...reference, number: "8" });
  const { study } = launchStudyOutput.parse((await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: 5 })).structuredContent);
  const second = launchStudyOutput.parse((await h.call("launch_study", { quote_id: other.quote_id, approved_credits: 5 })).structuredContent);
  h.tick(60_000);
  const cancelled = cancelStudyOutput.parse((await h.call("cancel_study", { run_id: study.run_id })).structuredContent);
  assert.equal(cancelled.status, "cancelled");
  const status = studyStatusOutput.parse((await h.call("study_status", { run_id: study.run_id })).structuredContent);
  assert.equal(status.status, "cancelled");
  h.tick(61_000);
  expectError(await h.call("cancel_study", { study_id: second.study.study_id }), /free cancellation window has closed/);
  assert.equal(h.fake.runs.get(second.study.run_id)?.status, "queued");
});
