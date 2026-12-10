import { z } from "zod";
import { plotSchema, studySchema } from "./contracts.js";

export const projectId = z.int().positive();
export const scenarioId = z.int().positive();
const studyId = studySchema.shape.study_id;

export const tableSections = z.enum([
  "power", "operator_request", "procedures", "risks", "heat", "connectivity",
  "alternatives", "doctrine", "surveys", "next_studies",
]);
const studySection = z.enum(["summary", "rules", ...tableSections.options, "files"]);

export const getStudyInput = z.strictObject({
  project_id: projectId.optional().describe("Project ID of a finished study. Use in place of study_id."),
  study_id: studyId.optional().describe("Study ID from launch_study or list_studies."),
  sections: z.array(studySection).optional().describe("Sections to include. Summary is always returned."),
  scenario_id: scenarioId.optional().describe("Use this option's tables when present."),
});

export const showStudyInput = z.strictObject({
  project_id: projectId.optional().describe("Project ID of the finished study to open."),
  scenario_id: scenarioId.optional().describe("Option to show first. Defaults to the first option in the study."),
});

export const panelStudyInput = showStudyInput.required({ project_id: true });

const text = z.string().optional();
export const studyRow = z.object({
  label: text,
  subtitle: text,
  value: z.union([z.string().min(1), z.number()]).optional(),
  unit: text,
  source: text,
  source_url: text,
  source_status: text,
  citations: z.array(z.object({
    doc: text,
    pdf_page: z.int().positive().optional(),
    quote: text,
    page_region: z.array(z.number()).length(4).optional(),
  })).optional(),
  official_quote: text,
  calculation: text,
  explanation: text,
  regime: text,
  threshold: text,
  figure: text,
  level: text,
});

export const optionFigures = z.object({
  it_power_mw: z.number().optional(),
  total_power_mw: z.number().optional(),
  grid_request_mva: z.number().optional(),
  connection_voltage_kv: z.number().optional(),
  capacity_limit: text,
  data_floors: z.int().optional(),
  height_m: z.number().optional(),
  footprint_pct: z.number().optional(),
  sdp_m2: z.number().optional(),
  first_phase_it_mw: z.number().optional(),
  recoverable_heat_mw: z.number().optional(),
});
const figure = z.number().optional();
export const standardOptionFigures = optionFigures.pick({ height_m: true, footprint_pct: true }).extend({
  sdp_m2: figure.describe("Floor area (surface de plancher) in square metres."),
  shab_m2: figure.describe("Living area (surface habitable) in square metres."),
  units: figure.describe("Total homes reported by the scenario."),
  collective_units: figure.describe("Homes in collective housing."),
  houses_count: figure.describe("Individual houses."),
  hotel_room_count: figure.describe("Hotel rooms."),
  levels: figure,
  floors: figure,
  footprint_m2: figure,
  green_area_m2: figure,
  full_ground_area_m2: figure,
  parking_spaces: figure,
  parking_spaces_outdoor: figure,
  parking_spaces_covered: figure,
  parking_underground_spaces: figure,
  parking_spaces_required_min: figure,
  parking_spaces_allowed_max: figure,
  bicycle_spaces: figure,
  bicycle_area_m2: figure,
});
const studyOption = optionFigures.extend({ ...standardOptionFigures.shape, scenario_id: scenarioId, name: z.string() });
const resultPlot = plotSchema.pick({ commune: true, insee: true, cadastral_ids: true, area_m2: true, zone: true })
  .partial({ commune: true, insee: true });

const studySummary = z.object({
  project_id: projectId,
  study_id: studyId.optional(),
  programme: text.describe("Engine programme for standard studies, for example collective_housing."),
  plot: resultPlot,
  finished_at: z.iso.datetime().nullable(),
  outcome: z.enum(["buildable", "no_capacity"]),
  options: z.array(studyOption),
  rule_count: z.int().nonnegative(),
  table_counts: z.partialRecord(tableSections, z.int().nonnegative()),
  methodology: text,
});

export const studyFileKind = z.enum([
  "report_pdf", "presentation_png", "plan_png", "presentation_street_png",
  "relief_plan_png", "relief_cut_png", "relief_cut_cross_png", "relief_section_png",
  "electricity_grid_map_png", "maquette_view_png",
]);
const studyFiles = z.array(z.object({ kind: studyFileKind, scenario_id: scenarioId.optional(), url: z.url() }));
const rows = z.array(studyRow).optional();
const studyPanel = z.object({
  tool: z.literal("show_study").describe("The tool that opens the study panel."),
  views: z.array(z.enum(["Study", "Sources", "Pictures"])).describe("Direct the user to these views to read the study."),
  offer_report_pdf: z.literal("only_when_user_asks_for_a_file"),
});

export const getStudyOutput = z.object({
  summary: studySummary,
  panel: studyPanel,
  scenario_id: scenarioId.optional(),
  rules: rows,
  power: rows,
  operator_request: rows,
  procedures: rows,
  risks: rows,
  heat: rows,
  connectivity: rows,
  alternatives: rows,
  doctrine: rows,
  surveys: rows,
  next_studies: z.array(z.string()).optional(),
  files: studyFiles.optional(),
});

export const showStudyOutput = getStudyOutput.pick({ summary: true, scenario_id: true, panel: true })
  .partial({ summary: true });
const studyReading = getStudyOutput.pick({ risks: true, procedures: true, next_studies: true });
export const panelStudyOutput = getStudyOutput.pick({ summary: true, scenario_id: true, rules: true, files: true })
  .required({ files: true }).extend({ reading: studyReading });

export const panelSourcePageInput = z.strictObject({
  project_id: projectId.describe("The completed study that cites this document."),
  doc: z.string().min(1).describe("Document filename in the citation."),
  pdf_page: z.int().positive().describe("PDF page number in the citation."),
  quote: z.string().min(1).optional().describe("Exact French quote from the citation."),
});

export const pageHighlight = z.array(z.number()).length(4);
export const panelSourcePageOutput = z.object({
  doc: z.string(),
  pdf_page: z.int().positive(),
  width: z.int().positive(),
  height: z.int().positive(),
  highlights: z.array(pageHighlight),
});

export type GetStudyInput = z.infer<typeof getStudyInput>;
export type ShowStudyInput = z.infer<typeof showStudyInput>;
export type PanelStudyInput = z.infer<typeof panelStudyInput>;
export type GetStudy = z.infer<typeof getStudyOutput>;
export type ShowStudy = z.infer<typeof showStudyOutput>;
export type PanelStudy = z.infer<typeof panelStudyOutput>;
export type StudyReading = z.infer<typeof studyReading>;
export type StudyRule = z.infer<typeof studyRow>;
export type PanelSourcePageInput = z.infer<typeof panelSourcePageInput>;
export type PanelSourcePage = z.infer<typeof panelSourcePageOutput>;
export type StudySummary = z.infer<typeof studySummary>;
export type StudyOption = z.infer<typeof studyOption>;
export type StudyFile = z.infer<typeof studyFiles>[number];
export type StudyListRun = { project_id: number; progress_pct: number; best_it_power_mw?: number };
