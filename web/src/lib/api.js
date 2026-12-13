/**
 * The browser side of the camera-viewer API.
 *
 * Every call goes through `fetch` against the same origin: the python server
 * both serves this bundle and proxies the camera, so there is no second origin
 * and no CORS preflight to get wrong.
 *
 * The server reports *states* rather than only success: an unreachable tiny is
 * a 200 from /api/camera with `reachable: false`, while a still or a live view
 * genuinely cannot be produced and answers 503. Failures are therefore turned
 * into an `ApiError` carrying the server's own `detail`, so the page can show
 * the reason (tiny said X) instead of a status number.
 */

export class ApiError extends Error {
  /**
   * @param {string} message
   * @param {number} status
   */
  constructor(message, status) {
    super(message);
    this.name = "ApiError";
    this.status = status;
  }
}

/**
 * Turn a non-2xx response into an ApiError, preferring FastAPI's `detail`.
 * @param {Response} res
 * @returns {Promise<ApiError>}
 */
async function toError(res) {
  let detail = res.statusText || `HTTP ${res.status}`;
  try {
    const body = await res.json();
    if (body && typeof body.detail === "string" && body.detail) {
      detail = body.detail;
    }
  } catch {
    // Not JSON (a proxy error page, a truncated body): the status line stands.
  }
  return new ApiError(detail, res.status);
}

/**
 * GET a JSON document, throwing ApiError on a non-2xx.
 * @param {string} url
 * @returns {Promise<any>}
 */
async function getJson(url) {
  const res = await fetch(url, { headers: { accept: "application/json" } });
  if (!res.ok) throw await toError(res);
  return res.json();
}

/**
 * Current camera state. Never a failure when tiny is simply unreachable: the
 * body says `reachable: false` and lists the problems, which is what the
 * status line renders.
 */
export function getCamera() {
  return getJson("/api/camera");
}

/**
 * The newest stored frames, newest first.
 * @param {number} [limit]
 */
export function getFrames(limit = 24) {
  return getJson(`/api/frames?limit=${limit}`);
}

/**
 * Take one still. The server stores it and returns the JPEG itself.
 * @returns {Promise<{blob: Blob, frameId: string | null, closedViewers: number}>}
 */
export async function takeSnapshot() {
  const res = await fetch("/api/snapshot", { method: "POST" });
  if (!res.ok) throw await toError(res);
  return {
    blob: await res.blob(),
    frameId: res.headers.get("x-frame-id"),
    // Streams the server had to close to free the camera - another tab, or the
    // phone that still had the page open. Zero is the common case.
    closedViewers: Number(res.headers.get("x-closed-viewers") ?? 0) || 0,
  };
}

/**
 * Switch the camera between HD (1920x1080) and 4K (3840x2160).
 *
 * This is a mode change, not a capture: it stops and starts ustreamer on tiny,
 * so it takes seconds and any live view is closed by the server first. The
 * answer says what the camera now reports (`mode`, `width`, `height`), whether
 * the choice will survive a reboot (`persisted`), and how many live views had
 * to be closed (`closed_viewers`).
 * @param {"hd"|"4k"} mode
 */
export async function setResolution(mode) {
  const res = await fetch("/api/resolution", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json" },
    body: JSON.stringify({ mode }),
  });
  if (!res.ok) throw await toError(res);
  return res.json();
}

/**
 * The live MJPEG stream url. A cache-busting token is part of the url so a
 * restart opens a new connection instead of reusing a finished one.
 * @param {string} token
 */
export function liveStreamUrl(token) {
  return `/api/live?t=${encodeURIComponent(token)}`;
}

/**
 * Ask the server to end one live stream.
 *
 * Clearing the <img>'s src is not enough on its own: Safari never aborts an
 * open multipart request, and Chrome keeps reading one into a detached
 * element, so the server would hold the camera (and refuse stills) until it
 * was restarted. `keepalive` lets this survive the page going away.
 * @param {string} token
 */
export async function closeLive(token) {
  await fetch(`/api/live/close?t=${encodeURIComponent(token)}`, {
    method: "POST",
    keepalive: true,
  });
}
