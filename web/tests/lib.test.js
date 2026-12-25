import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  errorMessage,
  formatBytes,
  boxHealth,
  cameraHealth,
  formatHealthValue,
  formatResolution,
  formatTemperature,
  frameRates,
  formatTime,
  humanizeKey,
  ustreamerSource,
} from "../src/lib/format.js";
import {
  ApiError,
  getCamera,
  getFrames,
  liveStreamUrl,
  setResolution,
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

  it("formats the outside temperature in whole degrees Celsius", () => {
    expect(formatTemperature(3.4)).toBe("3 °C");
    expect(formatTemperature(-2.6)).toBe("-3 °C");
    // A frosty morning must not read "-0 °C".
    expect(formatTemperature(-0.4)).toBe("0 °C");
    expect(formatTemperature(0)).toBe("0 °C");
    expect(formatTemperature(undefined)).toBe("—");
    expect(formatTemperature("cold")).toBe("—");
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

  const tiny = {
    cpu_temp_c: 42,
    load1: 0.031,
    disk_free_gb: 211.9,
    nic: "eth0",
    nic_mbps: 10000,
    camera_present: true,
    brio_usb_speed: "5000M",
    ustreamer: { running: true, pid: 1144, uptime_s: 12799.1, restarts: 0, switches: 0 },
  };

  it("puts the camera's own signals in the camera card", () => {
    const facts = cameraHealth(tiny);
    expect(facts.map((fact) => fact.key)).toEqual([
      "camera_present",
      "brio_4k_capable",
      "streamer_restarts",
      "streamer_uptime",
    ]);
    // The row states the conclusion, not the negotiated rate: the rate is
    // evidence, and it only earns its place when the answer is no.
    expect(facts.find((fact) => fact.key === "brio_4k_capable").value).toBe("Yes (USB 3, 5 Gb/s)");
    expect(facts.find((fact) => fact.key === "streamer_uptime").value).toBe("3 h 33 m");
    expect(facts.every((fact) => fact.warn === false)).toBe(true);
  });

  it("flags a USB 2.0 link, an absent camera and a restarting streamer", () => {
    const facts = cameraHealth({
      camera_present: false,
      brio_usb_speed: "480M",
      ustreamer: { restarts: 3, uptime_s: 42 },
    });
    const warned = facts.filter((fact) => fact.warn).map((fact) => fact.key);
    expect(warned).toEqual(["camera_present", "brio_4k_capable", "streamer_restarts"]);
    // A USB 2 link is why a 4K capture fails, so the row says so plainly.
    expect(facts.find((fact) => fact.key === "brio_4k_capable").value).toBe("No (USB 2, 480 Mb/s)");
    // Uptime is a fact about the restart, not a second alarm about it.
    expect(facts.find((fact) => fact.key === "streamer_uptime").value).toBe("42 s");
  });

  it("formats the link rate in the units that read, and copes with a broken one", () => {
    // 10 Gb/s is USB 3.1/3.2: still 4K-capable, and "10000M" is not how anyone
    // says it.
    const [ten] = cameraHealth({ brio_usb_speed: "10000M" }).filter((f) => f.key === "brio_4k_capable");
    expect(ten.value).toBe("Yes (USB 3, 10 Gb/s)");
    expect(ten.warn).toBe(false);

    const [unreadable] = cameraHealth({ brio_usb_speed: "unknown" }).filter((f) => f.key === "brio_4k_capable");
    expect(unreadable.value).toBe("Unknown");
    expect(unreadable.warn).toBe(true);
  });

  it("shows deliberate resolution switches without calling them a fault", () => {
    // ustreamer is stopped and started on purpose when the resolution changes.
    // Counting that as a restart left this row permanently amber after ordinary
    // use, which is the same as having no warning at all.
    const facts = cameraHealth({
      camera_present: true,
      brio_usb_speed: "5000M",
      ustreamer: { restarts: 0, switches: 6, uptime_s: 31 },
    });
    const switches = facts.find((fact) => fact.key === "streamer_switches");
    expect(switches.value).toBe("6");
    expect(switches.warn).toBe(false);
    // No recoveries: the only rows that could warn are the device facts.
    expect(facts.some((fact) => fact.key === "streamer_restarts" && fact.warn)).toBe(false);
  });

  it("hides the switch row when nothing has been switched", () => {
    const keys = cameraHealth(tiny).map((fact) => fact.key);
    expect(keys).not.toContain("streamer_switches");
  });

  it("still reads a brio that predates the split", () => {
    // Rolling deploy: the viewer is updated before tiny is, so `switches` can
    // be absent while `restarts` still means the old, conflated thing.
    const facts = cameraHealth({ ustreamer: { restarts: 4, uptime_s: 90 } });
    expect(facts.map((fact) => fact.key)).toEqual(["streamer_restarts", "streamer_uptime"]);
  });

  it("keeps the box numbers separate, with units, and never the container's veth", () => {
    const facts = boxHealth(tiny);
    expect(facts).toEqual([
      { key: "cpu_temp_c", label: "CPU temp", value: "42.0 °C", warn: false },
      { key: "load1", label: "Load (1 min)", value: "0.03", warn: false },
      { key: "disk_free_gb", label: "Disk free", value: "211.9 GB", warn: false },
    ]);
    // `nic`/`nic_mbps` describe the container's eth0, not the USB adapter the
    // camera shares a controller with: a number that answers the wrong
    // question is worse than no number.
    expect(facts.some((fact) => fact.key.startsWith("nic"))).toBe(false);
  });

  it("warns only past the thresholds the note actually sets", () => {
    expect(boxHealth({ cpu_temp_c: 76 }).find((f) => f.key === "cpu_temp_c").warn).toBe(true);
    expect(boxHealth({ cpu_temp_c: 75 }).find((f) => f.key === "cpu_temp_c").warn).toBe(false);
    expect(boxHealth({ disk_free_gb: 4.9 }).find((f) => f.key === "disk_free_gb").warn).toBe(true);
  });

  it("returns no rows rather than junk when the reporter is down", () => {
    for (const empty of [null, undefined, "nope", {}, []]) {
      expect(cameraHealth(empty)).toEqual([]);
      expect(boxHealth(empty)).toEqual([]);
    }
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

  it("returns the JPEG, its frame id, and how many viewers it had to close", async () => {
    const blob = new Blob(["jpeg"]);
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      blob: async () => blob,
      headers: {
        get: (name) =>
          ({ "x-frame-id": "12", "x-closed-viewers": "2" })[String(name).toLowerCase()] ?? null,
      },
    }));
    await expect(takeSnapshot()).resolves.toEqual({ blob, frameId: "12", closedViewers: 2 });
  });

  it("reports no closed viewers when the camera was free", async () => {
    const blob = new Blob(["jpeg"]);
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      blob: async () => blob,
      headers: { get: (name) => (name === "x-frame-id" ? "12" : null) },
    }));
    await expect(takeSnapshot()).resolves.toEqual({ blob, frameId: "12", closedViewers: 0 });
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

  it("posts a resolution switch and returns what the camera came back at", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: true,
      status: 200,
      json: async () => ({ mode: "4k", width: 3840, height: 2160, persisted: true }),
    }));
    await expect(setResolution("4k")).resolves.toEqual({
      mode: "4k",
      width: 3840,
      height: 2160,
      persisted: true,
    });
    expect(globalThis.fetch).toHaveBeenCalledWith("/api/resolution", {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json" },
      body: JSON.stringify({ mode: "4k" }),
    });
  });

  it("reports a failed resolution switch with the server's reason", async () => {
    globalThis.fetch = vi.fn(async () => ({
      ok: false,
      status: 503,
      statusText: "Service Unavailable",
      json: async () => ({ detail: "ustreamer did not come back at 3840x2160" }),
    }));
    await expect(setResolution("4k")).rejects.toThrow("ustreamer did not come back");
  });
});

describe("frameRates", () => {
  it("reads the three rates out of the nested /state shape", () => {
    const camera = {
      ustreamer: {
        ok: true,
        result: {
          source: { desired_fps: 15, captured_fps: 15 },
          stream: { queued_fps: 15, clients: 1, clients_stat: { a: { fps: 14 } } },
        },
      },
    };
    expect(frameRates(camera)).toEqual({ desired: 15, captured: 15, streamed: 14, short: false });
  });

  it("reports nothing streamed when nobody is watching", () => {
    // `queued_fps` keeps ticking with no client; claiming it would show a rate
    // to nobody.
    const camera = {
      ustreamer: { result: { source: { desired_fps: 15, captured_fps: 15 }, stream: { queued_fps: 15, clients: 0 } } },
    };
    expect(frameRates(camera).streamed).toBe(0);
  });

  it("marks a stream that is falling behind what the camera delivers", () => {
    const camera = {
      ustreamer: { result: { source: { captured_fps: 15 }, stream: { clients_stat: { a: { fps: 6 } } } } },
    };
    expect(frameRates(camera)).toMatchObject({ captured: 15, streamed: 6, short: true });
  });

  it("does not cry wolf over one frame of jitter", () => {
    const camera = {
      ustreamer: { result: { source: { captured_fps: 15 }, stream: { clients_stat: { a: { fps: 14 } } } } },
    };
    expect(frameRates(camera).short).toBe(false);
  });

  it("survives a camera that says nothing at all", () => {
    const empty = { desired: 0, captured: 0, streamed: 0, short: false };
    expect(frameRates(null)).toEqual(empty);
    expect(frameRates({})).toEqual(empty);
    expect(frameRates({ ustreamer: { result: { stream: { clients_stat: { a: { fps: "n/a" } } } } } })).toEqual(
      empty,
    );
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
