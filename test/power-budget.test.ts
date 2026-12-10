import assert from "node:assert/strict";
import { test } from "node:test";
import { assessPowerBudget } from "../src/shared/power-budget.js";

const compact = { scenario_id: 1, name: "First option", total_power_mw: 86.3, it_power_mw: 57.5 };
const airy = { scenario_id: 2, name: "Second option", total_power_mw: 41.9, it_power_mw: 28 };

test("the study budget selects the highest studied IT capacity that fits", () => {
  assert.deepEqual(assessPowerBudget([airy, compact], 90), { kind: "fits", option: compact, margin_mw: 90 - 86.3 });
  assert.deepEqual(assessPowerBudget([compact, airy], 50), { kind: "fits", option: airy, margin_mw: 50 - 41.9 });
  assert.deepEqual(assessPowerBudget([compact, airy], 40), { kind: "over", option: airy, margin_mw: 40 - 41.9 });
});

test("budget comparisons use the original figures at the threshold and retain missing values", () => {
  const justOver = { ...compact, total_power_mw: 86.30000000001 };
  assert.equal(assessPowerBudget([justOver], 86.3).kind, "over");
  assert.deepEqual(assessPowerBudget([compact], 86.3), { kind: "fits", option: compact, margin_mw: 0 });
  assert.deepEqual(assessPowerBudget([{ ...compact, it_power_mw: undefined }], 90), { kind: "missing" });
  assert.deepEqual(assessPowerBudget([{ ...compact, total_power_mw: undefined }], 90), { kind: "missing" });
});
