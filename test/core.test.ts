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
  cancelStudyOutput, checkPlotOutput, creditsOutput, launchStudyOutput, listStudiesOutput, studyStatusOutput,
  type CheckPlotInput,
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
    const section = url.searchParams.get("section");
    assert.ok(section === "AB" || section === "0E");
    const number = url.searchParams.get("numero");
    const parcelNumbers = section === "0E" ? ["0139"] : ["0007", "0008", "0009"];
    const found = number !== null && parcelNumbers.includes(number);
    return Promise.resolve(Response.json({
      features: found ? [{
        properties: { idu: `${commune.code}000${section}${number}`, contenance: 12345 },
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

async function harness(
  t: TestContext,
  { legacyLimit, startAt = new Date(2026, 0, 15, 10).getTime() }: { legacyLimit?: number; startAt?: number } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "faisabilis-core-"));
  if (legacyLimit !== undefined) {
    const db = new DatabaseSync(join(dir, "plugin.db"));
    try {
      db.exec(`
        CREATE TABLE settings (
          key TEXT PRIMARY KEY CHECK (key = 'dailyStudyLimit'),
          value INTEGER NOT NULL CHECK (value BETWEEN 0 AND 10)
        ) STRICT
      `);
      db.prepare("INSERT INTO settings VALUES ('dailyStudyLimit', ?)").run(legacyLimit);
    } finally {
      db.close();
    }
  }
  let now = startAt;
  const fake = createFakeEngine(() => now);
  const engineUrl = await listen(fake.http);
  const config = readConfig({
    DATA_DIR: dir, ENGINE_URL: engineUrl.origin, PUBLIC_URL: "https://preview.example.test/mcp",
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
    setLimit: (dailyStudyLimit: string) => call("settings.update", { set: { dailyStudyLimit } }),
    readLimit: async () => {
      const { structuredContent } = await call("settings.read");
      assert.ok(structuredContent && typeof structuredContent === "object" && "values" in structuredContent);
      return structuredContent.values;
    },
    fake: fake.state,
    engine,
    tick: (ms: number) => { now += ms; },
    check: async (input: CheckPlotInput = reference) => checkPlotOutput.parse((await call("check_plot", input)).structuredContent),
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
    /Faisabilis studies data center sites in France/,
    /check_plot/, /Only a study can say what is allowed/, /document and page/, /Get approval for plot and price before each launch_study/,
    /For launch only, offer once in one sentence to tell them here when it ends/,
    /On yes or request, subscribe to study\.completed and study\.failed for the run_id/, /Confirm once/, /End the turn/,
    /Never describe alerts as unavailable/,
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
    "check_plot", "launch_study", "study_status", "cancel_study", "list_studies", "credits",
    "settings.read", "settings.update", "get_study", "show_study", "panel_study", "panel_source_page",
  ]);
  for (const tool of tools) {
    assert.ok(tool.title && tool.inputSchema && tool.outputSchema && tool.annotations);
    assert.match(tool.description ?? "", /^Use this when/);
    for (const hint of ["readOnlyHint", "openWorldHint", "destructiveHint"]) {
      assert.equal(typeof tool.annotations[hint], "boolean", `${tool.name} ${hint}`);
    }
  }
  for (const name of Object.values(settings)) {
    assert.deepEqual(tools.find((tool) => tool.name === name)?._meta?.ui?.visibility, ["app"]);
  }
  assert.equal(tools[0]?.annotations?.openWorldHint, true);
  assert.equal(tools[0]?.annotations?.readOnlyHint, true);
  assert.equal(tools.find(({ name }) => name === "credits")?.annotations?.readOnlyHint, true);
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

for (const section of ["E", "0E"]) {
  test(`check_plot preserves the entered section ${section} while looking up 0E`, async (t) => {
    const h = await harness(t);
    const result = await h.call("check_plot", { commune: commune.nom, section, number: "139" });
    assert.ok(!result.isError, JSON.stringify(result.content));
    assert.deepEqual(checkPlotOutput.parse(result.structuredContent).plot.cadastral_ids, ["409910000E0139"]);
    assert.equal(h.fake.drafts[0]?.site_input.section, "0E");
    const message = result.content?.[0];
    assert.ok(message?.type === "text");
    assert.equal(message.text.split(" · ")[1], `${section} 139`);
  });
}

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

test("credits and check_plot report the engine balance and distinguish insufficient and unlimited credits", async (t) => {
  const h = await harness(t);
  h.fake.billing.available_credits = 2;
  h.fake.billing.reserved_credits = 7;
  const balance = { available_credits: 2, reserved_credits: 7 };
  const credits = await h.call("credits");
  assert.deepEqual(credits.structuredContent, balance);
  assert.deepEqual(creditsOutput.parse(credits.structuredContent), balance);

  const preview = await h.call("check_plot", reference);
  const data = checkPlotOutput.parse(preview.structuredContent);
  assert.deepEqual(data.balance, balance);
  assert.equal(data.study.credits_required, 5);
  const text = preview.content?.[0];
  assert.ok(text?.type === "text");
  assert.match(text.text, /costs 5 credits.*2 credits available and 7 credits reserved/);
  assert.match(text.text, /balance does not cover a new study/);
  assert.match(text.text, /standard feasibility study costs 1 credit.*standard data center study rate is 3 credits/);

  h.fake.billing.unlimited_credits = true;
  const unlimited = { ...balance, unlimited_credits: true };
  assert.deepEqual((await h.call("credits")).structuredContent, unlimited);
  const unlimitedPreview = await h.call("check_plot", reference);
  assert.deepEqual(checkPlotOutput.parse(unlimitedPreview.structuredContent).balance, unlimited);
  const unlimitedText = unlimitedPreview.content?.[0];
  assert.ok(unlimitedText?.type === "text");
  assert.match(unlimitedText.text, /Unlimited credits available/);
  assert.doesNotMatch(unlimitedText.text, /balance does not cover/);

  h.fake.billingUnavailable = true;
  const withoutBalance = await h.call("check_plot", reference);
  const withoutBalanceData = checkPlotOutput.parse(withoutBalance.structuredContent);
  assert.equal(withoutBalanceData.balance, undefined);
  assert.equal(withoutBalanceData.study.credits_required, 5);
  assert.equal(h.fake.prepareCalls, 0);
});

test("a preparation refused for insufficient credits reports the balance and records the attempt", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  h.fake.billing.available_credits = 1;
  h.fake.billing.reserved_credits = 4;
  const refusal = await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: quote.study.credits_required });
  expectError(refusal, /Insufficient Faisabilis credits.*1 credit available and 4 credits reserved/);
  assert.ok(refusal.structuredContent && typeof refusal.structuredContent === "object" && "balance" in refusal.structuredContent);
  assert.deepEqual(refusal.structuredContent.balance, { available_credits: 1, reserved_credits: 4 });
  assert.equal(h.fake.preparations.size, 0);
  assert.equal(h.fake.runCalls, 0);
  assert.deepEqual(h.attempts(), ["refused_credits"]);
});

test("a run credit refusal uses the balance in the error if the summary is unavailable and permits a retry", async (t) => {
  const h = await harness(t);
  const quote = await h.check();
  const launch = h.engine.launch.bind(h.engine);
  h.engine.launch = (...args) => {
    h.fake.billing.available_credits = 0;
    h.fake.billingUnavailable = true;
    return launch(...args);
  };
  const args = { quote_id: quote.quote_id, approved_credits: quote.study.credits_required };
  const refusal = await h.call("launch_study", args);
  expectError(refusal, /Insufficient Faisabilis credits.*0 credits available/);
  assert.ok(refusal.structuredContent && typeof refusal.structuredContent === "object" && "available_credits" in refusal.structuredContent);
  assert.equal(refusal.structuredContent.available_credits, 0);
  assert.equal(h.fake.runs.size, 0);
  assert.deepEqual(h.attempts(), ["refused_credits"]);

  h.engine.launch = launch;
  h.fake.billing.available_credits = 10;
  h.fake.billingUnavailable = false;
  const result = launchStudyOutput.parse((await h.call("launch_study", args)).structuredContent);
  assert.equal(result.attempts_recorded, 2);
  assert.equal(h.fake.runs.size, 1);
  assert.equal(h.fake.prepareCalls, 1);
  assert.deepEqual(h.attempts(), ["refused_credits", "launched"]);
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
  assert.equal(h.fake.billing.available_credits, 95);
});

test("a paid launch returns one confirmation and an offer to notify the user in this chat", async (t) => {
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
  const offer = /Would you like me to tell you in this chat when the study finishes\?/g;
  assert.equal([...message.text.matchAll(offer)].length, 1);
  assert.match(message.text, /If the user says yes or asks for an update, subscribe to study\.completed and study\.failed for this run_id/);
  assert.doesNotMatch(message.text, /alerts are unavailable/i);
  assert.match(launch.next, /End the turn.*study_status only when the user asks/);
});

test("a lost launch response recovers the same run from SQLite after a restart", async (t) => {
  const h = await harness(t);
  assert.equal((await h.setLimit("1")).isError, undefined);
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
  const h = await harness(t);
  assert.equal((await h.setLimit("1")).isError, undefined);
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
  const h = await harness(t);
  const initial = (await h.call("settings.read")).structuredContent as {
    values: { dailyStudyLimit: string }; schema: { properties: Record<string, object> };
  };
  assert.equal(initial.values.dailyStudyLimit, "");
  assert.deepEqual(initial.schema.properties.dailyStudyLimit, {
    type: "string", pattern: "^\\d*$", title: "Daily study limit",
    description: "Maximum new paid studies per day, including launches from your dot. Leave blank for no limit. Enter 0 to pause new launches.",
  });
  assert.equal((await h.setLimit("2.5")).isError, true);
  assert.equal((await h.setLimit("-1")).isError, true);
  assert.deepEqual((await h.setLimit("2")).structuredContent, { values: { dailyStudyLimit: "2" } });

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

  assert.deepEqual((await h.setLimit("3")).structuredContent, { values: { dailyStudyLimit: "3" } });
  const c = launchStudyOutput.parse((await h.call("launch_study", third)).structuredContent);
  assert.equal(c.replayed, false);
  assert.equal(c.attempts_recorded, 2);
  assert.equal(h.fake.runs.size, 3);
  assert.deepEqual(h.attempts(), ["launched", "launched", "refused_limit", "launched"]);
  await h.restart();
  assert.deepEqual(await h.readLimit(), { dailyStudyLimit: "3" });
  const quote = await h.check({ ...reference, target_it_mw: 10 });
  const fourth = { quote_id: quote.quote_id, approved_credits: quote.study.credits_required };
  expectError(await h.call("launch_study", fourth), /daily limit is 3 studies/);
  assert.deepEqual((await h.setLimit("")).structuredContent, { values: { dailyStudyLimit: "" } });
  await h.restart();
  assert.equal((await h.call("launch_study", fourth)).isError, undefined);
  assert.equal(h.fake.runs.size, 4);
});

test("new installations have no cap and legacy settings support values above ten after migration", async (t) => {
  const h = await harness(t);
  for (const target_it_mw of [5, 10, 15, 20]) {
    const quote = await h.check({ ...reference, target_it_mw });
    const result = await h.call("launch_study", { quote_id: quote.quote_id, approved_credits: quote.study.credits_required });
    assert.equal(result.isError, undefined);
  }
  assert.deepEqual(h.attempts(), ["launched", "launched", "launched", "launched"]);
  assert.equal(h.fake.billing.available_credits, 80);

  const migrated = await harness(t, { legacyLimit: 7 });
  assert.deepEqual(await migrated.readLimit(), { dailyStudyLimit: "7" });
  assert.deepEqual((await migrated.setLimit("25")).structuredContent, { values: { dailyStudyLimit: "25" } });
  await migrated.restart();
  assert.deepEqual(await migrated.readLimit(), { dailyStudyLimit: "25" });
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
    const paused = await h.setLimit("0");
    assert.deepEqual(paused.structuredContent, { values: { dailyStudyLimit: "0" } });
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
  assert.match(text.text, /Launching again returns the same study at no extra charge/);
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

test("a standard housing quote survives restart and replays separately from a data center on the same plot", async (t) => {
  const h = await harness(t);
  const housingReference = { ...reference, programme: "collective_housing" } as const;
  const check = await h.call("check_plot", housingReference);
  const housingQuote = checkPlotOutput.parse(check.structuredContent);
  assert.deepEqual(housingQuote.study, {
    status: "studyable", credits_required: 1, duration_note: "about one hour", programme: "collective_housing",
  });
  assert.equal(housingQuote.already_studied, null);
  assert.match(housingQuote.permission_note, /selected programme/);
  assert.deepEqual(h.fake.standardDrafts[0]?.program, { construction_type: "collective_housing" });

  await h.restart();
  const args = { quote_id: housingQuote.quote_id, approved_credits: 1 };
  const first = await h.call("launch_study", args);
  const housing = launchStudyOutput.parse(first.structuredContent);
  assert.equal(housing.replayed, false);
  assert.equal(housing.study.programme, "collective_housing");
  assert.equal(housing.study.credits_charged, 1);
  const message = first.content?.[0];
  assert.ok(message?.type === "text");
  assert.match(message.text, /^The standard feasibility study for collective housing has started\. The price is 1 credit\./);
  assert.deepEqual(h.fake.standardDrafts[1]?.program, { construction_type: "collective_housing" });

  const housingReplay = launchStudyOutput.parse((await h.call("launch_study", args)).structuredContent);
  assert.equal(housingReplay.replayed, true);
  assert.equal(housingReplay.attempts_recorded, 2);
  assert.equal(housingReplay.study.run_id, housing.study.run_id);
  assert.equal(h.fake.billing.available_credits, 99);

  const dataCenterQuote = await h.check();
  assert.equal(dataCenterQuote.already_studied, null);
  const dataCenter = launchStudyOutput.parse((await h.call("launch_study", {
    quote_id: dataCenterQuote.quote_id, approved_credits: dataCenterQuote.study.credits_required,
  })).structuredContent);
  assert.equal(dataCenter.replayed, false);
  assert.notEqual(dataCenter.study.run_id, housing.study.run_id);
  assert.equal(dataCenter.study.programme, undefined);

  const dataCenterCheck = await h.check({ ...reference, programme: "data_center" });
  assert.equal(dataCenterCheck.already_studied?.study_id, dataCenter.study.study_id);
  const latestHousing = await h.check(housingReference);
  assert.deepEqual(latestHousing.already_studied, housing.study);

  const housingRun = h.fake.runs.get(housing.study.run_id);
  assert.ok(housingRun);
  housingRun.status = "completed";
  housingRun.progress_pct = 100;
  const tracked = studyStatusOutput.parse((await h.call("study_status", { study_id: housing.study.study_id })).structuredContent);
  assert.equal(tracked.programme, "collective_housing");
  assert.equal(tracked.status, "completed");
  const dataCenterStatus = studyStatusOutput.parse((await h.call("study_status", { run_id: dataCenter.study.run_id })).structuredContent);
  assert.equal(dataCenterStatus.status, "queued");
  const { studies } = listStudiesOutput.parse((await h.call("list_studies")).structuredContent);
  assert.equal(studies.length, 2);
  assert.equal(studies.find(({ run_id }) => run_id === housing.study.run_id)?.programme, "collective_housing");
  assert.equal(studies.find(({ run_id }) => run_id === housing.study.run_id)?.best_it_power_mw, undefined);
  assert.equal(studies.find(({ run_id }) => run_id === dataCenter.study.run_id)?.programme, undefined);
  assert.deepEqual(h.attempts(), ["launched", "returned_existing", "launched"]);
  assert.equal(h.fake.prepareCalls, 2);
  assert.equal(h.fake.runCalls, 2);

  h.fake.standardQuoteCredits = 2;
  const otherStandard = await h.check({ ...reference, programme: "individual_house" });
  assert.equal(otherStandard.already_studied, null);
  assert.equal(otherStandard.study.credits_required, 2);
  assert.equal(otherStandard.study.programme, "individual_house");
});
