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
 * Rows for the health card: only scalar values, because a nested object in a
 * definition list is noise. Capped so an expanded tiny payload cannot push the
 * page into a wall of diagnostics.
 * @param {unknown} health
 * @param {number} [limit]
 * @returns {{key: string, label: string, value: string}[]}
 */
export function healthFacts(health, limit = 6) {
  if (!health || typeof health !== "object") return [];
  const facts = [];
  for (const [key, raw] of Object.entries(health)) {
    const value = formatHealthValue(raw);
    if (value === null) continue;
    facts.push({ key, label: humanizeKey(key), value });
    if (facts.length >= limit) break;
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
