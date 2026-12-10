import type { CallToolResult, ContentBlock, McpServer } from "@modelcontextprotocol/server";
import { z } from "zod";
import {
  cancelStudyOutput, checkPlotInput, checkPlotOutput, creditsOutput, launchStudyInput, launchStudyOutput,
  listStudiesOutput, standardProgrammeLabels, studyLookupInput, studyStatusOutput,
} from "../shared/contracts.js";
import { roundModelFigure } from "../shared/study-presentation.js";
import { EngineError } from "./engine.js";
import { ToolError } from "./errors.js";
import { aerialResourceUri } from "./aerial-preview.js";
import { registerStudySettings } from "./settings.js";
import type { Studies } from "./studies.js";

export const instructions = [
  "Faisabilis studies data center sites in France.",
  "Ask which programme if missing.",
  "Use check_plot first. Only a study can say what is allowed. Cite document and page.",
  "Get approval for plot and price before each launch_study.",
  "Confirm once. For launch only, offer once in one sentence to tell them here when it ends.",
  "On yes or request, subscribe to study.completed and study.failed for the run_id.",
  "Never describe alerts as unavailable. End the turn.",
  "Call study_status only when asked. Do not poll or search the web.",
  "In ChatGPT, launch a standard feasibility study (base rate 1 credit) or a data center study (base rate 3 credits). Present the selected programme and exact check_plot quote before asking for approval.",
  "For standard feasibility studies, confirm the launch and use study_status when asked for updates. The notification and grid comparison instructions apply to data center studies.",
  "If setup fails, offer to retry.",
  "Give the price, free cancellation deadline and typical duration. Use the offer ‘Would you like me to tell you in this chat when the study finishes?’ Subscribe immediately if the user already asked for an update. Confirm the notification after both subscriptions succeed.",
  "Reuse a matching study reported by already_studied. Honor any study cap set by the user or in plugin settings.",
  "When a data center study finishes, read summary, rules and power with get_study. Compare outcomes, estimated IT power, connection voltage, grid connection and the decisive rule.",
  "When a site has no capacity, offer a plot from alternatives and a draft from operator_request. Use figures from tool results.",
].join(" ");

const readOnly = { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false };
const write = { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false };
const utcDeadline = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", dateStyle: "medium", timeStyle: "medium" });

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

export { readOnly, success, tool };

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
    description: "Use this when you need a French plot's area, indicative planning zone, aerial photo, study price, credit balance or status of a matching study launched today. The zone is a hint. Never state that a data center is allowed from this check. Apply the same rule for standard programmes and ask which programme if missing.",
    inputSchema: checkPlotInput,
    outputSchema: checkPlotOutput,
    annotations: { ...readOnly, openWorldHint: true },
    _meta: { ui: { resourceUri: aerialResourceUri } },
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
    const { credits_charged: price, free_cancel_until: deadline, status } = data.study;
    const study = data.study.programme
      ? `standard feasibility study for ${standardProgrammeLabels[data.study.programme]}`
      : "data center study";
    const confirmation = data.replayed ? `This ${study} was already launched and is ${status.replaceAll("_", " ")}.`
      : `The ${study} has started.`;
    const cancellation = deadline
      ? `The free cancellation deadline is ${utcDeadline.format(new Date(deadline))} UTC.`
      : "The free cancellation deadline is unavailable.";
    return success(data, [
      confirmation, `The price is ${price} ${price === 1 ? "credit" : "credits"}.`, cancellation,
      "A study takes about one hour from launch.", data.next,
    ].join(" "));
  }));

  server.registerTool("study_status", {
    title: "Follow a study",
    description: "Use this when the user asks for the current status, progress or activity of a study launched through Faisabilis.",
    inputSchema: studyLookupInput,
    outputSchema: studyStatusOutput,
    annotations: readOnly,
  }, tool(async (input: z.infer<typeof studyLookupInput>) => {
    const data = await studies.status(input);
    const status = data.status === "completed" && data.progress_pct < 100
      ? "The run ended before a full study was delivered."
      : `Study status is ${data.status} at ${data.progress_pct}%.`;
    const message = data.programme ? `The study covers ${standardProgrammeLabels[data.programme]}. ${status}` : status;
    return success(data, data.step && data.status === "running" ? `${message} ${data.step.label}.` : message);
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
      ? "Cancellation requested."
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
    const rows = await studies.list();
    const runs = Object.fromEntries(rows.map(({ study_id, project_id, progress_pct, best_it_power_mw }) =>
      [study_id, { project_id, progress_pct, best_it_power_mw }]));
    const data = { studies: rows.map(({ project_id, progress_pct, best_it_power_mw, ...row }) => ({
      ...row, best_it_power_mw: best_it_power_mw === undefined ? undefined : roundModelFigure(best_it_power_mw),
    })) };
    const count = rows.length;
    const message = count ? `${count} ${count === 1 ? "study" : "studies"}, newest first.` : "There are no launched studies.";
    return { ...success(data, message), _meta: { runs } };
  }));

  server.registerTool("credits", {
    title: "Check study credits",
    description: "Use this when the user asks how many Faisabilis study credits are available or reserved.",
    inputSchema: z.strictObject({}),
    outputSchema: creditsOutput,
    annotations: readOnly,
  }, tool(async () => {
    const { data, text } = await studies.credits();
    return success(data, text);
  }));

  registerStudySettings(server, studies);
}
