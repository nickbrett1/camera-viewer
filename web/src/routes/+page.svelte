<script>
  import { onMount } from "svelte";
  import {
    closeLive,
    getCamera,
    getFrames,
    liveStreamUrl,
    setResolution,
    takeSnapshot,
  } from "$lib/api.js";
  import {
    errorMessage,
    formatBytes,
    formatResolution,
    formatTemperature,
    frameRates,
    groupFrames,
    boxHealth,
    cameraHealth,
    formatTime,
    humanizeKey,
    ustreamerSource,
  } from "$lib/format.js";

  // What this bundle is. Baked in at build time (see Dockerfile), because the
  // first question after "it still does that" is whether the page in the tab
  // is the build that was deployed - and a cached bundle answers that question
  // convincingly and wrongly.
  const BUILD_REVISION = import.meta.env.VITE_BUILD_REVISION ?? "dev";
  const BUILD_TIME = import.meta.env.VITE_BUILD_TIME ?? "";

  // Nothing on this page is refreshed by hand any more: the status line polls,
  // because the case that matters is the camera dropping out while the page is
  // open, and nobody is watching for that.
  const POLL_MS = 10_000;
  // While the stream is open the status line is a set of live numbers - capture
  // rate, send rate, viewers - and a ten-second-old frame rate is not a
  // measurement, it is a memory. Idle, nothing changes fast enough to be worth
  // three requests every few seconds.
  const LIVE_POLL_MS = 3_000;
  // ustreamer's per-client frame rate is an average that starts at the first
  // frame and climbs: a stream two seconds old reports "1 fps" while the
  // picture is plainly painting at fifteen. Believing that number would mean
  // showing an alarming amber lie every time the page is opened, so the figure
  // stays hidden until the average has had time to mean something.
  const STREAM_RATE_SETTLE_MS = 9_000;
  // An MJPEG <img> fires no `load`; the only honest signal that frames are
  // arriving is naturalWidth becoming non-zero. If that has not happened after
  // this long, the stream is not coming and the page says so instead of
  // spinning forever.
  const STREAM_GRACE_MS = 12_000;
  // Enough to be the whole archive for a good while; the browse panel groups
  // whatever arrives, so this is a ceiling rather than a page size.
  const FRAME_LIMIT = 200;
  // Live view is the default: opening the page is the moment you want to see
  // the road, and an MJPEG stream costs one connection and no decode.
  // `?live=0` is the opt-out - reach for it to open the page idle, and the
  // tests use it because every idle-state assertion would otherwise race a
  // stream that is starting itself.
  //
  // Read at mount rather than at import: this page is prerendered at build
  // time, where `window` does not exist yet.
  let autostartLive = true;

  /** @type {any} */
  let camera = $state(null);
  let cameraError = $state("");
  let checking = $state(true);

  /** @type {any[]} */
  let frames = $state([]);
  let framesError = $state("");

  // The literal cast keeps the union wide: `$state("idle")` alone infers the
  // literal type "idle", which makes every later comparison a type error.
  let liveState = $state(/** @type {"idle"|"connecting"|"live"|"error"} */ ("idle"));
  let liveError = $state("");
  let streamToken = $state("");
  // Set while we are tearing a stream down on purpose, so the `error` event
  // from clearing its src is not reported as a stream failure. Plain `let`:
  // nothing renders from it.
  let ignoringStreamError = false;
  // Set while the tab is hidden with a stream deliberately stopped, so coming
  // back reopens it. Plain `let`: nothing renders from it.
  let resumeLiveOnVisible = false;
  // The autostart runs once, and only once the first camera read says
  // ustreamer is up. Plain `let`: it is a latch, not state.
  let autoLiveAttempted = false;
  // Tokens identify one stream to the server, so they must never repeat: a
  // restart in the same millisecond would otherwise inherit the old token, and
  // closing the old stream would end the new one. A counter makes that
  // impossible rather than unlikely.
  let tokenSeq = 0;
  // One automatic retry per failure, not per second: the budget resets when a
  // stream is seen to be live again. Plain `let`: nothing renders from it.
  let streamRetryUsed = false;
  // True once the open stream is old enough for ustreamer's average to mean
  // something. A plain flag flipped by a timer rather than a derived over
  // `Date.now()`: a derived caches on its tracked inputs, and the clock is not
  // one, so it would never recompute on its own.
  let streamSettled = $state(false);
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let settleTimer;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let retryTimer;

  /** @type {{kind: string, url: string, label: string, detail: string}} */
  let viewer = $state({ kind: "none", url: "", label: "", detail: "" });
  /** @type {any} */
  let selected = $state(null);
  // The archive is behind a door now: the page's own picture is the newest
  // capture, and a wall of thumbnails under it answered a question nobody was
  // asking while they watched the road.
  let browseOpen = $state(false);

  let busy = $state(/** @type {""|"snapshot"|"resolution"} */ (""));
  let notice = $state("");
  let noticeKind = $state(/** @type {"info"|"error"} */ ("info"));

  /** @type {HTMLImageElement|null} */
  let liveImg = $state(null);

  // Full screen is a property of the stage, not the whole page: the controls
  // row rides along inside the same element so "Exit full screen" stays
  // reachable without hunting for the browser's own escape hint.
  let stageEl = $state(/** @type {HTMLElement|null} */ (null));
  let isFullscreen = $state(false);
  // Second, CSS-only full screen for the browsers that will not give us the
  // real one: Safari on iPhone never implements element fullscreen, an older
  // desktop Safari lacks it, and any page embedded in an iframe without
  // `allow="fullscreen"` is refused even though the API exists. The stage is
  // moved to a fixed, viewport-sized overlay instead, so the button always
  // does something rather than reporting a browser policy the reader cannot
  // change.
  let pseudoFullscreen = $state(false);
  const fullscreenActive = $derived(isFullscreen || pseudoFullscreen);
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let pollTimer;
  /** @type {ReturnType<typeof setInterval>|undefined} */
  let probeTimer;
  /** @type {ReturnType<typeof setTimeout>|undefined} */
  let graceTimer;
  /** @type {string[]} */
  const objectUrls = [];

  const liveOpen = $derived(liveState === "connecting" || liveState === "live");
  /** @type {string[]} */
  const problems = $derived(Array.isArray(camera?.problems) ? camera.problems : []);
  const online = $derived(Boolean(camera?.reachable));
  // The server calls the camera unreachable when *either* upstream fails, but
  // the live view only needs ustreamer: a missing brio-health must not lock the
  // reader out of the stream that still works.
  const ustreamerUp = $derived(
    Boolean(camera) && !problems.some((problem) => String(problem).startsWith("ustreamer")),
  );
  // Two questions, two cards: what the camera is doing, and what the box it
  // sits on looks like while it does it.
  const cameraFacts = $derived(cameraHealth(camera?.tiny));
  const boxFacts = $derived(boxHealth(camera?.tiny));
  const boxWarn = $derived(boxFacts.some((item) => item.warn));
  // ustreamer's /state nests the useful part under `result.source`; unwrapping
  // it once here keeps the status strip from reading "—" for a resolution the
  // camera is plainly reporting.
  const ustreamer = $derived(ustreamerSource(camera));
  // Asked for, achieved, and actually sent - three numbers that fail for three
  // different reasons, which is why the strip shows them apart.
  const rates = $derived(frameRates(camera));
  // Grouped for the browse panel, and counted for the summary on the page.
  const frameGroups = $derived(groupFrames(frames));
  // What the camera says it is running at. "custom" is a real answer - a
  // ustreamer started by hand at some other size must not light up HD or 4K -
  // and "" means the side query did not answer at all.
  const resolutionMode = $derived(
    typeof camera?.resolution?.mode === "string" ? camera.resolution.mode : "",
  );
  // The temperature outside the window at the camera, in Celsius, from
  // Open-Meteo. Separate from `cpu_temp_c` in the box card: that is the sill
  // box's own heat and a diagnostic, this is the weather where the camera is.
  const weatherTemp = $derived(formatTemperature(camera?.weather?.temperature_c));
  const weatherTitle = $derived(
    camera?.weather?.stale
      ? "Outside temperature at the camera — last known value, the weather service is not answering"
      : "Outside temperature at the camera (Open-Meteo)",
  );
  /** @type {{mode: "hd"|"4k", label: string}[]} */
  const RESOLUTIONS = [
    { mode: "hd", label: "HD" },
    { mode: "4k", label: "4K" },
  ];

  const statusLabel = $derived(
    checking
      ? "Checking"
      : liveState === "live"
        ? "Live"
        : online
          ? "Online"
          : ustreamerUp
            ? "Degraded"
            : "Offline",
  );
  const statusTone = $derived(
    online
      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
      : ustreamerUp
        ? "border-amber-500/30 bg-amber-500/10 text-amber-200"
        : "border-slate-700 bg-slate-800/60 text-slate-300",
  );
  const dotTone = $derived(online ? "bg-emerald-400" : ustreamerUp ? "bg-amber-400" : "bg-slate-500");

  // The viewer falls back to the newest stored frame, so opening the page shows
  // the last thing the camera saw rather than an empty box.
  const shown = $derived.by(() => {
    if (viewer.kind !== "none") return viewer;
    const latest = frames[0];
    if (!latest) return null;
    return {
      kind: "latest",
      url: latest.url,
      label: "Latest capture",
      // Stills are stored without their dimensions, so the size is the honest
      // second fact rather than a dash.
      detail: `${formatTime(latest.captured_at)} · ${
        formatResolution(latest) === "—" ? formatBytes(latest.bytes) : formatResolution(latest)
      }`,
    };
  });

  function openBrowse() {
    browseOpen = true;
    // The panel is its own scroll surface; the page behind it must not move.
    document.documentElement.style.overflow = "hidden";
  }

  function closeBrowse() {
    browseOpen = false;
    document.documentElement.style.overflow = "";
  }

  /**
   * @param {string} text
   * @param {"info"|"error"} [kind]
   */
  function showNotice(text, kind = "info") {
    notice = text;
    noticeKind = kind;
  }

  /**
   * A capture can take the camera from other viewers, because the gate is
   * shared by every tab and device. Saying so is the difference between a
   * feature and a mystery.
   * @param {number} count
   */
  function closedSuffix(count) {
    if (!count) return "";
    return ` Closed ${count} other live view${count === 1 ? "" : "s"} to free the camera.`;
  }

  async function refreshCamera() {
    try {
      camera = await getCamera();
      cameraError = "";
      // Live view opens itself, once, on the first read that says ustreamer is
      // actually up - not at mount, where `camera` is still null and startLive()
      // would refuse and greet the reader with an error banner.
      if (autostartLive && !autoLiveAttempted && ustreamerUp && !liveOpen) {
        autoLiveAttempted = true;
        startLive();
      }
    } catch (error) {
      camera = null;
      cameraError = errorMessage(error, "Could not reach the server");
    } finally {
      checking = false;
    }
  }

  async function refreshFrames() {
    try {
      frames = (await getFrames(FRAME_LIMIT)).frames ?? [];
      framesError = "";
    } catch (error) {
      framesError = errorMessage(error, "Could not load stored frames");
    }
  }

  function startLive() {
    // An MJPEG <img> cannot report *why* it failed, so refuse up front when the
    // status line already knows tiny is unreachable: the reader gets the reason
    // instead of a stream that silently never paints.
    if (!ustreamerUp) {
      showNotice("ustreamer is not reachable on tiny, so there is no live stream to open.", "error");
      return;
    }
    stopLive();
    ignoringStreamError = false;
    liveError = "";
    streamToken = `${Date.now().toString(36)}-${++tokenSeq}`;
    liveState = "connecting";

    probeTimer = setInterval(() => {
      if (liveImg && liveImg.naturalWidth > 0) {
        liveState = "live";
        // Frames are arriving: a later failure is a new event, not the same
        // one still going wrong.
        streamRetryUsed = false;
        clearTimeout(settleTimer);
        settleTimer = setTimeout(() => {
          streamSettled = true;
        }, STREAM_RATE_SETTLE_MS);
        clearInterval(probeTimer);
        // The last camera read predates this stream, so its viewer count and
        // its client frame rate describe a moment when nobody was watching.
        // Re-read now rather than leaving the new numbers to the next tick.
        refreshCamera();
      }
    }, 200);

    graceTimer = setTimeout(() => {
      if (liveState === "connecting") {
        liveState = "error";
        liveError = "The stream opened but sent no frames. Is ustreamer running on tiny?";
        clearInterval(probeTimer);
      }
    }, STREAM_GRACE_MS);
  }

  function stopLive() {
    clearTimeout(settleTimer);
    streamSettled = false;
    // Two releases, because the browser cannot be trusted with either.
    // Clearing the src is the local abort, and it works in Chrome only while
    // the element is still attached. The POST is the one that matters when it
    // does not: Safari never aborts an open multipart request, and a detached
    // <img> cannot be aborted anywhere. The server ends that stream on its
    // token, which releases the live gate and frees the camera.
    const stream = liveImg;
    const token = streamToken;
    if (stream) {
      stream.src = "";
    }
    liveImg = null;
    // The returned promise settles when the *server* has released the stream,
    // not just this element: /api/live/close waits for the body's finally, so
    // an awaiting caller can take a still without racing the gate.
    const closed = token ? closeLive(token).catch(() => {}) : Promise.resolve();
    // The src clear fires `error` on the element; it is our own doing, not a
    // stream failure, so it must not turn into a banner.
    ignoringStreamError = true;

    clearInterval(probeTimer);
    clearTimeout(graceTimer);
    clearTimeout(retryTimer);
    probeTimer = undefined;
    graceTimer = undefined;
    retryTimer = undefined;
    liveState = "idle";
    liveError = "";
    streamToken = "";
    // A viewport-sized overlay with nothing in it is a blank screen; leaving
    // live view leaves full screen with it.
    if (pseudoFullscreen) setPseudoFullscreen(false);
    return closed;
  }

  function onStreamError() {
    if (!liveOpen || ignoringStreamError) return;
    clearInterval(probeTimer);
    clearTimeout(graceTimer);
    liveState = "error";
    liveError = "The live stream ended. Start it again once the camera is free.";
    // One automatic retry, because the usual cause is another device taking
    // the camera for a second - a still or a 4K frame - and the stream is
    // back a moment later. The budget resets when a stream is *seen* to be
    // live again, so a repeated failure settles instead of looping.
    if (!streamRetryUsed) {
      streamRetryUsed = true;
      retryTimer = setTimeout(() => {
        if (liveState === "error") startLive();
      }, 3000);
    }
  }

  async function toggleFullscreen() {
    if (isFullscreen) {
      await document.exitFullscreen().catch(() => {});
      return;
    }
    if (pseudoFullscreen) {
      setPseudoFullscreen(false);
      return;
    }
    // Ask for the real thing first. If the browser has no API, or has one and
    // refuses (iframe policy, not user-initiated), the fixed overlay is the
    // next best and needs no permission at all - so the click never dies on a
    // message about browser policy.
    if (typeof stageEl?.requestFullscreen === "function") {
      try {
        await stageEl.requestFullscreen();
        return;
      } catch {
        // fall through to the overlay
      }
    }
    setPseudoFullscreen(true);
  }

  /**
   * Double-click is the shortcut every video player has, and on a touch screen
   * it is the only gesture that reveals the control at all.
   * @param {MouseEvent} event
   */
  function onStageDoubleClick(event) {
    if (!(liveOpen || shown)) return;
    // A double-click on the button itself would toggle twice and end where it
    // started.
    if (/** @type {HTMLElement} */ (event.target)?.closest("button")) return;
    toggleFullscreen();
  }

  /** @param {boolean} on */
  function setPseudoFullscreen(on) {
    pseudoFullscreen = on;
    // The overlay is `position: fixed`, so the page behind it must stop
    // scrolling or the document scrolls under a viewport-sized layer.
    document.documentElement.style.overflow = on ? "hidden" : "";
  }

  async function snapshot() {
    if (busy) return;
    busy = "snapshot";
    // A still is a glance, not a mode change: if the reader was watching, they
    // are put back in front of the stream when the frame has landed. The
    // capture needs the camera to itself, so this is the only way to keep both.
    const wasLive = liveOpen;
    try {
      // With live view on by default, this cannot be a button that refuses:
      // ustreamer holds the device while anyone is watching, so the honest
      // move is to stop watching. `stopLive` resolves once the server has
      // released its gate, which is what makes the capture legal.
      if (wasLive) await stopLive();
      const { blob, frameId, closedViewers } = await takeSnapshot();
      const url = URL.createObjectURL(blob);
      objectUrls.push(url);
      viewer = {
        kind: "still",
        url,
        label: "Still",
        detail: frameId ? `Frame #${frameId}` : "Stored on the camera host",
      };
      showNotice(`Still captured and stored.${closedSuffix(closedViewers)}`);
      await refreshFrames();
    } catch (error) {
      showNotice(errorMessage(error, "The still could not be taken"), "error");
    } finally {
      busy = "";
      // Reopened even when the capture failed: the reader lost their picture
      // to an error, and leaving them on a frozen frame compounds it.
      if (wasLive) startLive();
    }
  }

  /**
   * Change the resolution the camera streams at.
   *
   * This replaces the old one-shot full-resolution capture: rather than taking
   * a 4K still and handing the stream back at HD, the stream itself runs at
   * 4K, and a still taken afterwards is a 4K still. The cost is that ustreamer
   * is restarted underneath the stream, so every live view dies - including
   * this one and anyone else's, which the notice reports.
   * @param {"hd"|"4k"} mode
   */
  async function switchResolution(mode) {
    if (busy || mode === resolutionMode) return;
    busy = "resolution";
    const wasLive = liveOpen;
    const label = mode === "4k" ? "4K" : "HD";
    try {
      // Closed deliberately before the switch: ustreamer is about to be
      // restarted and the open stream would die mid-frame anyway, leaving the
      // page showing a broken image rather than a new stream.
      if (wasLive) await stopLive();
      const data = await setResolution(mode);
      // Report the mode the camera came back at, not the one requested: a
      // restart that answered 200 but landed somewhere else must not leave the
      // toggle claiming something untrue.
      await refreshCamera();
      const stuck = data.persisted === false ? " The camera could not remember it." : "";
      showNotice(
        `Camera switched to ${label} (${data.width}×${data.height}).${stuck}${closedSuffix(
          data.closed_viewers ?? 0,
        )}`,
      );
    } catch (error) {
      showNotice(errorMessage(error, "The resolution could not be changed"), "error");
    } finally {
      busy = "";
      // Reopened on the way out either way: a failed switch leaves the reader
      // just as unable to see the road as a successful one did.
      if (wasLive) await resumeLive();
    }
  }

  /**
   * Reopen the stream once the camera is actually serving again.
   *
   * A capture that stopped ustreamer leaves a gap of a second or two; calling
   * startLive() into that gap paints an error banner for a camera that is
   * fine. Three tries at 700 ms is generous for a supervisor restart and
   * finite, which matters more.
   */
  async function resumeLive() {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await refreshCamera();
      if (ustreamerUp) {
        startLive();
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 700));
    }
  }

  onMount(() => {
    // `?live=0` opens the page idle. Read here, not at import: prerendering
    // runs this module where there is no `window`.
    autostartLive = new URLSearchParams(window.location.search).get("live") !== "0";
    // Two independent reads on load: the status line first, so a slow or dead
    // tiny cannot hold the stored gallery hostage behind it.
    refreshCamera();
    refreshFrames();
    // Chained timeouts rather than setInterval, because the gap depends on
    // whether anyone is watching *now*.
    const poll = async () => {
      await refreshCamera();
      pollTimer = setTimeout(poll, liveOpen ? LIVE_POLL_MS : POLL_MS);
    };
    pollTimer = setTimeout(poll, POLL_MS);
    // `fullscreenchange` is the only reliable source of truth: Escape and the
    // browser's own chrome leave full screen without ever calling our button.
    const onFullscreenChange = () => {
      isFullscreen = document.fullscreenElement === stageEl && stageEl !== null;
    };
    document.addEventListener("fullscreenchange", onFullscreenChange);
    // The gallery is the one panel that does not poll: a still taken in this
    // tab appends itself, but one taken in another tab, by curl, or by the
    // view test on tiny would otherwise be invisible until a manual reload.
    // Coming back to the tab is the moment you would have pressed Reload, so
    // that is when it refreshes - and the same handler retries a gallery that
    // failed to load on mount.
    //
    // The same event carries the phone fix. A backgrounded tab has its request
    // suspended, and an MJPEG stream cannot be resumed: the element keeps a
    // dead connection and paints a broken-image icon when you come back. So
    // going hidden stops the stream *deliberately* - which also releases the
    // gate on the server, instead of counting a viewer nobody is watching -
    // and coming back opens a fresh one.
    const onVisible = () => {
      if (document.visibilityState === "hidden") {
        if (liveOpen) {
          resumeLiveOnVisible = true;
          stopLive();
        }
        return;
      }
      if (resumeLiveOnVisible) {
        resumeLiveOnVisible = false;
        startLive();
      }
      refreshFrames();
    };
    document.addEventListener("visibilitychange", onVisible);
    return () => {
      document.removeEventListener("visibilitychange", onVisible);
      document.removeEventListener("fullscreenchange", onFullscreenChange);
      clearTimeout(pollTimer);
      stopLive();
      // Leaving the page must not leave the document scroll-locked.
      document.documentElement.style.overflow = "";
      for (const url of objectUrls) URL.revokeObjectURL(url);
    };
  });
</script>

<svelte:head>
  <title>Camera viewer</title>
  <meta name="theme-color" content="#020617" />
</svelte:head>

<svelte:window
  onkeydown={(event) => {
    if (event.key !== "Escape") return;
    if (selected !== null) selected = null;
    else if (browseOpen) closeBrowse();
    else if (pseudoFullscreen) setPseudoFullscreen(false);
  }}
/>

<div class="min-h-screen bg-slate-950 text-slate-100">
  <div class="mx-auto flex w-full max-w-6xl flex-col gap-6 px-4 py-6 sm:px-6 lg:py-10">
    <header class="flex flex-wrap items-center gap-4">
      <div class="flex items-center gap-3">
        <span class="grid size-11 shrink-0 place-items-center rounded-xl bg-cyan-500/15 text-cyan-300">
          <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" class="size-6" aria-hidden="true">
            <path d="M4 8h2.5l1.5-2h8l1.5 2H20a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" />
            <circle cx="12" cy="13.5" r="3.5" />
          </svg>
        </span>
        <div>
          <h1 class="text-xl font-semibold tracking-tight">Camera viewer</h1>
          <p class="text-xs text-slate-400">Live view and stills from tiny, at HD or 4K.</p>
        </div>
      </div>

      <div class="ml-auto flex items-center gap-2">
        <span
          class="inline-flex items-center gap-2 rounded-full border px-3 py-1 text-xs font-medium {statusTone}"
          aria-live="polite"
        >
          <span
            class="size-1.5 rounded-full {dotTone} {liveState === 'live' ? 'animate-pulse' : ''}"
          ></span>
          {statusLabel}
        </span>
      </div>
    </header>

    {#if notice}
      <div
        role="status"
        class="flex items-start gap-2 rounded-xl border px-4 py-3 text-sm {noticeKind === 'error'
          ? 'border-rose-500/30 bg-rose-500/10 text-rose-200'
          : 'border-cyan-500/30 bg-cyan-500/10 text-cyan-100'}"
      >
        <span class="flex-1">{notice}</span>
        <button
          type="button"
          onclick={() => (notice = "")}
          class="rounded px-1 text-xs opacity-70 hover:opacity-100"
          aria-label="Dismiss message">✕</button
        >
      </div>
    {/if}

    {#if cameraError}
      <p class="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-sm text-rose-200">
        {cameraError}
      </p>
    {/if}

    <div class="grid gap-6 lg:grid-cols-[minmax(0,1fr)_20rem]">
      <div class="flex flex-col gap-4">
        <section
          bind:this={stageEl}
          class="viewer-shell overflow-hidden {pseudoFullscreen
            ? 'fixed inset-0 z-[60] m-0 flex h-screen w-screen flex-col rounded-none border-0 bg-black'
            : 'rounded-2xl border border-slate-800 bg-slate-900/60 shadow-lg shadow-black/20'}"
        >
          <!-- svelte-ignore a11y_no_static_element_interactions -->
          <!-- Double-click is a shortcut for the button inside, which is the
               accessible control; the stage itself is not interactive. -->
          <div
            class="viewer-stage relative w-full bg-black {pseudoFullscreen
              ? 'min-h-0 flex-1'
              : 'aspect-video'}"
            ondblclick={onStageDoubleClick}
          >
            {#if liveOpen}
              <img
                bind:this={liveImg}
                src={liveStreamUrl(streamToken)}
                alt="Live camera view"
                class="h-full w-full object-contain"
                onerror={onStreamError}
              />
              <span
                class="absolute left-3 top-3 inline-flex items-center gap-1.5 rounded-full bg-rose-600/90 px-2.5 py-1 text-[11px] font-semibold uppercase tracking-wide text-white"
              >
                <span class="size-1.5 animate-pulse rounded-full bg-white"></span> Live
              </span>
              {#if liveState === "connecting"}
                <div class="absolute inset-0 grid place-items-center bg-black/60 text-sm text-slate-300">
                  Connecting to the camera…
                </div>
              {/if}
            {:else if shown}
              <img src={shown.url} alt={shown.label} class="h-full w-full object-contain" />
              <div
                class="absolute inset-x-0 bottom-0 flex items-end justify-between gap-3 bg-gradient-to-t from-black/80 to-transparent px-3 pb-3 pt-10 text-xs"
              >
                <span class="font-medium text-slate-100">{shown.label}</span>
                <span class="text-slate-300">{shown.detail}</span>
              </div>
            {:else}
              <div class="grid h-full place-items-center px-6 text-center">
                <div class="flex flex-col items-center gap-2 text-slate-500">
                  <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.4" class="size-10" aria-hidden="true">
                    <path d="M4 8h2.5l1.5-2h8l1.5 2H20a1 1 0 0 1 1 1v9a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V9a1 1 0 0 1 1-1Z" />
                    <circle cx="12" cy="13.5" r="3.5" />
                  </svg>
                  <p class="text-sm font-medium text-slate-400">No image yet</p>
                  <p class="max-w-xs text-xs">Start the live view, or take a still to store the first frame.</p>
                </div>
              </div>
            {/if}

            {#if liveOpen || shown}
              <!-- On the picture, not in the toolbar: the image is what is
                   being enlarged, and this is where every video player puts
                   the control. Revealed on hover/focus by CSS; always visible
                   once active, since it is the way out. -->
              <button
                type="button"
                onclick={toggleFullscreen}
                aria-label={fullscreenActive ? "Exit full screen" : "Full screen"}
                aria-pressed={fullscreenActive}
                data-active={fullscreenActive}
                title={fullscreenActive
                  ? "Leave full screen (Escape also works)"
                  : "Fill the screen with the camera image (or double-click the picture)"}
                class="stage-control absolute bottom-3 right-3 grid size-9 place-items-center rounded-lg border border-slate-500/50 bg-slate-950/70 text-slate-100 shadow-lg shadow-black/40 backdrop-blur transition hover:bg-slate-900 focus-visible:ring-2 focus-visible:ring-cyan-400 focus-visible:outline-none"
              >
                <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" class="size-4" aria-hidden="true">
                  {#if fullscreenActive}
                    <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
                  {:else}
                    <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
                  {/if}
                </svg>
              </button>
            {/if}
          </div>

          {#if liveError}
            <p class="border-t border-rose-500/20 bg-rose-500/10 px-4 py-2 text-xs text-rose-200">{liveError}</p>
          {/if}

          <div class="flex flex-wrap items-center gap-2 border-t border-slate-800 p-3">
            {#if liveOpen}
              <button
                type="button"
                onclick={stopLive}
                class="rounded-lg bg-rose-500 px-3.5 py-2 text-sm font-medium text-white transition hover:bg-rose-400"
              >
                Stop live view
              </button>
            {:else}
              <button
                type="button"
                onclick={startLive}
                class="rounded-lg bg-cyan-500 px-3.5 py-2 text-sm font-semibold text-slate-950 transition hover:bg-cyan-400"
              >
                Start live view
              </button>
            {/if}

            <button
              type="button"
              onclick={snapshot}
              disabled={busy !== ""}
              title="Stops the live view, then stores one still"
              class="rounded-lg border border-slate-700 bg-slate-800/60 px-3.5 py-2 text-sm font-medium text-slate-200 transition hover:bg-slate-800 disabled:cursor-not-allowed disabled:opacity-40"
            >
              {busy === "snapshot" ? "Taking still…" : "Take still"}
            </button>

            <div
              role="group"
              aria-label="Stream resolution"
              class="flex items-center overflow-hidden rounded-lg border border-slate-700 bg-slate-800/60 text-sm font-medium"
            >
              {#each RESOLUTIONS as option (option.mode)}
                <button
                  type="button"
                  onclick={() => switchResolution(option.mode)}
                  disabled={busy !== "" || !ustreamerUp}
                  aria-pressed={resolutionMode === option.mode}
                  title={option.mode === "hd"
                    ? "Stream at 1920×1080. Restarts ustreamer; the choice sticks across restarts."
                    : "Stream at 3840×2160, about 150 Mbps. Restarts ustreamer; the choice sticks across restarts."}
                  class="px-3.5 py-2 transition disabled:cursor-not-allowed disabled:opacity-40 {resolutionMode ===
                  option.mode
                    ? 'bg-cyan-500 text-slate-950'
                    : 'text-slate-200 hover:bg-slate-700'}"
                >
                  {option.label}
                </button>
              {/each}
            </div>

            <span class="ml-auto flex flex-wrap items-center gap-x-2 text-xs text-slate-400">
              {#if busy === "resolution"}
                Switching…
              {:else}
                {#if weatherTemp !== "—"}
                  <span title={weatherTitle}>{weatherTemp}</span>
                {/if}
                <span>{formatResolution(ustreamer)}</span>
                {#if rates.captured}
                  <span
                    title="Frames the camera is delivering, of {rates.desired || 'the requested'} per second"
                    class={rates.desired && rates.captured < rates.desired
                      ? "font-medium text-amber-300"
                      : ""}
                  >
                    capture {rates.captured}{rates.desired && rates.captured < rates.desired
                      ? `/${rates.desired}`
                      : ""} fps
                  </span>
                {/if}
                {#if rates.streamed && streamSettled}
                  <span
                    title="Frames per second this stream is being sent at, end to end"
                    class={rates.short ? "font-medium text-amber-300" : ""}
                  >
                    stream {rates.streamed} fps
                  </span>
                {/if}
                <span
                  >{camera?.live_viewers ?? 0} viewer{(camera?.live_viewers ?? 0) === 1 ? "" : "s"}</span
                >
              {/if}
            </span>
          </div>
        </section>

        <section
          aria-label="Stored frames summary"
          class="rounded-2xl border border-slate-800 bg-slate-900/60"
        >
          <div class="flex items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
            <h2 class="text-sm font-semibold tracking-tight">Stored frames</h2>
            <span class="text-xs text-slate-500">{frames.length} stored</span>
          </div>

          {#if framesError}
            <p class="px-4 py-6 text-sm text-rose-300">{framesError}</p>
          {:else if frames.length === 0}
            <p class="px-4 py-6 text-sm text-slate-400">
              Nothing stored yet. A still lands here.
            </p>
          {:else}
            <!-- Counts, not thumbnails. The stage above is already showing the
                 newest capture; a list of every one of them made the page long
                 to answer a question ("what have I got?") that fits in a chip,
                 and made finding one of them a scroll. -->
            <div class="flex flex-wrap items-center gap-2 px-4 py-3">
              {#each frameGroups as group (group.key)}
                <span
                  class="rounded-lg border border-slate-700/70 bg-slate-950/50 px-2.5 py-1 text-xs text-slate-300"
                >
                  <span class="font-semibold text-slate-100">{group.label}</span>
                  <span class="text-slate-500"> · </span>{group.count}
                </span>
              {/each}
              <button
                type="button"
                onclick={openBrowse}
                class="ml-auto rounded-lg border border-cyan-500/40 bg-cyan-500/10 px-3 py-1.5 text-xs font-medium text-cyan-200 transition hover:bg-cyan-500/20"
              >
                Browse all
              </button>
            </div>
          {/if}
        </section>
      </div>

      <aside class="flex flex-col gap-4">
        <section class="rounded-2xl border border-slate-800 bg-slate-900/60 p-4">
          <h2 class="text-xs font-semibold uppercase tracking-wide text-slate-400">Camera</h2>
          <dl class="mt-3 space-y-2 text-sm">
            <div class="flex items-baseline justify-between gap-3">
              <dt class="text-slate-400">Reachable</dt>
              <dd
                class="font-medium {online
                  ? 'text-emerald-300'
                  : ustreamerUp
                    ? 'text-amber-200'
                    : 'text-slate-300'}"
              >
                {checking ? "Checking…" : online ? "Yes" : ustreamerUp ? "Partial" : "No"}
              </dd>
            </div>
            <div class="flex items-baseline justify-between gap-3">
              <dt class="text-slate-400">Resolution</dt>
              <dd class="font-mono text-xs text-slate-200">{formatResolution(ustreamer)}</dd>
            </div>
            <!-- `captured_fps` is the honest one: `desired_fps` is what
                 ustreamer was asked for, and low light or a USB fault shows up
                 as a gap between the two. -->
            {#each ["source", "encoder", "format", "desired_fps", "captured_fps"] as key (key)}
              {#if ustreamer && ustreamer[key] && typeof ustreamer[key] !== "object"}
                <div class="flex items-baseline justify-between gap-3">
                  <dt class="text-slate-400">{humanizeKey(key)}</dt>
                  <dd class="truncate font-mono text-xs text-slate-200">{ustreamer[key]}</dd>
                </div>
              {/if}
            {/each}
            <!-- The end-to-end number, next to the two the device reports:
                 a 15-captured / 6-sent 4K stream is a network problem, and
                 only looking at both makes that visible. -->
            {#if streamSettled || rates.streamed}
              <div class="flex items-baseline justify-between gap-3">
                <dt class="text-slate-400">Streamed fps</dt>
                <dd
                  class="font-mono text-xs {rates.short
                    ? 'font-semibold text-amber-300'
                    : 'text-slate-200'}"
                >
                  {streamSettled && rates.streamed ? rates.streamed : "—"}
                </dd>
              </div>
            {/if}
            <div class="flex items-baseline justify-between gap-3">
              <dt class="text-slate-400">Live viewers</dt>
              <dd class="font-medium text-slate-200">{camera?.live_viewers ?? 0}</dd>
            </div>

            <!-- Device and supervisor facts: each of these can explain a bad
                 picture, which is why they belong here and not with the box
                 numbers. -->
            {#each cameraFacts as item (item.key)}
              <div class="flex items-baseline justify-between gap-3">
                <dt class="text-slate-400">{item.label}</dt>
                <dd class="font-mono text-xs {item.warn ? 'font-semibold text-amber-300' : 'text-slate-200'}">
                  {item.value}
                </dd>
              </div>
            {/each}
          </dl>
        </section>

        <!-- Collapsed on purpose. Three raw numbers with no baseline are a
             question, not an answer ("is 41 °C bad?"), and none of them change
             what you would do while the picture is fine. They are diagnostic:
             worth reading when something has already gone wrong, which is what
             the one-word verdict and the disclosure are for. A value crossing
             its threshold opens the panel on its own so it cannot hide. -->
        {#if boxFacts.length > 0}
          <details
            class="group rounded-2xl border border-slate-800 bg-slate-900/60"
            open={boxWarn}
          >
            <summary
              class="flex cursor-pointer list-none items-center justify-between gap-3 px-4 py-3 [&::-webkit-details-marker]:hidden"
            >
              <span class="text-xs font-semibold uppercase tracking-wide text-slate-400">The box on the sill</span>
              <span class="flex items-center gap-1.5">
                <span class="text-xs {boxWarn ? 'font-semibold text-amber-300' : 'text-slate-400'}">
                  {boxWarn ? "needs a look" : "normal"}
                </span>
                <svg
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  stroke-width="2"
                  aria-hidden="true"
                  class="size-3.5 text-slate-500 transition group-open:rotate-90"
                >
                  <path d="m9 6 6 6-6 6" />
                </svg>
              </span>
            </summary>
            <dl class="space-y-2 border-t border-slate-800 px-4 py-3 text-sm">
              {#each boxFacts as item (item.key)}
                <div class="flex items-baseline justify-between gap-3">
                  <dt class="text-slate-400">{item.label}</dt>
                  <dd class="font-mono text-xs {item.warn ? 'font-semibold text-amber-300' : 'text-slate-200'}">
                    {item.value}
                  </dd>
                </div>
              {/each}
            </dl>
            <p class="px-4 pb-3 text-[11px] leading-snug text-slate-500">
              Diagnostics, not alarms: none of these stop the picture. They are the first thing to read when something
              else has gone wrong.
            </p>
          </details>
        {/if}

        {#if problems.length > 0}
          <section class="rounded-2xl border border-amber-500/30 bg-amber-500/10 p-4">
            <h2 class="text-xs font-semibold uppercase tracking-wide text-amber-200">Problems</h2>
            <ul class="mt-2 space-y-1 text-xs text-amber-100">
              {#each problems as problem, index (index)}
                <li>{problem}</li>
              {/each}
            </ul>
          </section>
        {/if}
      </aside>
    </div>

    <footer class="pb-2 text-center text-[11px] text-slate-600">
      build {BUILD_REVISION.slice(0, 7)}{#if BUILD_TIME}<span class="text-slate-700"> · {BUILD_TIME}</span>{/if}
    </footer>
  </div>
</div>

{#if browseOpen}
  <div
    class="fixed inset-0 z-40 flex flex-col bg-slate-950/97 backdrop-blur-sm"
    role="dialog"
    aria-modal="true"
    aria-label="Stored frames"
  >
    <div class="flex flex-wrap items-center gap-3 border-b border-slate-800 px-4 py-3">
      <h2 class="text-sm font-semibold tracking-tight">Stored frames</h2>
      <span class="text-xs text-slate-500">{frames.length} stored</span>
      <button
        type="button"
        onclick={closeBrowse}
        class="ml-auto rounded-lg border border-slate-700 px-3 py-1.5 text-xs font-medium text-slate-200 transition hover:bg-slate-800"
      >
        Close
      </button>
    </div>

    <div class="flex-1 overflow-y-auto px-4 py-4">
      {#if frames.length === 0}
        <p class="py-10 text-center text-sm text-slate-400">Nothing stored yet.</p>
      {/if}
      <!-- One section per resolution, biggest first. The old list was newest
           first whatever the size, so a 4K frame and a 1080p one sat side by
           side at the same thumbnail size and looked like the same thing. -->
      {#each frameGroups as group (group.key)}
        <section class="mb-8">
          <h3 class="mb-2 flex items-baseline gap-2 text-xs font-semibold tracking-wide text-slate-300 uppercase">
            {group.label}
            <span class="font-normal normal-case text-slate-500">{group.count}</span>
          </h3>
          <ul class="grid grid-cols-2 gap-3 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
            {#each group.frames as frame (frame.id)}
              <li>
                <button
                  type="button"
                  onclick={() => (selected = frame)}
                  class="group block w-full overflow-hidden rounded-xl border border-slate-800 bg-slate-950 text-left transition hover:border-cyan-500/50"
                >
                  <span class="block aspect-video w-full overflow-hidden bg-black">
                    <img
                      src={frame.url}
                      alt="Stored frame from {formatTime(frame.captured_at)}"
                      loading="lazy"
                      class="h-full w-full object-cover transition duration-300 group-hover:scale-105"
                    />
                  </span>
                  <span class="block px-2.5 py-2">
                    <span class="block text-[11px] font-medium text-slate-200">
                      {formatResolution(frame)}
                    </span>
                    <span class="block text-[11px] text-slate-400">{formatTime(frame.captured_at)}</span>
                  </span>
                </button>
              </li>
            {/each}
          </ul>
        </section>
      {/each}
    </div>
  </div>
{/if}

{#if selected}
  <div
    class="fixed inset-0 z-50 grid place-items-center bg-black/80 p-4 backdrop-blur-sm"
    role="dialog"
    aria-modal="true"
    aria-label="Stored frame"
  >
    <button
      type="button"
      class="absolute inset-0 cursor-zoom-out"
      onclick={() => (selected = null)}
      aria-label="Close frame"
    ></button>
    <figure class="relative max-h-full w-full max-w-4xl overflow-hidden rounded-2xl border border-slate-700 bg-slate-950">
      <img src={selected.url} alt="Stored frame" class="max-h-[80vh] w-full object-contain" />
      <figcaption class="flex flex-wrap items-center gap-3 border-t border-slate-800 px-4 py-3 text-xs text-slate-300">
        <span class="font-medium text-slate-100">{formatTime(selected.captured_at)}</span>
        <span>{formatResolution(selected)}</span>
        <span>{formatBytes(selected.bytes)}</span>
        <button
          type="button"
          onclick={() => (selected = null)}
          class="ml-auto rounded-lg border border-slate-700 px-2.5 py-1 text-slate-200 hover:bg-slate-800"
        >
          Close
        </button>
      </figcaption>
    </figure>
  </div>
{/if}
