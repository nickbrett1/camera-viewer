import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor, cleanup, within } from "@testing-library/svelte";
import Page from "../src/routes/+page.svelte";

/*
 * The page talks to the python server over relative `fetch` urls, so the whole
 * contract can be exercised in jsdom by routing on method + path. Responses are
 * minimal stand-ins rather than real `Response` objects: jsdom does not supply
 * one, and the page only reads `ok`, `statusText`, `json`, `blob` and headers.
 */

const cameraOnline = {
  reachable: true,
  problems: [],
  live_viewers: 0,
  // What tiny:8081 /resolution reports: the mode the camera is running at.
  resolution: { mode: "hd", width: 1920, height: 1080, persisted: true },
  // The outside temperature at the camera, from Open-Meteo via the server.
  weather: { temperature_c: 3.4, observed_at: "2026-12-25T08:00", source: "open-meteo", stale: false },
  ustreamer: {
    ok: true,
    result: {
      encoder: { type: "HW", quality: 0 },
      source: { resolution: { width: 1920, height: 1080 }, online: true, desired_fps: 15, captured_fps: 15 },
      stream: { clients: 0 },
    },
  },
  // What tiny:8081 actually answers, plus its supervisor block.
  tiny: {
    cpu_temp_c: 42,
    load1: 0.03,
    disk_free_gb: 211.9,
    nic: "eth0",
    nic_mbps: 10000,
    camera_present: true,
    brio_usb_speed: "5000M",
    ustreamer: { running: true, pid: 1144, uptime_s: 12799.1, restarts: 0, switches: 2 },
  },
};

const cameraOffline = {
  reachable: false,
  problems: ["ustreamer: state failed: connection refused"],
  live_viewers: 0,
  resolution: null,
  ustreamer: {},
  tiny: {},
};

// ustreamer healthy, brio-health missing: the server calls this unreachable,
// but the live stream is exactly what still works.
const cameraDegraded = {
  reachable: false,
  problems: ["health: health failed: All connection attempts failed"],
  live_viewers: 0,
  resolution: null,
  ustreamer: {
    ok: true,
    result: {
      encoder: { type: "HW", quality: 0 },
      source: { resolution: { width: 1920, height: 1080 }, online: true, desired_fps: 15, captured_fps: 15 },
      stream: { clients: 0 },
    },
  },
  tiny: {},
};

const framesBody = {
  frames: [
    {
      id: 7,
      captured_at: "2026-01-02T03:04:05Z",
      url: "/api/frames/2026/01/02/a-view.jpg",
      bytes: 2048,
      width: 1920,
      height: 1080,
      kind: "view",
    },
  ],
};

function json(body, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: "",
    headers: { get: () => null },
    json: async () => body,
    blob: async () => new Blob([]),
  };
}

let routes;

function respond(method, path, handler) {
  routes.set(`${method} ${path}`, handler);
}

/*
 * jsdom reports `visibilityState` as "visible" and will not change it, so the
 * phone case has to be simulated: define it, dispatch `visibilitychange`, and
 * the page cannot tell the difference.
 */
function setVisibility(state) {
  Object.defineProperty(document, "visibilityState", { configurable: true, get: () => state });
}
beforeEach(() => {
  routes = new Map();
  // jsdom never fetches an `img` src, so `naturalWidth` stays 0 and the page's
  // "are frames arriving?" probe never fires - which makes a whole class of
  // behaviour invisible to tests. Fake it for stream urls only, so the probe
  // is exercised exactly as it is in a browser.
  Object.defineProperty(HTMLImageElement.prototype, "naturalWidth", {
    configurable: true,
    get() {
      return String(this.getAttribute("src") ?? "").startsWith("/api/live") ? 1920 : 0;
    },
  });
  // Live view starts itself on load unless `?live=0`. The idle-state tests are
  // about the page *before* anyone watches, so they opt out; the autostart
  // tests set the url back to "/" and assert the stream opens.
  window.history.replaceState({}, "", "/?live=0");
  respond("GET", "/api/camera", () => json(cameraOnline));
  respond("GET", "/api/frames", () => json(framesBody));
  // Stopping the live view releases it on the server by token (see the gate).
  respond("POST", "/api/live/close", () => json({ stopped: true, live_viewers: 0 }));
  globalThis.fetch = vi.fn(async (input, init) => {
    const url = String(typeof input === "string" ? input : input.url);
    const key = `${init?.method ?? "GET"} ${url.split("?")[0]}`;
    const handler = routes.get(key);
    if (!handler) throw new Error(`unexpected fetch: ${key}`);
    return handler(init);
  });
});

afterEach(() => {
  cleanup();
  delete HTMLImageElement.prototype.naturalWidth;
  vi.restoreAllMocks();
  // Whatever a test simulated, the next one starts from a visible document.
  setVisibility("visible");
});

describe("camera viewer page", () => {
  it("replaces the SvelteKit starter with the camera heading", async () => {
    render(Page);
    expect(screen.getByRole("heading", { name: "Camera viewer" })).toBeInTheDocument();
    expect(screen.queryByText("Welcome to SvelteKit")).not.toBeInTheDocument();
    await waitFor(() => expect(globalThis.fetch).toHaveBeenCalled());
  });

  it("shows which build the page is", async () => {
    render(Page);
    await screen.findByText("Online");
    // Baked in at build time; "dev" when the bundle was built without one, as
    // in tests. This is the line that answers "did the deploy reach my tab?".
    expect(screen.getByText(/^build dev$/)).toBeInTheDocument();
  });

  it("reports the camera as online and shows its resolution", async () => {
    render(Page);
    expect(await screen.findByText("Online")).toBeInTheDocument();
    // Twice: the status strip and the camera card both name the size.
    expect(screen.getAllByText("1920×1080").length).toBeGreaterThan(0);
    // The real /state shape nests resolution under result.source; the page
    // must unwrap it rather than render a dash for a value the camera reports.
    expect(screen.getByText("Desired fps")).toBeInTheDocument();
    // The strip's own readout: asked-for 15, delivered 15.
    expect(screen.getByText("capture 15 fps")).toBeInTheDocument();
  });

  it("shows the outside temperature in Celsius in the status strip", async () => {
    render(Page);
    await screen.findByText("Online");
    const reading = screen.getByText("3 °C");
    expect(reading).toBeInTheDocument();
    expect(reading.getAttribute("title")).toContain("Outside temperature");
  });

  it("omits the temperature when the weather service did not answer", async () => {
    respond("GET", "/api/camera", () => json({ ...cameraOnline, weather: null }));
    render(Page);
    await screen.findByText("Online");
    // The box card's CPU temperature is still there - that is a different
    // reading. What must be absent is the outside temperature.
    expect(screen.queryByTitle(/Outside temperature/)).not.toBeInTheDocument();
  });

  it("marks a stale temperature as last known", async () => {
    respond("GET", "/api/camera", () =>
      json({ ...cameraOnline, weather: { ...cameraOnline.weather, stale: true } }),
    );
    render(Page);
    await screen.findByText("Online");
    expect(screen.getByText("3 °C").getAttribute("title")).toContain("last known");
  });

  it("re-reads the camera as soon as the stream starts painting", async () => {
    render(Page);
    await screen.findByText("Online");
    const reads = () => globalThis.fetch.mock.calls.filter(([url]) => String(url) === "/api/camera").length;
    expect(reads()).toBe(1);

    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
    // The read at mount predates the stream: it says 0 viewers and no client
    // rate, which is true of the moment before the click and of nothing after.
    await waitFor(() => expect(reads()).toBeGreaterThan(1), { timeout: 3000 });
  });

  it("shows the rate the stream is actually being sent at", async () => {
    respond("GET", "/api/camera", () =>
      json({
        ...cameraOnline,
        ustreamer: {
          ...cameraOnline.ustreamer,
          result: {
            ...cameraOnline.ustreamer.result,
            stream: { clients: 1, clients_stat: { a: { fps: 14 } } },
          },
        },
      }),
    );
    render(Page);
    await screen.findByText("Online");
    expect(screen.getByText("capture 15 fps")).toBeInTheDocument();
    // Nothing is streaming here, so nothing claims a send rate - and no empty
    // "stream — fps" row either.
    expect(screen.queryByText(/^stream \d+ fps$/)).not.toBeInTheDocument();
  });

  it("hides the send rate until ustreamer's average has settled", async () => {
    respond("GET", "/api/camera", () =>
      json({
        ...cameraOnline,
        live_viewers: 1,
        ustreamer: {
          ...cameraOnline.ustreamer,
          result: {
            ...cameraOnline.ustreamer.result,
            stream: { clients: 1, clients_stat: { a: { fps: 1 } } },
          },
        },
      }),
    );
    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));

    // A stream two seconds old reports "1 fps" while the picture is plainly
    // painting at fifteen. Under a live image that number is a lie, and an
    // amber one, so it is not shown yet.
    expect(await screen.findByAltText("Live camera view")).toBeInTheDocument();
    expect(screen.queryByText("stream 1 fps")).not.toBeInTheDocument();
    // The capture rate is a device measurement and is true immediately.
    expect(screen.getByText("capture 15 fps")).toBeInTheDocument();
  });

  it("starts reporting the send rate once the stream has settled", async () => {
    respond("GET", "/api/camera", () =>
      json({
        ...cameraOnline,
        live_viewers: 1,
        ustreamer: {
          ...cameraOnline.ustreamer,
          result: {
            ...cameraOnline.ustreamer.result,
            stream: { clients: 1, clients_stat: { a: { fps: 14 } } },
          },
        },
      }),
    );
    vi.useFakeTimers();
    try {
      render(Page);
      await vi.advanceTimersByTimeAsync(0);
      await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
      // The probe fires at 200 ms, then the settle timer at nine seconds.
      await vi.advanceTimersByTimeAsync(10_000);
      expect(await screen.findByText("stream 14 fps")).toBeInTheDocument();
    } finally {
      vi.useRealTimers();
    }
  });

  it("warns when the camera delivers fewer frames than ustreamer asked for", async () => {
    respond("GET", "/api/camera", () =>
      json({
        ...cameraOnline,
        ustreamer: {
          ...cameraOnline.ustreamer,
          result: {
            ...cameraOnline.ustreamer.result,
            source: { ...cameraOnline.ustreamer.result.source, desired_fps: 15, captured_fps: 9 },
          },
        },
      }),
    );
    render(Page);
    await screen.findByText("Online");
    expect(screen.getByText("capture 9/15 fps")).toHaveClass("text-amber-300");
  });

  it("shows the newest stored frame instead of an empty viewer", async () => {
    render(Page);
    const image = await screen.findByAltText("Latest capture");
    expect(image).toHaveAttribute("src", "/api/frames/2026/01/02/a-view.jpg");
    const summary = within(screen.getByRole("region", { name: "Stored frames summary" }));
    expect(summary.getByText("1 stored")).toBeInTheDocument();
    expect(summary.getByText("HD")).toBeInTheDocument();
  });

  it("renders the offline state and the server's problems", async () => {
    respond("GET", "/api/camera", () => json(cameraOffline));
    respond("GET", "/api/frames", () => json({ frames: [] }));
    render(Page);
    expect(await screen.findByText("Offline")).toBeInTheDocument();
    expect(screen.getByText("ustreamer: state failed: connection refused")).toBeInTheDocument();
    expect(screen.getByText("No image yet")).toBeInTheDocument();
  });

  it("takes a still, shows it and reloads the gallery", async () => {
    const jpeg = new Blob(["jpeg"], { type: "image/jpeg" });
    respond("POST", "/api/snapshot", () => ({
      ok: true,
      status: 200,
      statusText: "",
      headers: { get: (name) => (name.toLowerCase() === "x-frame-id" ? "42" : null) },
      json: async () => ({}),
      blob: async () => jpeg,
    }));
    const createObjectURL = vi.fn(() => "blob:still-42");
    globalThis.URL.createObjectURL = createObjectURL;
    globalThis.URL.revokeObjectURL = vi.fn();

    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "Take still" }));

    expect(await screen.findByText("Still captured and stored.")).toBeInTheDocument();
    expect(createObjectURL).toHaveBeenCalledWith(jpeg);
    expect(screen.getByAltText("Still")).toHaveAttribute("src", "blob:still-42");
    expect(screen.getByText("Frame #42")).toBeInTheDocument();
    const snapshotCall = globalThis.fetch.mock.calls.find(([, init]) => init?.method === "POST");
    expect(snapshotCall?.[0]).toBe("/api/snapshot");
  });

  it("refreshes the stored frames when the tab comes back into view", async () => {
    // The gallery is the one panel that does not poll, and its Reload button
    // was removed: a still taken in another tab, or by curl, has to arrive on
    // its own. Coming back to the tab is that moment.
    let body = { frames: [] };
    respond("GET", "/api/frames", () => json(body));
    render(Page);
    await screen.findByText("Online");
    expect(screen.getByText(/Nothing stored yet/i)).toBeInTheDocument();
    expect(screen.getByText("0 stored")).toBeInTheDocument();

    body = framesBody;
    await fireEvent(document, new Event("visibilitychange"));

    expect(await screen.findByText("1 stored")).toBeInTheDocument();
    // The panel is counts now: one HD frame, and a way in to the rest.
    const summary = within(screen.getByRole("region", { name: "Stored frames summary" }));
    expect(summary.getByText("HD")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Browse all" })).toBeInTheDocument();
    // No button to press: the panel header is a count, not a control.
    expect(screen.queryByRole("button", { name: /reload/i })).not.toBeInTheDocument();
  });

  it("surfaces a refused still instead of failing silently", async () => {
    respond("POST", "/api/snapshot", () =>
      json({ detail: "a live view is open; stop it before taking a still" }, 409),
    );
    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "Take still" }));
    expect(
      await screen.findByText("a live view is open; stop it before taking a still"),
    ).toBeInTheDocument();
  });

  it("has a resolution switch instead of the one-shot full-res test", async () => {
    render(Page);
    await screen.findByText("Online");
    // The switch replaced it: 4K is what the stream runs at now, so a separate
    // one-shot capture at 4K would be the same picture by a longer route.
    expect(screen.queryByRole("button", { name: /full-res/i })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "HD" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "4K" })).toHaveAttribute("aria-pressed", "false");
  });

  it("follows the camera when it is already running at 4K", async () => {
    respond("GET", "/api/camera", () =>
      json({ ...cameraOnline, resolution: { mode: "4k", width: 3840, height: 2160, persisted: true } }),
    );
    render(Page);
    await screen.findByText("Online");
    expect(screen.getByRole("button", { name: "4K" })).toHaveAttribute("aria-pressed", "true");
    expect(screen.getByRole("button", { name: "HD" })).toHaveAttribute("aria-pressed", "false");
  });

  it("switches to 4K, says what it closed, and puts the stream back", async () => {
    let mode = "hd";
    respond("GET", "/api/camera", () =>
      json({
        ...cameraOnline,
        resolution: {
          mode,
          width: mode === "4k" ? 3840 : 1920,
          height: mode === "4k" ? 2160 : 1080,
          persisted: true,
        },
      }),
    );
    respond("POST", "/api/resolution", () =>
      json({
        mode: "4k",
        width: 3840,
        height: 2160,
        persisted: true,
        changed: true,
        restarted: true,
        closed_viewers: 1,
      }),
    );

    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
    expect(screen.getByAltText("Live camera view")).toBeInTheDocument();

    mode = "4k";
    await fireEvent.click(screen.getByRole("button", { name: "4K" }));

    // The switch restarts ustreamer, so the gate is shared just as it is for a
    // capture: whoever else was watching has to be told about it.
    expect(
      await screen.findByText(/Camera switched to 4K \(3840×2160\)\..*Closed 1 other live view/),
    ).toBeInTheDocument();

    // ...and the picture comes back, at the new size.
    const resumed = await screen.findByAltText("Live camera view", {}, { timeout: 4000 });
    expect(resumed.getAttribute("src")).toMatch(/^\/api\/live\?t=/);
    expect(screen.getByRole("button", { name: "4K" })).toHaveAttribute("aria-pressed", "true");
  });

  it("does not switch to the mode the camera is already in", async () => {
    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "HD" }));
    // No POST: restarting ustreamer to arrive where it already is would drop
    // the stream for nothing, and the fetch stub would fail the test loudly.
    expect(
      globalThis.fetch.mock.calls.some(([url]) => String(url).includes("/api/resolution")),
    ).toBe(false);
  });

  it("says when the camera could not remember the choice", async () => {
    respond("POST", "/api/resolution", () =>
      json({ mode: "4k", width: 3840, height: 2160, persisted: false, closed_viewers: 0 }),
    );
    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "4K" }));
    expect(
      await screen.findByText(/Camera switched to 4K \(3840×2160\)\. The camera could not remember it\./),
    ).toBeInTheDocument();
  });

  it("surfaces a failed switch and still restores the stream", async () => {
    respond("POST", "/api/resolution", () =>
      json({ detail: "ustreamer did not come back at 3840x2160" }, 503),
    );
    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
    await fireEvent.click(screen.getByRole("button", { name: "4K" }));

    expect(await screen.findByText("ustreamer did not come back at 3840x2160")).toBeInTheDocument();
    expect(
      await screen.findByAltText("Live camera view", {}, { timeout: 4000 }),
    ).toBeInTheDocument();
  });

  it("opens the live stream and closes it again", async () => {
    render(Page);
    await screen.findByText("Online");

    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
    const live = screen.getByAltText("Live camera view");
    expect(live.getAttribute("src")).toMatch(/^\/api\/live\?t=/);
    // The still button stays live: with the stream on by default it cannot be
    // dead on arrival, so pressing it stops the stream and waits for the
    // release instead (see "takes a still out of a running live view").
    expect(screen.getByRole("button", { name: "Take still" })).toBeEnabled();

    await fireEvent.click(screen.getByRole("button", { name: "Stop live view" }));
    expect(screen.queryByAltText("Live camera view")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start live view" })).toBeInTheDocument();
  });

  it("aborts the stream request when the live view is stopped", async () => {
    render(Page);
    await screen.findByText("Online");

    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
    const live = screen.getByAltText("Live camera view");

    await fireEvent.click(screen.getByRole("button", { name: "Stop live view" }));

    // Removing the <img> does not close a multipart request in Chrome; the
    // source is cleared so the server sees the disconnect and frees the
    // camera for "Take still".
    expect(live.getAttribute("src")).toBe("");
    // ...and that clear is our own doing, not a stream failure to report.
    expect(screen.queryByText(/live stream ended/i)).not.toBeInTheDocument();
    expect(screen.queryByText(/a live view is open/i)).not.toBeInTheDocument();

    // The browser is not trusted to close the request, so Stop also tells the
    // server which stream to end - that is what releases the camera.
    const closeCall = globalThis.fetch.mock.calls.find(
      ([input]) => String(input).startsWith("/api/live/close"),
    );
    expect(closeCall).toBeDefined();
    expect(String(closeCall[0])).toMatch(/^\/api\/live\/close\?t=/);
  });

  it("opens the live stream on load without being asked", async () => {
    // The default: opening the page is the moment you want to see the road.
    window.history.replaceState({}, "", "/");
    render(Page);
    const live = await screen.findByAltText("Live camera view");
    expect(live.getAttribute("src")).toMatch(/^\/api\/live\?t=/);
    expect(screen.getByRole("button", { name: "Stop live view" })).toBeInTheDocument();
  });

  it("stays idle when the page is asked to", async () => {
    // beforeEach left ?live=0 in the url: no stream, no viewer counted.
    render(Page);
    await screen.findByText("Online");
    expect(screen.queryByAltText("Live camera view")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start live view" })).toBeInTheDocument();
  });

  it("does not autostart a stream it knows cannot work", async () => {
    // Autostart must wait for the first camera read, and give up quietly when
    // ustreamer is the thing that is missing: an error banner on load is not
    // the welcome this page should give.
    window.history.replaceState({}, "", "/");
    respond("GET", "/api/camera", () => json(cameraOffline));
    render(Page);
    await screen.findByText("Offline");
    expect(screen.queryByAltText("Live camera view")).not.toBeInTheDocument();
    expect(screen.queryByText(/no live stream to open/i)).not.toBeInTheDocument();
  });

  it("reopens the stream when the tab comes back from the background", async () => {
    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
    const first = screen.getByAltText("Live camera view");
    const firstSrc = first.getAttribute("src");

    // A phone suspends the request when the app goes away, and an MJPEG stream
    // cannot be resumed: the element keeps a dead connection and paints a
    // broken-image icon on return. So hiding the tab stops it deliberately...
    setVisibility("hidden");
    await fireEvent(document, new Event("visibilitychange"));
    expect(screen.queryByAltText("Live camera view")).not.toBeInTheDocument();
    expect(
      globalThis.fetch.mock.calls.some(([input]) => String(input).startsWith("/api/live/close")),
    ).toBe(true);

    // ...and coming back opens a fresh one, with a token of its own.
    setVisibility("visible");
    await fireEvent(document, new Event("visibilitychange"));
    const second = await screen.findByAltText("Live camera view");
    expect(second.getAttribute("src")).toMatch(/^\/api\/live\?t=/);
    expect(second.getAttribute("src")).not.toBe(firstSrc);
    expect(screen.queryByText(/live stream ended/i)).not.toBeInTheDocument();
  });

  it("leaves a stream the reader had already stopped alone", async () => {
    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
    await fireEvent.click(screen.getByRole("button", { name: "Stop live view" }));
    const closesAfterStop = globalThis.fetch.mock.calls.filter(([input]) =>
      String(input).startsWith("/api/live/close"),
    ).length;

    setVisibility("hidden");
    await fireEvent(document, new Event("visibilitychange"));
    setVisibility("visible");
    await fireEvent(document, new Event("visibilitychange"));

    // Nothing was watching, so nothing came back - and no second close.
    expect(screen.queryByAltText("Live camera view")).not.toBeInTheDocument();
    expect(
      globalThis.fetch.mock.calls.filter(([input]) => String(input).startsWith("/api/live/close")),
    ).toHaveLength(closesAfterStop);
  });

  it("takes a still out of a running live view, then puts the stream back", async () => {
    const jpeg = new Blob(["jpeg"], { type: "image/jpeg" });
    respond("POST", "/api/snapshot", () => ({
      ok: true,
      status: 200,
      statusText: "",
      headers: { get: (name) => (name.toLowerCase() === "x-frame-id" ? "43" : null) },
      json: async () => ({}),
      blob: async () => jpeg,
    }));
    globalThis.URL.createObjectURL = vi.fn(() => "blob:still-43");
    globalThis.URL.revokeObjectURL = vi.fn();

    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
    expect(screen.getByAltText("Live camera view")).toBeInTheDocument();

    await fireEvent.click(screen.getByRole("button", { name: "Take still" }));

    expect(await screen.findByText("Still captured and stored.")).toBeInTheDocument();
    // The stream goes first, so the capture is not refused by the very gate
    // it just lowered.
    const urls = globalThis.fetch.mock.calls.map(([input]) => String(input));
    const closeAt = urls.findIndex((url) => url.startsWith("/api/live/close"));
    const stillAt = urls.indexOf("/api/snapshot");
    expect(closeAt).toBeGreaterThanOrEqual(0);
    expect(stillAt).toBeGreaterThan(closeAt);
    expect(screen.queryByText(/a live view is open/i)).not.toBeInTheDocument();

    // ...and the picture comes back, because a still is a glance rather than
    // a decision to stop watching.
    const resumed = await screen.findByAltText("Live camera view");
    expect(resumed.getAttribute("src")).toMatch(/^\/api\/live\?t=/);
    expect(screen.getByRole("button", { name: "Stop live view" })).toBeInTheDocument();
  });

  it("does not start a stream after a still that was never watching", async () => {
    const jpeg = new Blob(["jpeg"], { type: "image/jpeg" });
    respond("POST", "/api/snapshot", () => ({
      ok: true,
      status: 200,
      statusText: "",
      headers: { get: () => null },
      json: async () => ({}),
      blob: async () => jpeg,
    }));
    globalThis.URL.createObjectURL = vi.fn(() => "blob:still-44");
    globalThis.URL.revokeObjectURL = vi.fn();

    // ?live=0 from beforeEach: the reader chose the idle page.
    render(Page);
    await screen.findByText("Online");
    await fireEvent.click(screen.getByRole("button", { name: "Take still" }));
    expect(await screen.findByText("Still captured and stored.")).toBeInTheDocument();

    expect(screen.queryByAltText("Live camera view")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Start live view" })).toBeInTheDocument();
  });

  it("separates what the camera is doing from what the box is doing", async () => {
    render(Page);
    await screen.findByText("Online");

    // The camera card answers "can it see, and can it carry 4K?" — device,
    // link capability, supervisor. The rate is evidence, not the answer.
    expect(screen.getByText("Camera present")).toBeInTheDocument();
    expect(screen.getByText("4K capable")).toBeInTheDocument();
    expect(screen.getByText("Yes (USB 3, 5 Gb/s)")).toBeInTheDocument();
    expect(screen.getByText("Streamer restarts")).toBeInTheDocument();
    // A resolution switch restarts the child on purpose, so it gets its own
    // row and no amber - the row above is for recoveries only.
    expect(screen.getByText("Resolution switches")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("Streamer up for")).toBeInTheDocument();

    // The box numbers are collapsed to one word: a raw 41 °C with no baseline
    // is a question, not an answer, and the values only help when diagnosing.
    const box = screen.getByText("The box on the sill").closest("details");
    expect(box).not.toBeNull();
    expect(box.open).toBe(false);
    expect(screen.getByText("normal")).toBeInTheDocument();
    expect(screen.getByText("42.0 °C")).toBeInTheDocument();
    expect(screen.getByText("0.03")).toBeInTheDocument();
    expect(screen.getByText("211.9 GB")).toBeInTheDocument();
    expect(screen.getByText(/Diagnostics, not alarms/)).toBeInTheDocument();

    // `nic` is the container's veth, not the USB adapter the camera shares a
    // controller with, so it must not be shown at all.
    expect(screen.queryByText("eth0")).not.toBeInTheDocument();
    expect(screen.queryByText("10000")).not.toBeInTheDocument();
  });

  it("opens the box panel by itself when a number crosses its threshold", async () => {
    respond("GET", "/api/camera", () =>
      json({ ...cameraOnline, tiny: { ...cameraOnline.tiny, cpu_temp_c: 81.5 } }),
    );
    render(Page);
    await screen.findByText("Online");

    const box = screen.getByText("The box on the sill").closest("details");
    expect(box.open).toBe(true);
    expect(screen.getByText("needs a look")).toBeInTheDocument();
    expect(screen.getByText("81.5 °C")).toBeInTheDocument();
  });

  it("calls a half-working camera degraded, not offline", async () => {
    respond("GET", "/api/camera", () => json(cameraDegraded));
    render(Page);
    expect(await screen.findByText("Degraded")).toBeInTheDocument();
    expect(screen.getByText("Partial")).toBeInTheDocument();
    expect(screen.getByText("health: health failed: All connection attempts failed")).toBeInTheDocument();
  });

  it("still opens the live view when only brio-health is down", async () => {
    respond("GET", "/api/camera", () => json(cameraDegraded));
    render(Page);
    await screen.findByText("Degraded");

    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));
    expect(screen.getByAltText("Live camera view")).toBeInTheDocument();
  });

  it("does not open a stream it knows cannot work", async () => {
    respond("GET", "/api/camera", () => json(cameraOffline));
    render(Page);
    await screen.findByText("Offline");

    await fireEvent.click(screen.getByRole("button", { name: "Start live view" }));

    expect(
      screen.getByText("ustreamer is not reachable on tiny, so there is no live stream to open."),
    ).toBeInTheDocument();
    expect(screen.queryByAltText("Live camera view")).not.toBeInTheDocument();
  });

  /*
   * jsdom implements no Fullscreen API at all, so the page is deliberately
   * tested twice: with a stand-in that behaves like a browser, and without one
   * to prove the button is not offered where it cannot work.
   */
  function installFullscreen() {
    let current = null;
    const requested = [];
    Element.prototype.requestFullscreen = vi.fn(function () {
      current = this;
      requested.push(this);
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    document.exitFullscreen = vi.fn(() => {
      current = null;
      document.dispatchEvent(new Event("fullscreenchange"));
      return Promise.resolve();
    });
    Object.defineProperty(document, "fullscreenElement", {
      configurable: true,
      get: () => current,
    });
    return {
      requested,
      restore() {
        delete Element.prototype.requestFullscreen;
        delete document.exitFullscreen;
        delete document.fullscreenElement;
      },
    };
  }

  it("expands the stage to full screen and gives it back", async () => {
    const fullscreen = installFullscreen();
    try {
      render(Page);
      await screen.findByText("Online");

      const enter = await screen.findByRole("button", { name: "Full screen" });
      expect(enter).toHaveAttribute("aria-pressed", "false");
      // It lives on the picture, not in the toolbar below it.
      expect(enter.closest(".viewer-stage")).not.toBeNull();

      await fireEvent.click(enter);

      // The element asked for full screen is the stage section, not the page:
      // the controls row has to travel with the picture.
      expect(fullscreen.requested).toHaveLength(1);
      expect(fullscreen.requested[0].classList.contains("viewer-shell")).toBe(true);
      expect(fullscreen.requested[0].querySelector(".viewer-stage")).not.toBeNull();

      const exit = await screen.findByRole("button", { name: "Exit full screen" });
      expect(exit).toHaveAttribute("aria-pressed", "true");

      await fireEvent.click(exit);
      expect(document.exitFullscreen).toHaveBeenCalled();
      expect(await screen.findByRole("button", { name: "Full screen" })).toHaveAttribute(
        "aria-pressed",
        "false",
      );
    } finally {
      fullscreen.restore();
    }
  });

  it("fills the screen on a double-click on the picture", async () => {
    const fullscreen = installFullscreen();
    try {
      render(Page);
      await screen.findByText("Online");

      const stage = document.querySelector(".viewer-stage");
      await fireEvent.doubleClick(stage);

      expect(fullscreen.requested).toHaveLength(1);
      expect(await screen.findByRole("button", { name: "Exit full screen" })).toBeInTheDocument();
    } finally {
      fullscreen.restore();
    }
  });

  it("falls back to a viewport overlay where the browser has no Fullscreen API", async () => {
    render(Page);
    await screen.findByText("Online");

    // Safari on iPhone, and any page in an iframe without `allow="fullscreen"`,
    // gets here: there is no promise to await, only CSS.
    const enter = await screen.findByRole("button", { name: "Full screen" });
    await fireEvent.click(enter);

    const exit = await screen.findByRole("button", { name: "Exit full screen" });
    expect(exit).toHaveAttribute("aria-pressed", "true");

    const shell = exit.closest("section");
    expect(shell.classList.contains("fixed")).toBe(true);
    expect(shell.querySelector(".viewer-stage").classList.contains("aspect-video")).toBe(false);
    expect(document.documentElement.style.overflow).toBe("hidden");

    // Escape is the one key a reader tries; it must give the page back.
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(await screen.findByRole("button", { name: "Full screen" })).toHaveAttribute(
      "aria-pressed",
      "false",
    );
    expect(shell.classList.contains("fixed")).toBe(false);
    expect(document.documentElement.style.overflow).toBe("");
  });

  it("falls back to the overlay when the browser refuses permission", async () => {
    const refused = vi.fn(() => Promise.reject(new TypeError("permission denied")));
    Element.prototype.requestFullscreen = refused;
    try {
      render(Page);
      await screen.findByText("Online");
      await fireEvent.click(await screen.findByRole("button", { name: "Full screen" }));

      expect(refused).toHaveBeenCalled();
      const exit = await screen.findByRole("button", { name: "Exit full screen" });
      expect(exit.closest("section").classList.contains("fixed")).toBe(true);
    } finally {
      delete Element.prototype.requestFullscreen;
      document.documentElement.style.overflow = "";
    }
  });

  it("keeps the archive off the page, behind a count", async () => {
    render(Page);
    await screen.findByText("Online");

    // The stage above is already showing the newest capture, so a list of
    // every one of them was length for its own sake.
    expect(screen.queryByAltText(/Stored frame from/)).not.toBeInTheDocument();
    const summary = within(screen.getByRole("region", { name: "Stored frames summary" }));
    expect(summary.getByText("HD")).toBeInTheDocument();
    expect(summary.getByText("1")).toBeInTheDocument();
  });

  it("drills in and groups the archive by resolution, biggest first", async () => {
    respond("GET", "/api/frames", () =>
      json({
        frames: [
          { id: 8, captured_at: "2026-01-02T04:00:00Z", url: "/api/frames/b.jpg", bytes: 900_000, width: 1920, height: 1080, kind: "view" },
          { id: 9, captured_at: "2026-01-02T05:00:00Z", url: "/api/frames/c.jpg", bytes: 940_000, width: 3840, height: 2160, kind: "view" },
        ],
      }),
    );
    render(Page);
    await screen.findByText("Online");

    await fireEvent.click(screen.getByRole("button", { name: "Browse all" }));

    const panel = await screen.findByRole("dialog", { name: "Stored frames" });
    const headings = [...panel.querySelectorAll("h3")].map((h) => h.textContent.replace(/\s+/g, " ").trim());
    // 4K first: the biggest shelf is the one worth looking at.
    expect(headings).toEqual(["4K 1", "HD 1"]);
  });

  it("opens a stored frame in a dialog and closes on Escape", async () => {
    render(Page);
    await screen.findByText("Online");

    await fireEvent.click(screen.getByRole("button", { name: "Browse all" }));
    await fireEvent.click(await screen.findByRole("button", { name: /Stored frame from/ }));
    expect(await screen.findByRole("dialog", { name: "Stored frame" })).toBeInTheDocument();
    expect(screen.getByText("2.0 KB")).toBeInTheDocument();

    // Escape closes the picture first, then the archive under it.
    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog", { name: "Stored frame" })).not.toBeInTheDocument();
    expect(screen.getByRole("dialog", { name: "Stored frames" })).toBeInTheDocument();

    await fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
