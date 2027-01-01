import { readFileSync, realpathSync } from "node:fs";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * `runCrawl` hands apify's Configuration to Crawlee's PlaywrightCrawler, and
 * Crawlee checks it with `instanceof`: both must load one `@crawlee/core`.
 * `package-lock.json` hides a disagreement from this repository, because people
 * who install navvi do not get the lockfile. So the ranges are the contract.
 */
const root = fileURLToPath(new URL("../", import.meta.url));
const json = (path: string) => JSON.parse(readFileSync(path, "utf8")) as { dependencies: Record<string, string> };
const CARET = /^\^(\d+)\.\d+\.\d+$/;

describe("apify and crawlee share one @crawlee/core", () => {
  it("crawlee floats over the same major as apify's own @crawlee/core range", () => {
    const ours = json(`${root}package.json`).dependencies.crawlee;
    const theirs = json(`${root}node_modules/apify/package.json`).dependencies["@crawlee/core"];
    // An exact or tilde range stays behind while apify's caret moves on.
    expect(ours).toMatch(CARET);
    expect(theirs).toMatch(CARET);
    expect(CARET.exec(ours!)![1]).toBe(CARET.exec(theirs!)![1]);
  });

  it("the locked tree loads one copy", () => {
    const from = (path: string, name: string) => realpathSync(createRequire(path).resolve(name));
    const apify = from(`${root}package.json`, "apify");
    const basic = from(from(`${root}package.json`, "crawlee"), "@crawlee/basic");
    expect(from(basic, "@crawlee/core")).toBe(from(apify, "@crawlee/core"));
  });
});
