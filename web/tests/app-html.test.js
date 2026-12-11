import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

// The document shell SvelteKit serves for every route. These assertions pin the
// iOS home-screen fix that app.html documents in place: an opaque status bar,
// no `viewport-fit=cover`, and a paint surface that is declared before any
// stylesheet loads.
//
// Resolve the path by string join, NOT `new URL(..., import.meta.url)`.
// Under vitest's jsdom environment the global `URL` is jsdom's, not Node's,
// so node:url's `fileURLToPath()` rejects it with
// "TypeError: The URL must be of scheme file" and the whole suite fails to
// load. `import.meta.url` is a plain string, so join it directly.
const here = dirname(fileURLToPath(import.meta.url));
const appHtml = readFileSync(join(here, "../src/app.html"), "utf8");

// Parse the attribute instead of scanning the whole file: app.html's own
// explanatory comment names `viewport-fit=cover`, so a substring check would
// fail against the fix itself.
function metaContent(name) {
  const tag = appHtml
    .split("<meta")
    .map((chunk) => chunk.split(">")[0])
    .find((chunk) => chunk.includes('name="' + name + '"'));
  if (!tag) return null;
  const match = tag.match(/content="([^"]*)"/);
  return match ? match[1] : null;
}

describe("src/app.html iOS home-screen fix", () => {
  it("never asks the web view to draw under the status bar", () => {
    const viewport = metaContent("viewport");
    expect(viewport).not.toBeNull();
    expect(viewport).not.toContain("cover");
  });

  it("asks for an opaque status bar", () => {
    expect(metaContent("apple-mobile-web-app-status-bar-style")).toBe("black");
  });

  it("declares the status-bar style before %sveltekit.head%", () => {
    // A <head> ordering guarantee, and only that: the inline <style> block must
    // precede %sveltekit.head% so the selector exists before any stylesheet the
    // app injects. It says nothing about the <div>, which cannot be in <head>.
    expect(appHtml).toContain('class="pwa-status-bar-surface"');
    expect(appHtml).toContain("background-clip: text");
    const style = appHtml.indexOf("<style>");
    const head = appHtml.indexOf("%sveltekit.head%");
    expect(style).toBeGreaterThan(-1);
    expect(head).toBeGreaterThan(-1);
    expect(style).toBeLessThan(head);
  });

  it("puts the status-bar surface first in <body>", () => {
    // The real, assertable ordering for the <div>: it is the first child of
    // <body>, so it paints ahead of the app's markup and %sveltekit.body%.
    const body = appHtml.indexOf("<body");
    const bodyEnd = appHtml.indexOf(">", body);
    const div = appHtml.indexOf('<div class="pwa-status-bar-surface"');
    const slot = appHtml.indexOf("%sveltekit.body%");
    expect(body).toBeGreaterThan(-1);
    expect(div).toBeGreaterThan(bodyEnd);
    expect(appHtml.slice(bodyEnd + 1, div).trim()).toBe("");
    expect(slot).toBeGreaterThan(-1);
    expect(div).toBeLessThan(slot);
  });
});
