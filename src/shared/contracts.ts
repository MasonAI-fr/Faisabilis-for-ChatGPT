import { z } from "zod";

const identifier = z.string().min(1).max(100);
export const engineRunId = z.string().min(1);
export const cadastralId = z.string().regex(/^(?:\d{5}|2[AB]\d{3})\d{3}[A-Z0-9]{2}\d{4}$/);
export const checkPlotInput = z.object({
  commune: z.string().max(120).optional().describe("French commune name or five-character INSEE code."),
  section: z.string().max(20).optional().describe("One or two letters or digits."),
  number: z.string().max(20).optional().describe("Parcel number as one to four digits."),
  cadastral_id: z.string().max(30).optional().describe("Full 14-character cadastral ID. Use in place of commune, section and number."),
  target_it_mw: z.number().positive().optional().describe("Target IT power in MW, if the user supplied one."),
}).strict();

export const launchStudyInput = z.object({
  quote_id: identifier.describe("Quote ID from check_plot."),
  approved_credits: z.int().nonnegative().describe("Exact credit price shown to and approved by the user."),
}).strict();

export const studyLookupInput = z.object({
  run_id: engineRunId.optional().describe("Engine run ID from launch_study."),
  study_id: identifier.optional().describe("Faisabilis study ID from launch_study."),
}).strict();

export const plotCheckStatus = z.enum([
  "studyable", "contact", "not_studyable", "unpriced", "unavailable", "site_unresolved",
]);
export const runStatus = z.enum([
  "queued", "running", "cancellation_requested", "completed", "failed", "cancelled",
]);
const statusForChat = z.enum(["queued", "running", "completed", "failed", "cancelled"]);
const dateTime = z.iso.datetime();

export const plotSchema = z.object({
  commune: z.string(),
  insee: z.string(),
  department: z.string().optional(),
  cadastral_ids: z.array(cadastralId),
  area_m2: z.number().positive().optional(),
  zone: z.object({
    label: z.string(),
    description: z.string().optional(),
    regulation_document: z.string().optional(),
  }).optional(),
  aerial_url: z.url().optional(),
  map_url: z.url(),
});

export const studySchema = z.object({
  study_id: identifier,
  project_id: z.int(),
  run_id: engineRunId,
  status: runStatus,
  launched_at: dateTime,
  credits_charged: z.int().nonnegative(),
  free_cancel_until: dateTime.nullable(),
});

export const permissionNote = "Whether a data center is allowed on this plot is not known at this stage. The zone label is a hint, not the rule. The study reads the regulation and answers with the page.";

export const creditsOutput = z.object({
  available_credits: z.number(),
  reserved_credits: z.number(),
  unlimited_credits: z.literal(true).optional(),
});

export const checkPlotOutput = z.object({
  quote_id: identifier,
  plot: plotSchema,
  study: z.object({
    status: plotCheckStatus,
    credits_required: z.int().nonnegative().optional(),
    duration_note: z.literal("about one hour"),
  }),
  balance: creditsOutput.optional(),
  already_studied: studySchema.nullable(),
  permission_note: z.literal(permissionNote),
});

export const launchStudyOutput = z.object({
  study: studySchema,
  replayed: z.boolean(),
  attempts_recorded: z.int().positive(),
  next: z.string(),
});

export const studyStatusOutput = z.object({
  status: statusForChat,
  step: z.object({ key: z.string(), label: z.string() }).optional(),
  progress_pct: z.int().min(0).max(100),
  elapsed_minutes: z.number().nonnegative(),
  pages_read: z.int().nonnegative().optional(),
  official_sources: z.int().nonnegative().optional(),
  current_document: z.string().optional(),
});

export const cancelStudyOutput = z.object({
  study_id: identifier,
  run_id: engineRunId,
  status: runStatus,
  free_cancel_until: dateTime.nullable(),
});

export const listStudiesOutput = z.object({
  studies: z.array(z.object({
    study_id: identifier,
    run_id: engineRunId,
    plot: plotSchema,
    status: runStatus,
    outcome: z.enum(["buildable", "no_capacity"]).optional(),
    best_it_power_mw: z.number().nonnegative().optional(),
    launched_at: dateTime,
    finished_at: dateTime.nullable(),
    attempts_recorded: z.int().positive(),
  })),
});

export type CheckPlotInput = z.infer<typeof checkPlotInput>;
export type CreditBalance = z.infer<typeof creditsOutput>;
export type LaunchStudyInput = z.infer<typeof launchStudyInput>;
export type StudyLookup = z.infer<typeof studyLookupInput>;
export type Plot = z.infer<typeof plotSchema>;
export type PlotCheckStatus = z.infer<typeof plotCheckStatus>;
export type RunStatus = z.infer<typeof runStatus>;
export type Study = z.infer<typeof studySchema>;
export type CheckPlot = z.infer<typeof checkPlotOutput>;
export type LaunchStudy = z.infer<typeof launchStudyOutput>;
export type StudyStatus = z.infer<typeof studyStatusOutput>;
export type ListStudies = z.infer<typeof listStudiesOutput>;
