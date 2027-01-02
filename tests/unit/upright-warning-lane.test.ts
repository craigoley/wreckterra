// @source-text-subject The shipped stylesheet determines the warning positions.
import { readFileSync } from "node:fs";
import { expect, it } from "vitest";

type View = { width: number; height: number };

const edge = 0.6;
const warnings = [".missile-warning", ".lock-warning"];
const sheet = new CSSStyleSheet();
sheet.replaceSync(readFileSync("src/styles.css", "utf8"));

// jsdom parses the stylesheet but does not select media rules for a viewport.
function applies(query: string, view: View): boolean {
  return query.split(",").some((alternative) => alternative.trim().split(/\s+and\s+/).every((condition) => {
    if (condition === "(orientation: portrait)") return view.height >= view.width;
    if (condition === "(orientation: landscape)") return view.width > view.height;
    const limit = /^\((min|max)-(width|height):\s*(\d+)px\)$/.exec(condition);
    if (!limit) return false;
    const size = view[limit[2] as keyof View];
    return limit[1] === "max" ? size <= Number(limit[3]) : size >= Number(limit[3]);
  }));
}

function* activeRules(rules: CSSRuleList, view: View): Generator<CSSStyleRule> {
  for (const rule of rules) {
    if (rule instanceof CSSStyleRule) yield rule;
    if (rule instanceof CSSMediaRule && applies(rule.conditionText, view)) yield* activeRules(rule.cssRules, view);
  }
}

function topAt(selector: string, view: View): string {
  let top = "";
  for (const rule of activeRules(sheet.cssRules, view)) {
    if (rule.selectorText.split(",").some((item) => item.trim() === selector)) {
      top = rule.style.getPropertyValue("top") || top;
    }
  }
  return top;
}

function topInRem(top: string, height: number): number {
  const offset = /^calc\(var\(--edge-top\) \+ ([\d.]+)rem\)$/.exec(top);
  if (offset) return edge + Number(offset[1]);
  const percent = /^([\d.]+)%$/.exec(top);
  if (percent) return height * Number(percent[1]) / 100 / 16;
  const maximum = /^max\(([^,]+),\s*(.+)\)$/.exec(top);
  if (maximum) return Math.max(topInRem(maximum[1]!, height), topInRem(maximum[2]!, height));
  throw new Error(`Unrecognized top value: ${top}`);
}

it("WRECK-T76: on an upright phone the warnings and the callout stand clear below the hit-by line", () => {
  for (const view of [{ width: 390, height: 844 }, { width: 390, height: 664 }, { width: 360, height: 640 }, { width: 600, height: 844 }]) {
    const calloutTop = topInRem(topAt(".callout", view), view.height);
    for (const warning of warnings) {
      const warningTop = topInRem(topAt(warning, view), view.height);
      const at = `${warning} at ${view.width}×${view.height}`;
      expect(warningTop - edge, at).toBeGreaterThanOrEqual(11.1);
      expect(calloutTop - warningTop, `callout clearance from ${at}`).toBeGreaterThanOrEqual(1.9);
    }
  }
});

it("WRECK-T76: a computer and a sideways phone keep the warnings where they were", () => {
  for (const view of [{ width: 960, height: 640 }, { width: 844, height: 390 }, { width: 600, height: 390 }, { width: 601, height: 844 }]) {
    const at = `${view.width}×${view.height}`;
    expect(topInRem(topAt(".missile-warning", view), view.height) - edge, at).toBeCloseTo(7.2);
    expect(topInRem(topAt(".lock-warning", view), view.height) - edge, at).toBeCloseTo(9.6);
    expect(topAt(".callout", view), at).toBe("25%");
  }
});
