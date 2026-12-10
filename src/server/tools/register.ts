import { readFile } from "node:fs/promises";
import type { McpServer } from "@modelcontextprotocol/server";
import type { OpenAIUiResourceMetadata, OpenAIUiToolMetadata } from "@openai/mcp-extensions/server";
import {
  getStudyInput, getStudyOutput, panelSourcePageInput, panelSourcePageOutput, panelStudyInput, panelStudyOutput,
  showStudyInput, showStudyOutput, tableSections,
  type GetStudy, type GetStudyInput, type PanelSourcePageInput, type PanelStudyInput, type ShowStudyInput,
} from "../../shared/study-results.js";
import { roundModelFigure, studySummaryForModel } from "../../shared/study-presentation.js";
import { ToolError } from "../errors.js";
import { readOnly, success, tool } from "../register.js";
import type { StudyResults } from "./study-results.js";

const uri = "ui://faisabilis/study-v1";
const mimeType = "text/html;profile=mcp-app";
const bundle = new URL("../../../dist/app/app.html", import.meta.url);
const panel = {
  tool: "show_study",
  views: ["Study", "Sources", "Pictures"],
  offer_report_pdf: "only_when_user_asks_for_a_file",
} satisfies GetStudy["panel"];
const panelReading = "Direct the user to Study, Sources, and Pictures in the panel. Offer the report PDF only when the user asks for a file.";
const openPanel = `Open the panel with show_study. ${panelReading}`;

export function registerStudyResults(server: McpServer, studies: StudyResults, publicOrigin: string): void {
  server.registerResource("faisabilis-study", uri, { title: "Faisabilis study", mimeType }, async () => ({
    contents: [{
      uri, mimeType,
      text: await readFile(bundle, "utf8"),
      _meta: {
        ui: { csp: { resourceDomains: [publicOrigin], connectDomains: [] } },
        "openai/ui": { preferredDisplayMode: "fullscreen", availableDisplayModes: ["fullscreen"] } satisfies OpenAIUiResourceMetadata,
      },
    }],
  }));

  server.registerTool("get_study", {
    title: "Read a finished study",
    description: `Use this when you need a finished study's outcome, programme figures or cited rules. Quote the rules as written and cite the document and PDF page. Say ‘the study estimates’ when reporting figures. For data center studies, say the grid operator must confirm capacity. ${openPanel}`,
    inputSchema: getStudyInput,
    outputSchema: getStudyOutput,
    annotations: readOnly,
  }, tool(async (input: GetStudyInput) => {
    const data = await studies.get(input);
    data.summary = studySummaryForModel(data.summary);
    for (const section of ["rules", ...tableSections.options] as const) {
      if (section === "next_studies") continue;
      const rows = data[section];
      if (rows) data[section] = rows.map((row) => typeof row.value === "number" ? { ...row, value: roundModelFigure(row.value) } : row);
    }
    const grid = data.summary.programme === undefined ? " Grid capacity must be confirmed by the operator." : "";
    return success({ ...data, panel }, `Finished Faisabilis study for ${data.summary.plot.commune ?? `project ${data.summary.project_id}`}.${grid} ${openPanel}`);
  }));

  server.registerTool("show_study", {
    title: "Faisabilis study",
    description: `Use this when the user wants to see a finished study, its options or the 3D view beside the conversation. ${panelReading}`,
    inputSchema: showStudyInput,
    outputSchema: showStudyOutput,
    annotations: readOnly,
    _meta: {
      ui: { resourceUri: uri },
      "openai/ui": { entrypoints: [{ type: "thread" }] } satisfies OpenAIUiToolMetadata,
    },
  }, tool(async ({ project_id, scenario_id }: ShowStudyInput) => {
    if (project_id === undefined) {
      if (scenario_id !== undefined) throw new ToolError("Provide the project ID to open a particular option.");
      return { ...success({ panel }, `Choose a study from the Faisabilis panel. ${panelReading}`), _meta: { view: "list" } };
    }
    const { data, maquette } = await studies.panel({ project_id, scenario_id });
    return {
      ...success({ summary: studySummaryForModel(data.summary), scenario_id: data.scenario_id, panel }, `Opened the Faisabilis study panel. ${panelReading}`),
      _meta: { summary: data.summary, rules: data.rules, maquette, files: data.files, reading: data.reading },
    };
  }));

  server.registerTool("panel_study", {
    title: "Load a study option",
    description: "Use this when the Faisabilis panel needs the selected option, its figures, cited rules, files and 3D view.",
    inputSchema: panelStudyInput,
    outputSchema: panelStudyOutput,
    annotations: readOnly,
    _meta: { ui: { visibility: ["app"] } },
  }, tool(async (input: PanelStudyInput) => {
    const { data, maquette } = await studies.panel(input);
    return { ...success(data, "Loaded the Faisabilis study option."), _meta: { maquette } };
  }));

  server.registerTool("panel_source_page", {
    title: "Read a cited page",
    description: "Use this when the Faisabilis panel opens a citation and needs its source page and quote highlight.",
    inputSchema: panelSourcePageInput,
    outputSchema: panelSourcePageOutput,
    annotations: readOnly,
    _meta: { ui: { visibility: ["app"] } },
  }, tool(async (input: PanelSourcePageInput) => {
    const { data, image } = await studies.sourcePage(input);
    return { ...success(data, "Loaded the cited page."), _meta: { image } };
  }));
}
