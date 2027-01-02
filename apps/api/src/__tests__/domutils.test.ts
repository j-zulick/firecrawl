import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { load } from "cheerio";
import { describe, expect, it } from "vitest";

// cheerio runs on domutils 4 through an override and
// patches/domutils@4.1.2.patch. pnpm-workspace.yaml says when to remove them.
describe("domutils", () => {
  const fromCheerio = createRequire(require.resolve("cheerio"));
  const domutils = fromCheerio("domutils");

  it("locks only a version without known advisories", () => {
    const lock = readFileSync(
      path.join(__dirname, "../../pnpm-lock.yaml"),
      "utf8",
    );
    const versions = [
      ...lock.matchAll(/^ {2}domutils@(\d+)\.(\d+)\.(\d+):$/gm),
    ];
    expect(versions).toHaveLength(1);
    const [major, minor, patch] = versions[0].slice(1, 4).map(Number);
    expect(major > 4 || (major === 4 && (minor > 0 || patch >= 3))).toBe(true);
  });

  it.each([
    "isTag",
    "isText",
    "isComment",
    "isCDATA",
    "isDocument",
    "hasChildren",
  ])("has %s, which css-select calls", name => {
    expect(typeof domutils[name]).toBe("function");
  });

  it("selects as before", () => {
    const $ = load(
      `<ul><li class="a">1</li><li>2</li><li data-x="A b">3</li></ul><p>x<!--c--><b>y</b></p>`,
    );
    expect($("li:not(.a)").text()).toBe("23");
    expect($("li:nth-child(2n+1)").length).toBe(2);
    expect($("[data-x~='a' i]").text()).toBe("3");
    expect($("ul + p > b, p:has(b)").length).toBe(2);
    expect($("p").contents().length).toBe(3);
    expect($("li:contains('2')").prev().hasClass("a")).toBe(true);
  });

  it("reads 6,000 nested elements without an overflow", () => {
    const depth = 6000;
    const $ = load("<div>".repeat(depth) + "x", null, false);
    const root = $.root().get();
    expect(domutils.textContent(root)).toBe("x");
    expect(
      domutils.existsOne((e: { name: string }) => e.name === "b", root),
    ).toBe(false);
    expect(domutils.removeSubsets($("div").get())).toHaveLength(1);
  });
});
