import assert from "node:assert/strict";
import { test } from "node:test";
import { createSources } from "../src/app/sources.js";

class TestNode {
  children: TestNode[] = [];
  textContent = "";
  className = "";
  dataset = {};
  onclick?: () => void;

  append(...children: TestNode[]) {
    this.children.push(...children);
  }

  replaceChildren(...children: TestNode[]) {
    this.children = children;
  }

  focus() {}

  citationLabels(): string[] {
    if (this.className.split(" ").includes("citation-link")) return [this.textContent];
    return this.children.flatMap((child) => child.citationLabels());
  }
}

test("Sources labels every cited page, including the only citation on a rule with a named source", (t) => {
  const rules = new TestNode();
  const elements = new Map([["rules", rules]]);
  const previousDocument = Object.getOwnPropertyDescriptor(globalThis, "document");
  Object.defineProperty(globalThis, "document", {
    configurable: true,
    value: {
      createElement: () => new TestNode(),
      getElementById(id: string) {
        if (!elements.has(id)) elements.set(id, new TestNode());
        return elements.get(id);
      },
    },
  });
  t.after(() => {
    if (previousDocument) Object.defineProperty(globalThis, "document", previousDocument);
    else Reflect.deleteProperty(globalThis, "document");
  });

  const requests: unknown[] = [];
  const sources = createSources({
    async callServerTool(request) {
      requests.push(request);
      return { isError: true, content: [] };
    },
  });
  const first = { doc: "Plan local.pdf", pdf_page: 7, quote: "  Implantation sur la parcelle.  " };
  sources.setRules(12, [
    { label: "Implantation", source: "Règlement local, article 4", citations: [first] },
    { label: "Hauteur", citations: [{ doc: "Plan local.pdf", pdf_page: 9 }, { doc: "Annexe.pdf", pdf_page: 3 }] },
  ]);
  assert.deepEqual(rules.children.map((card) => card.citationLabels()), [
    ["Plan local.pdf · Page 7"],
    ["Plan local.pdf · Page 9", "Annexe.pdf · Page 3"],
  ]);

  rules.children[0]?.children[0]?.onclick?.();
  assert.deepEqual(requests, [{ name: "panel_source_page", arguments: { project_id: 12, ...first } }]);
});
