import { describe, expect, it } from "vitest";
import { harnessIcon } from "../src/harness/icons.ts";
import { platformMark, platformMarks } from "../web/src/marks.ts";

/** The harnesses on the website's "Brains" row (site/scripts/harnesses.mjs). */
const harnesses = [
  "claude",
  "codex",
  "cursor",
  "opencode",
  "kimi",
  "grok",
  "qwen",
  "qoder",
  "codebuddy",
  "dsh",
  "pi",
  "antigravity",
  "devin",
  "factory",
];

const ids = (svg: string) => [...svg.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1] ?? "");
const refs = (svg: string) => [...svg.matchAll(/url\(#([^)]+)\)|href="#([^"]+)"/g)].map((m) => m[1] ?? m[2] ?? "");

/** Self-contained markup: nothing fetched, every reference resolves inside, every id under `prefix`. */
function expectSelfContained(svg: string, prefix: string) {
  expect(svg.startsWith('<svg xmlns="http://www.w3.org/2000/svg" viewBox="')).toBe(true);
  expect(svg.replace('xmlns="http://www.w3.org/2000/svg"', "")).not.toMatch(/https?:|<image|<script|<style/);
  const own = ids(svg);
  for (const id of own) expect(id.startsWith(prefix)).toBe(true);
  expect(new Set(own).size).toBe(own.length);
  for (const ref of refs(svg)) expect(own).toContain(ref);
}

describe("harness marks", () => {
  it("cover every harness on the site, for light and dark backgrounds", () => {
    for (const id of harnesses) {
      const icon = harnessIcon(id);
      expect(icon, id).toBeDefined();
      for (const theme of ["light", "dark"] as const) {
        const url = icon?.[theme] ?? "";
        expect(url.startsWith("data:image/svg+xml,")).toBe(true);
        expectSelfContained(decodeURIComponent(url.slice("data:image/svg+xml,".length)), `mingle-hr-${id}-${theme}-`);
      }
    }
  });

  it("leave harnesses Mingle has no mark for to OAR", () => {
    expect(harnessIcon("morph")).toBeUndefined();
  });
});

describe("chat app marks", () => {
  it("are whole app icons with namespaced ids", () => {
    for (const [platform, svg] of Object.entries(platformMarks)) expectSelfContained(svg, `mingle-im-${platform}-`);
  });

  it("give each copy on a page its own ids", () => {
    const a = platformMark("telegram", "a1");
    const b = platformMark("telegram", "b2");
    expect(ids(a).length).toBeGreaterThan(0);
    expectSelfContained(a, "mingle-im-telegram-a1-");
    expectSelfContained(b, "mingle-im-telegram-b2-");
    expect(ids(a).filter((id) => ids(b).includes(id))).toEqual([]);
  });
});
