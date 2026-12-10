import type { StudyOption } from "./study-results.js";

type PoweredOption = StudyOption & { total_power_mw: number };
export type BudgetDecision =
  | { kind: "fits" | "over"; option: PoweredOption; margin_mw: number }
  | { kind: "missing" };

export function assessPowerBudget(options: readonly StudyOption[], budgetMw: number): BudgetDecision {
  let best: (PoweredOption & { it_power_mw: number }) | undefined;
  let smallest: PoweredOption | undefined;
  for (const option of options) {
    const { total_power_mw, it_power_mw } = option;
    if (total_power_mw === undefined || !Number.isFinite(total_power_mw) || total_power_mw < 0) continue;
    if (!smallest || total_power_mw < smallest.total_power_mw) smallest = { ...option, total_power_mw };
    if (total_power_mw <= budgetMw && it_power_mw !== undefined && Number.isFinite(it_power_mw) && it_power_mw >= 0
      && (!best || it_power_mw > best.it_power_mw)) {
      best = { ...option, total_power_mw, it_power_mw };
    }
  }
  if (best) return { kind: "fits", option: best, margin_mw: budgetMw - best.total_power_mw };
  if (smallest && smallest.total_power_mw > budgetMw) {
    return { kind: "over", option: smallest, margin_mw: budgetMw - smallest.total_power_mw };
  }
  return { kind: "missing" };
}
