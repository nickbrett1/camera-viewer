import adapter from "@sveltejs/adapter-static";

/** @type {import('@sveltejs/kit').Config} */
const config = {
  kit: {
    // adapter-static: the SvelteKit app builds to static assets that the
    // python server serves. It is not a Node server.
    // See https://kit.svelte.dev/docs/adapter-static for more information.
    //
    // `pages`/`assets` are stated explicitly, not left to the adapter's
    // default. This directory is load-bearing: the Dockerfile copies it
    // (`COPY --from=frontend /app/build ./web/build`), and the python server
    // serves it (`STATIC_DIR`/`WEB_DIST`). If adapter-static's default ever
    // changes, an implicit build would silently emit to a directory nothing
    // copies and nothing serves - a container that passes its healthcheck
    // while serving nothing. Stating it here makes the four artefacts agree
    // by construction instead of by coincidence.
    adapter: adapter({ pages: "build", assets: "build" }),
  },
};

export default config;
