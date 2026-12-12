import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  errorMessage,
  formatBytes,
  formatHealthValue,
  formatResolution,
  formatTime,
  healthFacts,
  humanizeKey,
  ustreamerSource,
} from "../src/lib/format.js";
import {
  ApiError,
  getCamera,
  getFrames,
  liveStreamUrl,
  runViewTest,
  takeSnapshot,
} from "../src/lib/api.js";

/**
 * The helpers exist so the page never prints "undefined"; these tests pin the
 * fallbacks, which is the part that only shows up when the camera misbehaves.
 */
describe("format helpers", () => {
  it("formats byte counts at every scale", () => {
    expect(formatBytes(0)).toBe("0 B");
    expect(formatBytes(512)).toBe("512 B");
    expect(formatBytes(2048)).toBe("2.0 KB");
    expect(formatBytes(15 * 1024)).toBe("15 KB");
    expect(formatBytes(5 * 1024 * 1024)).toBe("5.0 MB");
  });

  it("renders a missing or nonsense byte count as an em dash", () => {
    expect(formatBytes(undefined)).toBe("—");
    expect(formatBytes(-1)).toBe("—");
    expect(formatBytes(Number.NaN)).toBe("—");
  });

  it("formats a timestamp, and degrades to the raw value", () => {
    expect(formatTime("2026-01-02T03:04:05Z")).toMatch(/2026/);
    expect(formatTime("not a date")).toBe("not a date");
    expect(formatTime(undefined)).toBe("—");
  });

  it("accepts both ustreamer resolution shapes", () => {
    expect(formatResolution({ resolution: { width: 1920, height: 1080 } })).toBe("1920×1080");
    expect(formatResolution({ width: 640, height: 480 })).toBe("640×480");
    expect(formatResolution({})).toBe("—");
    expect(formatResolution({ width: "wide", height: 480 })).toBe("—");
    expect(formatResolution(null)).toBe("—");
  });

  it("humanizes health keys", () => {
    expect(humanizeKey("cpu_temp_c")).toBe("Cpu temp c");
    expect(humanizeKey("disk-free")).toBe("Disk free");
    expect(humanizeKey("")).toBe("—");
  });

  it("formats health values without leaking objects", () => {
    expect(formatHealthValue(true)).toBe("Yes");
    expect(formatHealthValue(false)).toBe("No");
    expect(formatHealthValue(47.55)).toBe("47.5");
    expect(formatHealthValue(42)).toBe("42");
    expect(formatHealthValue("   ")).toBe("—");
    expect(formatHealthValue("x".repeat(80))).toHaveLength(46);
    expect(formatHealthValue({ nested: true })).toBeNull();
    expect(formatHealthValue(Number.POSITIVE_INFINITY)).toBe("—");
  });

  it("keeps only scalar health facts, capped", () => {
    const facts = healthFacts({
      cpu_temp_c: 47.5,
      camera: true,
      detail: { nested: 1 },
      ...Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`k${i}`, i])),
    });
    expect(facts[0]).toEqual({ key: "cpu_temp_c", label: "Cpu temp c", value: "47.5" });
    expect(facts).toHaveLength(6);
    expect(facts.every((fact) => !fact.key.startsWith("detail"))).toBe(true);
    expect(healthFacts(null)).toEqual([]);
    expect(healthFacts("nope")).toEqual([]);
  });

  it("prefers a real error message", () => {
    expect(errorMessage(new Error("boom"))).toBe("boom");
    expect(errorMessage("str")).toBe("Something went wrong");
  });
});

describe("api client", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it("returns the camera document as-is", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ reachable: true }),
    }));
    await expect(getCamera()).resolves.toEqual({ reachable: true });
    expect(globalThis.fetch).toHaveBeenCalledWith("/api/camera", {
      headers: { accept: "application/json" },
    });
  });

  it("turns a non-2xx into an ApiError carrying the server's detail", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      json: async () => ({ detail: "snapshot failed: timed out" }),
    }));
    const failure = await getCamera().catch((error) => error);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure.status).toBe(503);
    expect(failure.message).toBe("snapshot failed: timed out");
  });

  it("falls back to the status line when the error body is not JSON", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 502,
      statusText: "Bad Gateway",
      json: async () => {
        throw new SyntaxError("Unexpected token <");
      },
    }));
    await expect(getCamera()).rejects.toThrow("Bad Gateway");
  });

  it("requests the gallery with a limit", async () => {
    globalThis.fetch = vi.fn(async () => ({ ok: true, status: 200, json: async () => ({ frames: [] }) }));
    await getFrames(5);
    expect(globalThis.fetch.mock.calls[0][0]).toBe("/api/frames?limit=5");
  });

  it("returns the JPEG and its frame id from a still", async () => {
    const blob = new Blob(["jpeg"]);
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      blob: async () => blob,
      headers: { get: (name) => (name === "x-frame-id" ? "12" : null) },
    }));
    await expect(takeSnapshot()).resolves.toEqual({ blob, frameId: "12" });
  });

  it("throws when the still route refuses", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 409,
      statusText: "Conflict",
      json: async () => ({ detail: "a live view is open" }),
    }));
    await expect(takeSnapshot()).rejects.toThrow("a live view is open");
  });

  it("builds a cache-busting stream url", () => {
    expect(liveStreamUrl("abc")).toBe("/api/live?t=abc");
  });

  it("posts the view test and returns the capture", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ frame: { id: 1 } }),
    }));
    await expect(runViewTest()).resolves.toEqual({ frame: { id: 1 } });
    expect(globalThis.fetch).toHaveBeenCalledWith("/api/viewtest", {
      method: "POST",
      headers: { accept: "application/json" },
    });
  });

  it("reports a refused view test", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 409,
      statusText: "Conflict",
      json: async () => ({ detail: "a live view is open" }),
    }));
    await expect(runViewTest()).rejects.toThrow("a live view is open");
  });
});

describe("ustreamerSource", () => {
  it("unwraps the real /state shape, where everything sits under result.source", () => {
    const camera = {
      ustreamer: {
        ok: true,
        result: { source: { resolution: { width: 1920, height: 1080 }, online: true }, stream: { clients: 0 } },
      },
    };
    expect(ustreamerSource(camera)).toEqual({ resolution: { width: 1920, height: 1080 }, online: true });
  });

  it("accepts the flat early shape, where source is a string", () => {
    expect(ustreamerSource({ ustreamer: { source: "brio", resolution: { width: 1280, height: 720 } } })).toEqual({
      source: "brio",
      resolution: { width: 1280, height: 720 },
    });
  });

  it("returns null when the camera answered nothing", () => {
    expect(ustreamerSource({ ustreamer: {} })).toEqual({});
    expect(ustreamerSource(null)).toBeNull();
  });
});
