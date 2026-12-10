import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { CallToolResult } from "@modelcontextprotocol/server";
import { readConfig } from "../src/server/config.js";
import { createFaisabilisServer } from "../src/server/http.js";
import { getStudyOutput, panelSourcePageOutput, panelStudyOutput, showStudyOutput } from "../src/shared/study-results.js";

async function listen(server: Server, port = 0) {
  server.listen(port, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  return `http://127.0.0.1:${address.port}`;
}

function close(server: Server) {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  return closed;
}

function studyRpc(origin: string) {
  let requestId = 0;
  return async (method: string, params: object) => {
    const response = await fetch(`${origin}/mcp`, {
      method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Connection: "close" },
      body: JSON.stringify({ jsonrpc: "2.0", id: ++requestId, method, params }),
    });
    const body = await response.text();
    assert.equal(response.status, 200, body);
    const json = response.headers.get("Content-Type")?.startsWith("text/event-stream")
      ? body.split("\n").find((line) => line.startsWith("data: "))?.slice(6) : body;
    assert.ok(json, body);
    const message = JSON.parse(json);
    assert.ok(message.result, JSON.stringify(message.error));
    return message.result;
  };
}

function assertPanelGuidance(result: CallToolResult) {
  assert.deepEqual(showStudyOutput.parse(result.structuredContent).panel, {
    tool: "show_study",
    views: ["Study", "Sources", "Pictures"],
    offer_report_pdf: "only_when_user_asks_for_a_file",
  });
  const [message] = result.content ?? [];
  assert.ok(message?.type === "text");
  assert.match(message.text, /Direct the user to Study, Sources, and Pictures in the panel\./);
  assert.match(message.text, /Offer the report PDF only when the user asks for a file\./);
  return message.text;
}

test("a listed report works after the server restarts while the study is still published", async (t) => {
  let generation = 1;
  let progress = 100;
  let downloads = 0;
  const pdf = "%PDF-1.7\nSynthetic report\n%%EOF";
  const engine = createServer((req, res) => {
    const json = (value: object) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(value));
    switch (req.url) {
      case "/feasibility/projects/19":
        return json({ id: 19, status: "done", generation, validation: { agent_python_study: {} } });
      case "/feasibility/projects/19/runs":
        return json([{ generation, status: "completed", progress_pct: progress }]);
      case "/feasibility/projects/19/scenarios":
        return json([{ id: 26, name: "Option", metrics: { it_power_mw: 2 } }]);
      case "/feasibility/projects/19/assets":
        return json([{ id: 31, kind: "report_pdf", generation: 1, meta: { scenario_id: 26 } }]);
      case "/downloads/assets/31":
        downloads++;
        return res.setHeader("Content-Type", "application/pdf").end(pdf);
      default:
        return res.writeHead(404).end();
    }
  });
  const dir = await mkdtemp(join(tmpdir(), "faisabilis-files-"));
  const config = readConfig({ ENGINE_URL: await listen(engine), DATA_DIR: dir, PUBLIC_URL: "https://study.example.test/mcp" });
  let plugin = createFaisabilisServer(config);
  t.after(async () => {
    await Promise.all([close(plugin.http), close(engine)]);
    plugin.store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const origin = await listen(plugin.http);
  const result = await studyRpc(origin)("tools/call", { name: "get_study", arguments: { project_id: 19, sections: ["files"] } });
  const report = getStudyOutput.parse(result.structuredContent).files?.[0];
  assert.equal(report?.kind, "report_pdf");
  assert.ok(report);
  const url = new URL(new URL(report.url).pathname, origin);
  assert.equal((await fetch(url, { method: "HEAD", headers: { Connection: "close" } })).status, 200);

  await close(plugin.http);
  plugin.store.close();
  plugin = createFaisabilisServer(config);
  assert.equal(await listen(plugin.http, Number(url.port)), origin);
  const response = await fetch(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "application/pdf");
  assert.equal(await response.text(), pdf);

  progress = 99;
  assert.equal((await fetch(url)).status, 404);
  progress = 100;
  generation = 2;
  assert.equal((await fetch(url)).status, 404);
  assert.equal(downloads, 2);
});

test("study tools keep engine citations, empty option tables and panel-only geometry", async (t) => {
  const citation = { doc: "Règlement.pdf", pdf_page: 3, quote: "  Emprise réglementée.  ", page_region: [0, 0, 1, 1] };
  const riskCitation = { ...citation, pdf_page: 4, quote: "  Un risque à étudier.  " };
  const procedureCitation = { ...citation, pdf_page: 5, quote: "  Une procédure à suivre.  " };
  const risk = { label: "Inondation", explanation: "Vérifier le niveau de la nappe.", source: "Carte locale" };
  const optionRisk = { ...risk, explanation: "  Relever la cote des accès.  ", citations: [riskCitation] };
  const procedure = { label: "Autorisation", source: "Règlement local", citations: [procedureCitation] };
  const nextStudies = ["  Étudier le raccordement.  "];
  const readingSections = ["risks", "procedures", "next_studies"];
  const sourceHash = "a".repeat(64);
  const sourceImage = "data:image/png;base64,AAAA";
  const highlights = [[5, 6, 16, 17]];
  const maquette = {
    version: "maquette-v1", origin: { x: 1, y: 2 },
    ground: { rows: 2, cols: 2, pixel_m: 1, x0: 0, y_top: 2, low_m: 2, high_m: 2, z_cm_b64: "AAAAAAAAAAA=" },
    site: [[[[0, 0], [0, 1], [1, 0], [0, 0]]]], buildings: [], neighbours: [], layers: [], trees: [],
  };
  const paths: string[] = [];
  let progress = 100;
  const engine = createServer((req, res) => {
    paths.push(req.url ?? "");
    const json = (value: object) => res.setHeader("Content-Type", "application/json").end(JSON.stringify(value));
    const pathname = new URL(req.url ?? "/", "http://localhost").pathname;
    if ([3, 4, 5].some((page) => pathname === `/feasibility/documents/${sourceHash}/page/${page}`)) {
      return json({ image: sourceImage, width: 100, height: 200, highlights });
    }
    switch (req.url) {
      case "/feasibility/projects/7":
        return json({ id: 7, status: "done", generation: 1, validation: {
          agent_python_scenario_ids: [15, 13], agent_python_study: {
            regulatory_rows: [{ label: "Emprise", value: 0, unit: " ", citations: [citation] }],
            data_center: { power_rows: [{ label: "Réseau", value: "26,5" }], risk_rows: [risk], procedure_rows: [procedure], next_studies: nextStudies },
            scenarios: [{ data_center: { power_rows: [], risk_rows: [optionRisk], procedure_rows: [] } }, {}],
          },
        } });
      case "/feasibility/projects/7/runs":
        return json([{ generation: 1, status: "completed", progress_pct: progress, completed_at: "2026-10-01T12:00:00" }]);
      case "/feasibility/projects/7/scenarios":
        return json([
          { id: 13, name: "Option 1", metrics: { it_power_mw: 5 } },
          { id: 15, name: "Option 2", metrics: { it_power_mw: 0, grid_request_mva: 9.1273658, height_m: 17.5432846 } },
        ]);
      case "/feasibility/projects/7/assets":
        return json([
          { id: 8, kind: "maquette_view_png", generation: 1, meta: { study_index: 0 } },
          { id: 9, kind: "python_study_source_pdf", meta: { document_name: citation.doc, document_sha256: sourceHash } },
          { id: 10, kind: "presentation_png", generation: 1, meta: { study_index: 0 } },
          { id: 11, kind: "presentation_png", generation: 1, meta: { study_index: 0 } },
          { id: 12, kind: "presentation_png", generation: 0, meta: { study_index: 0 } },
          { id: 13, kind: "relief_cut_cross_png", generation: 1, meta: { study_index: 0 } },
          { id: 14, kind: "presentation_png", generation: 1, meta: { study_index: 1 } },
        ]);
      case "/feasibility/projects/7/maquette?scenario=15":
        return json({ maquette, files: [{ kind: "maquette_view_png", download_url: "/downloads/assets/8" }] });
      case "/downloads/assets/8":
      case "/downloads/assets/13":
        return res.setHeader("Content-Type", "image/png").end("synthetic picture");
      default:
        return res.writeHead(404).end();
    }
  });
  const engineOrigin = await listen(engine);
  const dir = await mkdtemp(join(tmpdir(), "faisabilis-study-"));
  const { http, store } = createFaisabilisServer(readConfig({
    ENGINE_URL: engineOrigin, DATA_DIR: dir, PUBLIC_URL: "https://study.example.test/mcp",
  }));
  const origin = await listen(http);
  t.after(async () => {
    await Promise.all([close(http), close(engine)]);
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const rpc = studyRpc(origin);
  const call = (name: string, args: object): Promise<CallToolResult> => rpc("tools/call", { name, arguments: args });

  const summary = await call("get_study", { project_id: 7 });
  assert.deepEqual(Object.keys(summary.structuredContent ?? {}), ["summary", "panel"]);
  assert.match(assertPanelGuidance(summary), /Open the panel with show_study\./);
  assert.deepEqual([...paths].sort(), ["/feasibility/projects/7", "/feasibility/projects/7/runs", "/feasibility/projects/7/scenarios"]);
  const listPanel = await call("show_study", {});
  assert.deepEqual(listPanel._meta, { view: "list" });
  assert.match(assertPanelGuidance(listPanel), /Choose a study/);
  assert.equal((await fetch(`${origin}/files/studies/7/8`, { method: "HEAD" })).status, 200);

  const study = getStudyOutput.parse((await call("get_study", { project_id: 7, sections: ["rules", "power", ...readingSections] })).structuredContent);
  assert.equal(study.summary.finished_at, "2026-10-01T12:00:00.000Z");
  assert.equal(study.summary.outcome, "buildable");
  assert.equal(study.summary.options[1]?.grid_request_mva, 9.13);
  assert.equal(study.summary.options[1]?.height_m, 17.54);
  assert.deepEqual(study.rules, [{ label: "Emprise", value: 0, citations: [citation] }]);
  assert.deepEqual(study.power, [{ label: "Réseau", value: "26,5" }]);
  assert.deepEqual(study.risks, [risk]);
  assert.deepEqual(study.procedures, [procedure]);
  assert.deepEqual(study.next_studies, nextStudies);
  const option = getStudyOutput.parse((await call("get_study", { project_id: 7, scenario_id: 15, sections: ["power", ...readingSections] })).structuredContent);
  assert.deepEqual(option.power, []);
  assert.equal(option.summary.table_counts.power, 0);
  assert.equal((await call("get_study", { project_id: 7, scenario_id: 16 })).isError, true);

  const result = await call("show_study", { project_id: 7, scenario_id: 15 });
  assert.deepEqual(Object.keys(result.structuredContent ?? {}), ["summary", "scenario_id", "panel"]);
  assert.match(assertPanelGuidance(result), /Opened the Faisabilis study panel\./);
  const shown = showStudyOutput.parse(result.structuredContent);
  assert.equal(shown.scenario_id, 15);
  assert.equal(shown.summary?.options[1]?.grid_request_mva, 9.13);
  assert.deepEqual(result._meta?.maquette, maquette);
  const panel = await call("panel_study", { project_id: 7, scenario_id: 15 });
  assert.deepEqual(panel._meta?.maquette, maquette);
  const { files, summary: exact, reading } = panelStudyOutput.parse(panel.structuredContent);
  assert.equal(exact.options[1]?.grid_request_mva, 9.1273658);
  assert.equal(exact.options[1]?.height_m, 17.5432846);
  assert.deepEqual(result._meta?.summary, exact);
  assert.deepEqual(reading, { risks: [optionRisk], procedures: [], next_studies: nextStudies });
  assert.deepEqual(reading, { risks: option.risks, procedures: option.procedures, next_studies: option.next_studies });
  assert.deepEqual(result._meta?.reading, reading);
  const inherited = panelStudyOutput.parse((await call("panel_study", { project_id: 7, scenario_id: 13 })).structuredContent);
  assert.deepEqual(inherited.reading, { risks: [risk], procedures: [procedure], next_studies: nextStudies });
  assert.deepEqual(files, [
    { kind: "maquette_view_png", scenario_id: 15, url: "https://study.example.test/files/studies/7/8" },
    { kind: "presentation_png", scenario_id: 15, url: "https://study.example.test/files/studies/7/11" },
    { kind: "relief_cut_cross_png", scenario_id: 15, url: "https://study.example.test/files/studies/7/13" },
    { kind: "presentation_png", scenario_id: 13, url: "https://study.example.test/files/studies/7/14" },
  ]);
  const picture = await fetch(`${origin}${new URL(files[2]!.url).pathname}`);
  assert.equal(picture.headers.get("Content-Type"), "image/png");
  assert.equal(await picture.text(), "synthetic picture");
  assert.equal((await fetch(`${origin}/files/studies/7/9`)).status, 404);
  assert.equal((await fetch(`${origin}/files/studies/7/12`)).status, 404);
  assert.equal((await fetch(`${origin}/files/studies/8/8`)).status, 404);

  const source = await call("panel_source_page", { project_id: 7, doc: " REGLEMENT.PDF ", pdf_page: 3, quote: citation.quote });
  assert.deepEqual(panelSourcePageOutput.parse(source.structuredContent), {
    doc: citation.doc, pdf_page: 3, width: 100, height: 200, highlights,
  });
  assert.deepEqual(source._meta, { image: sourceImage });
  const sourcePaths = () => paths.filter((path) => path.startsWith("/feasibility/documents/"));
  const query = new URL(sourcePaths()[0]!, "http://localhost").searchParams;
  assert.equal(query.get("quote"), citation.quote);
  assert.equal(query.get("region"), "0,0,1,1");
  assert.equal((await call("panel_source_page", { project_id: 7, doc: citation.doc, pdf_page: 3, quote: "Un autre texte" })).isError, true);
  assert.equal((await call("panel_source_page", { project_id: 7, doc: "Different.pdf", pdf_page: 3 })).isError, true);
  assert.equal(sourcePaths().length, 1);
  for (const { doc, pdf_page, quote } of [riskCitation, procedureCitation]) {
    const cited = await call("panel_source_page", { project_id: 7, doc, pdf_page, quote });
    assert.deepEqual(panelSourcePageOutput.parse(cited.structuredContent).highlights, highlights);
    assert.deepEqual(cited._meta, { image: sourceImage });
    const sent = new URL(sourcePaths().at(-1)!, "http://localhost");
    assert.equal(sent.pathname, `/feasibility/documents/${sourceHash}/page/${pdf_page}`);
    assert.equal(sent.searchParams.get("quote"), quote);
    assert.equal(sent.searchParams.get("region"), "0,0,1,1");
  }

  const list = await rpc("tools/list", {});
  const tools: { name: string; _meta: object }[] = list.tools;
  assert.deepEqual(tools.find((tool) => tool.name === "show_study")?._meta, {
    ui: { resourceUri: "ui://faisabilis/study-v1" }, "openai/ui": { entrypoints: [{ type: "thread" }] },
  });
  assert.deepEqual(tools.find((tool) => tool.name === "panel_study")?._meta, { ui: { visibility: ["app"] } });
  assert.deepEqual(tools.find((tool) => tool.name === "panel_source_page")?._meta, { ui: { visibility: ["app"] } });
  const resource = (await rpc("resources/read", { uri: "ui://faisabilis/study-v1" })).contents[0];
  assert.equal(resource.mimeType, "text/html;profile=mcp-app");
  assert.deepEqual(resource._meta.ui.csp, { resourceDomains: ["https://study.example.test"], connectDomains: [] });
  assert.match(resource.text, /<script type="module"/);
  assert.doesNotMatch(resource.text, /<script[^>]*\bsrc=|<link[^>]*\brel=["']?stylesheet/i);

  progress = 99;
  assert.equal((await call("get_study", { project_id: 7 })).isError, true);
});

test("a recorded standard study keeps the engine's programme, figures, sources and panel assets", async (t) => {
  // Preserve the recorded figures and option ordering. Identifiers, citations and drawings are stand-ins.
  const recorded = JSON.parse(await readFile(new URL("./fixtures/standard-study.json", import.meta.url), "utf8"));
  const projectId = recorded.project.id;
  const scenarioId = recorded.scenarios[0].id;
  const path = `/feasibility/projects/${projectId}`;
  const citation = recorded.project.validation.agent_python_study.regulatory_rows[0].citations[0];
  const hash = recorded.assets.find(({ kind }: { kind: string }) => kind === "python_study_source_pdf").meta.document_sha256;
  const scenarios = structuredClone(recorded.scenarios);
  scenarios[0].metrics.it_power_mw = 20;
  scenarios[0].metrics.grid_request_mva = 25;
  const paths = new Map<string, object>([
    [path, recorded.project], [`${path}/runs`, recorded.runs], [`${path}/scenarios`, scenarios],
    [`${path}/assets`, recorded.assets], [`${path}/maquette?scenario=${scenarioId}`, recorded.maquette],
  ]);
  const picture = recorded.assets.find(({ kind }: { kind: string }) => kind === "plan_png");
  const engine = createServer((req, res) => {
    const source = new URL(req.url ?? "/", "http://localhost");
    res.setHeader("Content-Type", "application/json");
    if (source.pathname === `/feasibility/documents/${hash}/page/${citation.pdf_page}`) {
      assert.equal(source.searchParams.get("quote"), citation.quote);
      return res.end(JSON.stringify(recorded.page));
    }
    if (source.pathname === `/downloads/assets/${picture.id}`) {
      return res.setHeader("Content-Type", "image/png").end("synthetic plan");
    }
    const value = paths.get(req.url ?? "");
    if (value === undefined) return res.writeHead(404).end();
    res.end(JSON.stringify(value));
  });
  const dir = await mkdtemp(join(tmpdir(), "faisabilis-standard-study-"));
  const { http, store } = createFaisabilisServer(readConfig({ ENGINE_URL: await listen(engine), DATA_DIR: dir, PUBLIC_URL: "https://study.example.test/mcp" }));
  const origin = await listen(http);
  t.after(async () => {
    await Promise.all([close(http), close(engine)]);
    store.close();
    await rm(dir, { recursive: true, force: true });
  });
  const rpc = studyRpc(origin);
  const call = (name: string, args: object): Promise<CallToolResult> => rpc("tools/call", { name, arguments: args });

  const result = await call("get_study", { project_id: projectId, sections: ["rules", "files", "power", "operator_request"] });
  const study = getStudyOutput.parse(result.structuredContent);
  assert.equal(study.summary.programme, "collective_housing");
  assert.equal(study.summary.outcome, "buildable");
  assert.deepEqual(study.summary.options, recorded.modelOptions);
  assert.equal(study.power, undefined);
  assert.equal(study.operator_request, undefined);
  assert.doesNotMatch(assertPanelGuidance(result), /grid capacity/i);
  assert.deepEqual(study.rules?.[0]?.citations, [citation]);

  const shown = await call("show_study", { project_id: projectId });
  const panel = await call("panel_study", { project_id: projectId, scenario_id: scenarioId });
  const data = panelStudyOutput.parse(panel.structuredContent);
  const exact = recorded.scenarios.map(({ id, name, metrics }: { id: number; name: string; metrics: Record<string, number> }) =>
    ({ scenario_id: id, name, ...metrics }));
  assert.deepEqual(data.summary.options, exact);
  assert.deepEqual(shown._meta?.summary, data.summary);
  assert.deepEqual(shown._meta?.rules, study.rules);
  assert.deepEqual(shown._meta?.maquette, recorded.maquette.maquette);
  assert.deepEqual(panel._meta?.maquette, recorded.maquette.maquette);
  assert.deepEqual(study.files, data.files);
  const plan = data.files.find(({ kind }) => kind === "plan_png");
  assert.ok(plan);
  const response = await fetch(`${origin}${new URL(plan.url).pathname}`);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("Content-Type"), "image/png");

  const source = await call("panel_source_page", { project_id: projectId, ...citation });
  assert.deepEqual(panelSourcePageOutput.parse(source.structuredContent), {
    doc: citation.doc, pdf_page: citation.pdf_page, width: recorded.page.width,
    height: recorded.page.height, highlights: recorded.page.highlights,
  });
  assert.equal(source._meta?.image, recorded.page.image);

  for (const sheet of recorded.project.validation.agent_python_study.scenarios) sheet.builds_nothing = true;
  const noCapacity = getStudyOutput.parse((await call("get_study", { project_id: projectId })).structuredContent);
  assert.equal(noCapacity.summary.outcome, "no_capacity");
});
