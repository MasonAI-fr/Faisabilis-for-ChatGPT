import type { McpServer } from "@modelcontextprotocol/server";
import { createSettings } from "@openai/mcp-extensions/server";
import { z } from "zod";
import type { Studies } from "./studies.js";

export function registerStudySettings(server: McpServer, studies: Studies): void {
  const registerTool = ((
    name: Parameters<McpServer["registerTool"]>[0],
    config: Parameters<McpServer["registerTool"]>[1],
    handler: Parameters<McpServer["registerTool"]>[2],
  ) => {
    const read = name === "settings.read";
    return server.registerTool(name, {
      ...config,
      title: read ? "Read Faisabilis settings" : "Save Faisabilis settings",
      description: read
        ? "Use this when opening the Faisabilis settings page."
        : "Use this when the user saves a change on the Faisabilis settings page.",
      annotations: { readOnlyHint: read, destructiveHint: false, idempotentHint: true, openWorldHint: false },
      _meta: { ...config._meta, ui: { visibility: ["app"] } },
    }, handler);
  }) as McpServer["registerTool"];

  const read = () => ({ dailyStudyLimit: studies.dailyStudyLimit()?.toString() ?? "" });
  createSettings({ server: server.server, registerTool }).register({
    fields: {
      dailyStudyLimit: {
        schema: z.string().trim().regex(/^\d*$/, "Enter a nonnegative whole number or leave it blank.")
          .refine((value) => Number.isSafeInteger(Number(value)), "Enter a smaller whole number."),
        title: "Daily study limit",
        description: "Maximum new paid studies per day, including launches from your dot. Leave blank for no limit. Enter 0 to pause new launches.",
      },
    },
    layout: [{ kind: "group", title: "Studies", items: [{ kind: "property", property: "dailyStudyLimit" }] }],
    read,
    update: ({ dailyStudyLimit }) => {
      if (dailyStudyLimit !== undefined) {
        studies.setDailyStudyLimit(dailyStudyLimit === "" ? undefined : Number(dailyStudyLimit));
      }
      return read();
    },
  });
}
