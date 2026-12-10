import type { StudyOption, StudySummary } from "./study-results.js";

const modelDecimals = new Intl.NumberFormat("en-US", { maximumFractionDigits: 2, useGrouping: false });

export function roundModelFigure(value: number): number {
  const rounded = Number(modelDecimals.format(value));
  // Retain small nonzero figures so rounding does not imply zero capacity or margin.
  return rounded === 0 && value !== 0 ? Number(value.toPrecision(2)) : rounded;
}

export function studyOptionForModel(option: StudyOption): StudyOption {
  return Object.fromEntries(
    Object.entries(option).map(([key, value]) => [key, typeof value === "number" ? roundModelFigure(value) : value]),
  ) as StudyOption;
}

export function studySummaryForModel(summary: StudySummary): StudySummary {
  const plot = { ...summary.plot };
  if (plot.area_m2 !== undefined) plot.area_m2 = roundModelFigure(plot.area_m2);
  const options = summary.options.map(studyOptionForModel);
  return { ...summary, plot, options };
}
