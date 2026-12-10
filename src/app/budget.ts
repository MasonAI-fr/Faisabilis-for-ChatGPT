import type { App } from "@modelcontextprotocol/ext-apps";
import type { OpenAIExtensions } from "@openai/mcp-extensions/app";
import { assessPowerBudget } from "../shared/power-budget.js";
import { roundModelFigure } from "../shared/study-presentation.js";
import type { StudyOption, StudySummary } from "../shared/study-results.js";
import { announce, element } from "./dom.js";

const number = new Intl.NumberFormat("en", { maximumFractionDigits: 2 });

function power(value: number): string {
  const rounded = roundModelFigure(value);
  return rounded !== 0 && Math.abs(rounded) < 0.01 ? String(rounded) : number.format(rounded);
}

export function optionContext(option: StudyOption | undefined) {
  if (!option) return {};
  const { scenario_id, name, it_power_mw, total_power_mw } = option;
  return {
    scenario_id, option: name,
    it_power_mw: it_power_mw === undefined ? undefined : roundModelFigure(it_power_mw),
    total_power_mw: total_power_mw === undefined ? undefined : roundModelFigure(total_power_mw),
  };
}

export function createBudgetControl(
  app: App,
  openai: OpenAIExtensions,
  choose: (project: number, scenario?: number) => void,
  publish: (text: string, data: Record<string, unknown>) => void,
) {
  const input = element<HTMLInputElement>("budget-value");
  const down = element<HTMLButtonElement>("budget-down");
  const up = element<HTMLButtonElement>("budget-up");
  const send = element<HTMLButtonElement>("budget-send");
  const verdict = element("budget-verdict");
  const feedback = element("budget-send-status");
  let study: StudySummary | undefined;
  let scenario: number | undefined;
  let facts: string | undefined;
  let sending = false;

  function syncButtons() {
    down.disabled = !Number.isFinite(input.valueAsNumber) || input.valueAsNumber <= 0;
    send.disabled = !facts || sending;
  }

  function edit() {
    if (!study) return;
    const project = study.project_id;
    const value = input.valueAsNumber;
    const valid = Number.isFinite(value) && value >= 0;
    const invalid = !valid && (input.value !== "" || input.validity.badInput);
    input.setAttribute("aria-invalid", String(invalid));
    announce(feedback, "");

    if (!valid) {
      choose(project);
      verdict.dataset.kind = "invalid";
      announce(verdict, invalid ? "Enter a budget of zero MW or more." : "");
      if (facts) {
        const option = study.options.find(({ scenario_id }) => scenario_id === scenario);
        publish(`Power budget cleared for Faisabilis study ${project}.`, { project_id: project, ...optionContext(option) });
      }
      facts = undefined;
      syncButtons();
      return;
    }

    const decision = assessPowerBudget(study.options, value);
    const data: Record<string, unknown> = { project_id: project, budget_mw: value };
    let details: string;
    if (decision.kind === "missing") {
      choose(project);
      details = "There are too few power figures to compare the studied options with this budget.";
      facts = `Grid budget for Faisabilis study ${project} is ${value} MW. ${details}`;
    } else {
      const { option, margin_mw } = decision;
      choose(project, decision.kind === "fits" ? option.scenario_id : undefined);
      details = decision.kind === "fits"
        ? `${option.name} fits, ${power(margin_mw)} MW to spare.`
        : `No studied option fits. The smallest, ${option.name}, needs ${power(option.total_power_mw)} MW, ${power(-margin_mw)} MW over your budget.`;
      const total = decision.kind === "fits" ? ` Total power is ${power(option.total_power_mw)} MW.` : "";
      const it = option.it_power_mw === undefined ? "" : ` IT power is ${power(option.it_power_mw)} MW.`;
      facts = `Grid budget for Faisabilis study ${project} is ${value} MW. ${details}${total}${it}`;
      Object.assign(data, optionContext(option), { margin_mw: roundModelFigure(margin_mw) });
    }
    verdict.dataset.kind = decision.kind;
    announce(verdict, details);
    publish(facts, data);
    syncButtons();
  }

  function step(amount: number) {
    const value = input.valueAsNumber;
    input.value = String(Math.max(0, Number.isFinite(value) ? value + amount : amount));
    edit();
  }

  input.addEventListener("input", edit);
  down.onclick = () => step(-1);
  up.onclick = () => step(1);
  send.onclick = async () => {
    if (!facts || sending) return;
    const message = openai.message;
    if (!message && !app.getHostCapabilities()?.message?.text) {
      announce(feedback, "Send to chat is unavailable in this host.");
      return;
    }
    sending = true;
    syncButtons();
    announce(feedback, "Sending to chat…");
    try {
      const params = { role: "user" as const, content: [{ type: "text" as const, text: facts }] };
      const options = { timeout: 15_000 };
      const result = message ? await message.send(params, options) : await app.sendMessage(params, options);
      announce(feedback, result.isError ? "The message could not be sent. Try again." : "Sent to chat.");
    } catch {
      announce(feedback, "The message could not be sent. Try again.");
    } finally {
      sending = false;
      syncButtons();
    }
  };

  return {
    setStudy(next?: StudySummary, selected?: number) {
      if (study?.project_id !== next?.project_id) {
        input.value = "";
        input.removeAttribute("aria-invalid");
        facts = undefined;
        announce(verdict, "");
        announce(feedback, "");
        syncButtons();
      }
      study = next;
      scenario = selected;
    },
    hasDecision: () => facts !== undefined,
  };
}
