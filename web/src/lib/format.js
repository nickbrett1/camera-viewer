/**
 * Presentation helpers for the camera viewer.
 *
 * Kept out of the component so they can be tested as plain functions and so
 * the page's markup stays about layout. Every helper is total: a missing or
 * malformed value renders as an em dash, never as "undefined" in the UI.
 */

/** @param {unknown} bytes */
export function formatBytes(bytes) {
  if (typeof bytes !== "number" || !Number.isFinite(bytes) || bytes < 0) return "—";
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB"];
  let value = bytes / 1024;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(value >= 10 ? 0 : 1)} ${units[unit]}`;
}

/**
 * An ISO timestamp in the reader's locale. The server sends UTC (`…Z`), and
 * the browser is the only place that knows the reader's timezone.
 * @param {unknown} iso
 */
export function formatTime(iso) {
  if (typeof iso !== "string" || !iso) return "—";
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return iso;
  return date.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "medium" });
}

/**
 * The object carrying ustreamer's live state, across the shapes it arrives in.
 *
 * `/api/camera` forwards ustreamer's `/state` verbatim, and that wraps
 * everything in `result` with the useful part under `source`. Rather than let
 * that nesting leak into three places in the markup, it is unwrapped here — and
 * the early flat shape (`{source: "brio", resolution}`) still works, which is
 * what the tests mock.
 * @param {{ustreamer?: any}} [camera]
 */
export function ustreamerSource(camera) {
  const raw = camera?.ustreamer ?? camera;
  const state = raw && typeof raw === "object" && raw.result ? raw.result : raw;
  if (!state || typeof state !== "object") return null;
  const source = state.source;
  if (source && typeof source === "object") return source;
  return state;
}

/**
 * The three frame rates ustreamer knows about, side by side.
 *
 * `desired` is what the streamer was asked for, `captured` is what the device
 * actually delivered, and `streamed` is what a connected client is being fed.
 * They diverge for different reasons and that is the point: a gap between
 * desired and captured is the camera (low light, USB contention), while a gap
 * between captured and streamed is the network or a slow client - which at 4K
 * is the number most likely to be short.
 *
 * `streamed` comes from the per-client stats rather than `stream.queued_fps`,
 * because queued frames keep being queued with nobody watching and a rate
 * nobody receives is not a rate this page should claim.
 * @param {{ustreamer?: any}} [camera]
 */
export function frameRates(camera) {
  const raw = camera?.ustreamer ?? camera;
  const state = raw && typeof raw === "object" && raw.result ? raw.result : raw;
  const source = state?.source && typeof state.source === "object" ? state.source : {};
  const stream = state?.stream && typeof state.stream === "object" ? state.stream : {};
  const stats = stream.clients_stat && typeof stream.clients_stat === "object" ? Object.values(stream.clients_stat) : [];
  const perClient = stats
    .map((entry) => Number(entry?.fps))
    .filter((fps) => Number.isFinite(fps) && fps > 0);
  const captured = Number(source.captured_fps) || 0;
  const streamed = perClient.length ? Math.max(...perClient) : 0;
  return {
    desired: Number(source.desired_fps) || 0,
    captured,
    streamed,
    // One frame short is normal jitter; two or more is a stream falling behind.
    short: captured > 0 && captured - streamed >= 2,
  };
}

/**
 * Which shelf a stored frame belongs on: 4K, HD, or "we never recorded it".
 *
 * The threshold is 4K-ish rather than exactly 3840 because the Brio also
 * advertises 4096×2160, and a frame that big is certainly not HD. An unrecorded
 * size gets its own group instead of being guessed at from byte count - a
 * 900 KB still is usually 4K, and "usually" is how a gallery starts lying.
 * @param {{width?: unknown, height?: unknown}} [frame]
 * @returns {"4k" | "hd" | "other"}
 */
export function frameGroup(frame) {
  const width = Number(frame?.width);
  if (!Number.isFinite(width) || width <= 0) return "other";
  return width >= 3000 ? "4k" : "hd";
}

/**
 * Frames bucketed for display, biggest shelf first, each group newest first.
 * Empty groups are dropped so the page never renders a heading with nothing
 * under it.
 * @param {Array<{width?: unknown, height?: unknown, captured_at?: string}>} [frames]
 */
export function groupFrames(frames) {
  /** @type {Record<"4k"|"hd"|"other", string>} */
  const labels = { "4k": "4K", hd: "HD", other: "Unknown size" };
  /** @type {Record<"4k"|"hd"|"other", any[]>} */
  const buckets = { "4k": [], hd: [], other: [] };
  for (const frame of Array.isArray(frames) ? frames : []) {
    buckets[frameGroup(frame)].push(frame);
  }
  /** @type {("4k"|"hd"|"other")[]} */
  const order = ["4k", "hd", "other"];
  return order
    .filter((key) => buckets[key].length > 0)
    .map((key) => ({
      key,
      label: labels[key],
      count: buckets[key].length,
      frames: buckets[key].sort((a, b) => String(b.captured_at).localeCompare(String(a.captured_at))),
    }));
}

/**
 * `1920×1080` from a frame or from ustreamer's `resolution` object. Accepts
 * either the nested shape or width/height at the top level, because ustreamer
 * has used both across versions.
 * @param {{width?: unknown, height?: unknown, resolution?: {width?: unknown, height?: unknown}}} [source]
 */
export function formatResolution(source) {
  if (!source || typeof source !== "object") return "—";
  const inner = source.resolution && typeof source.resolution === "object" ? source.resolution : source;
  const width = Number(inner.width);
  const height = Number(inner.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return "—";
  return `${width}×${height}`;
}

/**
 * The outside temperature at the camera, in whole degrees Celsius.
 *
 * Whole degrees on purpose: this answers "what is it like there?", and a
 * tenth of a degree of an hourly weather-model grid is false precision on a
 * status strip. `boxHealth`'s `cpu_temp_c` keeps its decimal - that one is a
 * sensor reading, not an answer to a human question.
 * @param {unknown} celsius
 */
export function formatTemperature(celsius) {
  if (typeof celsius !== "number" || !Number.isFinite(celsius)) return "—";
  // `|| 0` folds the -0 that Math.round(-0.4) produces, so a frosty morning
  // never reads "-0 °C".
  return `${Math.round(celsius) || 0} °C`;
}

/**
 * `cpu_temp_c` → `Cpu temp c`: readable, and predictable for any key.
 * @param {unknown} key
 */
export function humanizeKey(key) {
  const spaced = String(key).replace(/[_-]+/g, " ").trim();
  if (!spaced) return "—";
  return spaced.charAt(0).toUpperCase() + spaced.slice(1);
}

/**
 * One health value, formatted for a definition list: booleans become yes/no,
 * numbers keep at most one decimal place, long strings are shortened.
 * @param {unknown} value
 */
export function formatHealthValue(value) {
  if (typeof value === "boolean") return value ? "Yes" : "No";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) return "—";
    return Number.isInteger(value) ? String(value) : value.toFixed(1);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return "—";
    return trimmed.length > 48 ? `${trimmed.slice(0, 45)}…` : trimmed;
  }
  return null;
}

/**
 * The health payload answers two different questions, and mixing them is what
 * makes it read as "something may be wrong" when nothing is:
 *
 * - **the camera** — is there a device, at what USB link, and has the streamer
 *   had to be restarted? Every one of these can explain a bad picture.
 * - **the box** — temperature, load, free disk. None of them stop the picture
 *   at their current values; they are context for a failure, not a failure.
 *
 * `nic`/`nic_mbps` are deliberately dropped. They are read inside the
 * container, so they describe the container's `eth0` veth pair (10000 Mb/s of
 * virtual link), not the USB adapter the camera shares a controller with. A
 * number that answers a different question than it appears to is worse than no
 * number; the honest answer is `brio_usb_speed`, rendered as capability rather
 * than as a rate.
 */

/**
 * One row for a health card.
 * @param {string} key
 * @param {string} label
 * @param {string} value
 * @param {boolean} [warn]
 * @returns {{key: string, label: string, value: string, warn: boolean}}
 */
function fact(key, label, value, warn = false) {
  return { key, label, value, warn };
}

/** @param {number} seconds */
function duration(seconds) {
  const total = Math.max(0, Math.round(seconds));
  const days = Math.floor(total / 86400);
  const hours = Math.floor((total % 86400) / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  if (days > 0) return `${days} d ${hours} h`;
  if (hours > 0) return `${hours} h ${minutes} m`;
  if (minutes > 0) return `${minutes} m`;
  return `${total} s`;
}

/**
 * @param {unknown} health the `tiny` block of /api/camera
 * @returns {{key: string, label: string, value: string, warn: boolean}[]}
 */
export function cameraHealth(health) {
  if (!health || typeof health !== "object") return [];
  /** @type {any} */
  const payload = health;
  const facts = [];

  if (typeof payload.camera_present === "boolean") {
    facts.push(fact("camera_present", "Camera present", payload.camera_present ? "Yes" : "No", !payload.camera_present));
  }
  if (typeof payload.brio_usb_speed === "string" && payload.brio_usb_speed.trim()) {
    // The question this row answers is not "what did the port negotiate?" but
    // "can this camera carry 4K to the box?" - and the raw rate only answers
    // the first one. "5000M" is a measurement; "Yes (USB 3, 5 Gb/s)" is the
    // verdict, with the evidence kept beside it for when it says no.
    //
    // The gate is 3 Gb/s rather than an arithmetic comparison against the
    // stream, because the Brio withdraws its 4K modes entirely on a USB 2.0
    // link: 480 Mb/s could nominally carry ~113 Mb/s of MJPEG, and it still
    // cannot do 4K, because the device itself will not offer it. So this is a
    // statement about the camera's capability, not a bandwidth calculation.
    const mbps = Number.parseInt(payload.brio_usb_speed, 10);
    if (Number.isFinite(mbps) && mbps > 0) {
      const capable = mbps >= 3000;
      const generation = mbps >= 3000 ? "USB 3" : mbps >= 400 ? "USB 2" : "USB 1";
      const rate = mbps >= 1000 ? `${Number((mbps / 1000).toFixed(1))} Gb/s` : `${mbps} Mb/s`;
      facts.push(
        fact("brio_4k_capable", "4K capable", `${capable ? "Yes" : "No"} (${generation}, ${rate})`, !capable),
      );
    } else {
      facts.push(fact("brio_4k_capable", "4K capable", "Unknown", true));
    }
  }

  const streamer = payload.ustreamer;
  if (streamer && typeof streamer === "object") {
    // `restarts` counts recoveries only: ustreamer died and the supervisor
    // brought it back. That is the only one of these that is a fault, so it is
    // the only one that can go amber.
    if (typeof streamer.restarts === "number") {
      facts.push(fact("streamer_restarts", "Streamer restarts", String(streamer.restarts), streamer.restarts > 0));
    }
    // `switches` counts resolution switches, which restart the child on purpose
    // because ustreamer only reads `--resolution` at startup. Counting them as
    // restarts lit this card amber after ordinary use, and a warning that is
    // always on is not a warning. Shown only when there is something to show.
    if (typeof streamer.switches === "number" && streamer.switches > 0) {
      facts.push(fact("streamer_switches", "Resolution switches", String(streamer.switches)));
    }
    if (typeof streamer.uptime_s === "number") {
      facts.push(fact("streamer_uptime", "Streamer up for", duration(streamer.uptime_s)));
    }
  }
  return facts;
}

/**
 * @param {unknown} health the `tiny` block of /api/camera
 * @returns {{key: string, label: string, value: string, warn: boolean}[]}
 */
export function boxHealth(health) {
  if (!health || typeof health !== "object") return [];
  /** @type {any} */
  const payload = health;
  const facts = [];

  if (typeof payload.cpu_temp_c === "number" && Number.isFinite(payload.cpu_temp_c)) {
    // The 75 °C threshold is a placeholder from the design note until a summer
    // day calibrates it; it is informational either way.
    facts.push(fact("cpu_temp_c", "CPU temp", `${payload.cpu_temp_c.toFixed(1)} °C`, payload.cpu_temp_c > 75));
  }
  if (typeof payload.load1 === "number" && Number.isFinite(payload.load1)) {
    facts.push(fact("load1", "Load (1 min)", payload.load1.toFixed(2)));
  }
  if (typeof payload.disk_free_gb === "number" && Number.isFinite(payload.disk_free_gb)) {
    // A stored still is ~200 KB, so even a few GB is thousands of frames.
    facts.push(fact("disk_free_gb", "Disk free", `${payload.disk_free_gb.toFixed(1)} GB`, payload.disk_free_gb < 5));
  }
  return facts;
}

/**
 * The message to show a person for any thrown value.
 * @param {unknown} error
 * @param {string} [fallback]
 */
export function errorMessage(error, fallback = "Something went wrong") {
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
