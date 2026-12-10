import type { CallToolResult, ContentBlock, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  cancelStudyOutput, checkPlotInput, checkPlotOutput, launchStudyInput, launchStudyOutput,
  listStudiesOutput, studyLookupInput, studyStatusOutput,
} from "../shared/contracts.js";
import { EngineError } from "./engine.js";
import { ToolError } from "./errors.js";
import type { Studies } from "./studies.js";

export const instructions = [
  "Faisabilis screens French parcels for data centers. Use check_plot for the parcel, aerial photo and price.",
  "Never state that a use is allowed before a study says so.",
  "Show the plot and state the price before each paid study. Ask for approval before calling launch_study.",
  "After launching, subscribe to study.completed and study.failed if available. Otherwise use study_status to follow the run.",
  "Cite the document and page for planning rules.",
].join(" ");

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };

function success(data: Record<string, unknown>, text: string, image?: Buffer): CallToolResult {
  const content: ContentBlock[] = [{ type: "text", text }];
  if (image) {
    content.push({
      type: "image", mimeType: "image/jpeg", data: image.toString("base64"),
      annotations: { audience: ["user"] },
    });
  }
  return { content, structuredContent: data };
}

function failure(message: string, details: Record<string, unknown> = {}): CallToolResult {
  return {
    isError: true, content: [{ type: "text", text: message }], structuredContent: { message, ...details },
  };
}

function tool<Input>(handler: (input: Input) => Promise<CallToolResult>) {
  return async (input: Input) => {
    try {
      return await handler(input);
    } catch (error) {
      if (error instanceof ToolError) return failure(error.message, error.details);
      if (error instanceof EngineError) {
        if (error.kind === "timeout") return failure("The Faisabilis engine timed out. Try again shortly.");
        if (error.status === 404) return failure("The engine could not find that study. Use list_studies to confirm the study ID.");
        return failure("The Faisabilis engine could not provide the requested data. Try again shortly.");
      }
      return failure("Faisabilis could not complete this request. Try again shortly.");
    }
  };
}

export function registerTools(server: McpServer, studies: Studies): void {
  // Invalid tool arguments are rejected before the SDK invokes the registered callback.
  server.server.use("tools/call", (request, context, next) => {
    if (request.params?.name === "launch_study" && !launchStudyInput.safeParse(request.params.arguments).success) {
      studies.recordInvalidLaunch();
      return failure("Give the quote ID from check_plot and the exact whole-number credit price the user approved.");
    }
    return next(request, context);
  });

  server.registerTool("check_plot", {
    title: "Check a plot",
    description: "Use this when you need a French plot's area, indicative planning zone, aerial photo and study price. The zone is a hint. Never state that a data center is allowed from this check.",
    inputSchema: checkPlotInput,
    outputSchema: checkPlotOutput,
    annotations: { ...readOnly, openWorldHint: true },
  }, tool(async (input: z.infer<typeof checkPlotInput>) => {
    const result = await studies.checkPlot(input);
    return success(result.data, result.text, result.image);
  }));

  server.registerTool("launch_study", {
    title: "Launch a paid study",
    description: "Use this when the user has approved a specific plot and the exact credit price from check_plot. Start the paid study and return its run ID. Repeat the same approved call after a timeout to recover the existing run.",
    inputSchema: launchStudyInput,
    outputSchema: launchStudyOutput,
    annotations: write,
  }, tool(async (input: z.infer<typeof launchStudyInput>) => {
    const data = await studies.launch(input);
    const action = data.replayed ? "Returning the existing study." : "The paid study was launched.";
    return success(data, `${action} Current status is ${data.study.status}. Follow it with study_status.`);
  }));

  server.registerTool("study_status", {
    title: "Follow a study",
    description: "Use this when you need the current status, progress or activity for a study already launched through Faisabilis.",
    inputSchema: studyLookupInput,
    outputSchema: studyStatusOutput,
    annotations: readOnly,
  }, tool(async (input: z.infer<typeof studyLookupInput>) => {
    const data = await studies.status(input);
    const status = data.status === "completed" && data.progress_pct < 100
      ? "The run ended before a full study was delivered."
      : `Study status is ${data.status} at ${data.progress_pct}%.`;
    return success(data, data.step && data.status === "running" ? `${status} ${data.step.label}.` : status);
  }));

  server.registerTool("cancel_study", {
    title: "Cancel a study",
    description: "Use this when the user asks to stop a study during its free cancellation window. Return the confirmed cancellation status.",
    inputSchema: studyLookupInput,
    outputSchema: cancelStudyOutput,
    annotations: write,
  }, tool(async (input: z.infer<typeof studyLookupInput>) => {
    const data = await studies.cancel(input);
    const message = data.status === "cancellation_requested"
      ? "Cancellation requested. Use study_status to confirm when the study stops."
      : `Study status is ${data.status}.`;
    return success(data, message);
  }));

  server.registerTool("list_studies", {
    title: "List studies",
    description: "Use this when you want to find a study launched through Faisabilis or see the latest status of previous studies.",
    inputSchema: z.strictObject({}),
    outputSchema: listStudiesOutput,
    annotations: readOnly,
  }, tool(async () => {
    const data = await studies.list();
    const count = data.studies.length;
    return success(data, count ? `${count} ${count === 1 ? "study" : "studies"}, newest first.` : "There are no launched studies.");
  }));
}
