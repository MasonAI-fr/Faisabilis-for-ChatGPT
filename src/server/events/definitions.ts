import { createHash } from "node:crypto";
import { z } from "zod";
import { cadastralId, engineRunId } from "../../shared/contracts.js";

export const eventName = z.enum(["study.completed", "study.failed"]);
export type StudyEventName = z.infer<typeof eventName>;

export const eventArguments = z.strictObject({
  run_id: engineRunId.optional().describe("The run ID from launch_study. Omit it to monitor all runs launched through Faisabilis for ChatGPT."),
});
export type EventArguments = z.infer<typeof eventArguments>;

const commonPayload = z.strictObject({
  run_id: engineRunId,
  project_id: z.int(),
  plot: z.strictObject({ commune: z.string(), cadastral_ids: z.array(cadastralId) }),
  finished_at: z.iso.datetime().nullable(),
});

const completedPayload = commonPayload.extend({
  status: z.literal("completed"),
  outcome: z.enum(["buildable", "no_capacity"]),
  best_option: z.strictObject({
    name: z.string().optional(),
    it_power_mw: z.number(),
    total_power_mw: z.number().optional(),
    connection_voltage_kv: z.number().optional(),
  }).optional(),
  option_count: z.int().nonnegative(),
  url: z.url().optional().describe("PDF report URL, when available."),
});

const failedPayload = commonPayload.extend({
  status: z.enum(["failed", "cancelled"]),
  message: z.string(),
});

export type CompletedPayload = z.infer<typeof completedPayload>;
export type FailedPayload = z.infer<typeof failedPayload>;

function eventSchema(schema: z.ZodType) {
  const { $schema, ...definition } = z.toJSONSchema(schema, { target: "draft-07" });
  return definition;
}

const inputSchema = eventSchema(eventArguments);
export const eventDefinitions = [
  { name: "study.completed", description: "A Faisabilis study finished.", payload: completedPayload },
  { name: "study.failed", description: "A Faisabilis study failed or was cancelled.", payload: failedPayload },
].map(({ name, description, payload }) => ({
  name, description, delivery: ["webhook"], inputSchema, payloadSchema: eventSchema(payload),
}));

export function subscriptionId(principal: string, url: string, name: StudyEventName, args: EventArguments): string {
  // The only supported filter is run_id, so this object is already in canonical key order.
  const identity = JSON.stringify([principal, url, name, { run_id: args.run_id }]);
  return `sub_${createHash("sha256").update(identity).digest("hex")}`;
}
