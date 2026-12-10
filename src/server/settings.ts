import type { McpServer } from "@modelcontextprotocol/server";
import { createSettings } from "@openai/mcp-extensions/server";
import { z } from "zod";
import { maxDailyStudyLimit } from "./config.js";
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

  const read = () => ({ dailyStudyLimit: studies.dailyStudyLimit() });
  createSettings({ server: server.server, registerTool }).register({
    fields: {
      dailyStudyLimit: {
        schema: z.int().min(0).max(maxDailyStudyLimit),
        title: "Daily study limit",
        description: "Maximum new paid studies per day. Set to zero to pause new launches.",
      },
    },
    layout: [{ kind: "group", title: "Studies", items: [{ kind: "property", property: "dailyStudyLimit" }] }],
    read,
    update: ({ dailyStudyLimit }) => {
      if (dailyStudyLimit !== undefined) studies.setDailyStudyLimit(dailyStudyLimit);
      return read();
    },
  });
}
