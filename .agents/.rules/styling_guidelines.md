# Styling Rules

This project uses the house design system through the `@nb` shadcn registry.

- **Semantic tokens only, never a raw colour literal.** Read `var(--bg)`,
  `var(--ink)`, `var(--accent)`, … which `@nb/theme` defines in
  `src/app.css`. A hex value in a component is a bug.
- **Compose, do not re-implement.** Import primitives from `$lib/components/ui`;
  do not hand-write a button, card, input or badge.
- **Install blocks, do not invent layouts.** If a named `@nb/blocks` pattern
  exists for the page you are writing, `shadcn add` it instead of writing one.
- **Install the theme with the CLI, do not copy it.** The theme is a
  `registry:theme` item whose `cssVars` and `css` are merged into
  `src/app.css`, so there is no separate stylesheet to import. Run:

  ```bash
  COMPONENTS_REGISTRY_URL="$(doppler secrets get COMPONENTS_REGISTRY_URL --project common --config dev --plain)/v1.11.0" npx shadcn-svelte@1.8.1 add theme --yes --overwrite
  ```

  A token sheet pasted into the project is the drift this capability exists to
  stop.
- **`src/routes/+layout.svelte` imports `src/app.css`.** SvelteKit imports no
  stylesheet by itself: remove that line and the app loses every token and all
  of Tailwind at once, silently, while still building.
- **`--overwrite` is required, and `--yes` is not a substitute.** `add` asks a
  second question - "Updates to your src/app.css are required. Existing CSS
  variables may be overwritten. Continue?" - that `--yes` does not answer. Run
  non-interactively without `--overwrite` and the CLI prints that question and
  **exits 0 having written nothing**: a success exit and no theme. Do not "fix"
  a missing theme by copying one in; check the flag.
- **The merge pulls in `@import "shadcn-svelte/tailwind.css";`**, so
  `shadcn-svelte` must stay a dependency of this project. It comes from the
  install path, not from the item, so it is not visible in the registry.
- **The theme is pinned, not floating.** The pin is the version segment of
  `COMPONENTS_REGISTRY_URL` - `<registry base>/v1.11.0` -
  and registry items are immutable, so a bump is a deliberate edit with a diff,
  never `latest`. `components.json` carries no registry block on purpose: this
  CLI has no `registries` map, so a block there would read as a working pin and
  do nothing.
- **`ui-shadcn.registryUrl` was empty at generation time**, so the command
  above resolves the base from Doppler (`common`: `COMPONENTS_REGISTRY_URL`,
  present in `dev`, `stg` and `prd`) and appends `/v1.11.0`. The
  secret is the *host* -- versionless, like `ui-shadcn.registryUrl` -- so the
  version is named once, here, and a version in that secret cannot drift from
  the pin in this file. Nothing here points at a guessed host.


## Blocks

- **Blocks are opt-in and pinned like the theme.** This project requested 3 blocks: `app-shell`, `stat-strip`, `empty-state`. Install them after the theme, with the same base:

  ```bash
  COMPONENTS_REGISTRY_URL="$(doppler secrets get COMPONENTS_REGISTRY_URL --project common --config dev --plain)/v1.11.0" npx shadcn-svelte@1.8.1 add app-shell --yes --overwrite
  COMPONENTS_REGISTRY_URL="$(doppler secrets get COMPONENTS_REGISTRY_URL --project common --config dev --plain)/v1.11.0" npx shadcn-svelte@1.8.1 add stat-strip --yes --overwrite
  COMPONENTS_REGISTRY_URL="$(doppler secrets get COMPONENTS_REGISTRY_URL --project common --config dev --plain)/v1.11.0" npx shadcn-svelte@1.8.1 add empty-state --yes --overwrite
  ```

  A block installs to `$lib/components/nb/<Name>.svelte`; the target is
  relative to the components alias, so it is `nb/AppShell.svelte` in the
  item and never `src/lib/components/nb/AppShell.svelte`.

## Finding a block

The registry's own version index is the catalogue, and it is the same document
the CLI fetches before it installs anything. Every item carries a `title` and a
`description` that says what it is for, so one request answers "what exists"
and "which one is this page":

```bash
curl -s "$(doppler secrets get COMPONENTS_REGISTRY_URL --project common --config dev --plain)/v1.11.0/index.json" | python3 -c 'import json,sys
for item in json.load(sys.stdin): print(item["name"], "--", item.get("description", ""))'
```

- **Read the index before writing markup.** Eleven named layouts already exist;
  the registry renders the same catalogue with live examples at its root (the
  gallery), which is the faster read when you are choosing by eye rather than
  scripting.
- **Select by name, install with the pinned base.** Any name in that index
  installs the same way the blocks above do:

  ```bash
  COMPONENTS_REGISTRY_URL="$(doppler secrets get COMPONENTS_REGISTRY_URL --project common --config dev --plain)/v1.11.0" npx shadcn-svelte@1.8.1 add <name> --yes --overwrite
  ```

- **If the block is not there, say so and build it.** A near-miss block
  installed to avoid writing a layout is how a design system becomes a tax: the
  page ends up shaped like something it is not, and the next agent copies it.
  `1.11.0` is this project's pin; a block published after it needs a
  deliberate version bump, not a different base URL.

