# Contributing to Spyhop

Issues and pull requests are welcome. Keep changes small, cover them with a test in `test/`, and use
only made-up code and names in fixtures, screenshots and examples (no client or employer code).

## Set up

```sh
npm install          # prettier, eslint, typescript and @types/node for the checks; playwright for the demo video
npm run types        # writes Orca's plugin typings into .orca/types (ignored by Git)
```

The plugin itself has no build step and no runtime dependencies: Orca runs `src/worker.ts`
directly, and the panel loads `src/view/*.js` as browser modules. Keep it that way (the panel's
scripts stay plain JavaScript with JSDoc types, because HTML panels have no TypeScript loader).

## Before a pull request

```sh
npm run format:check   # prettier (npm run format writes)
npm run lint           # eslint, including the naming rules below
npm run typecheck      # tsc over src and test with the Orca typings
npm test               # orca plugin test: the tests in test/ (Node, with orca/testing)
npm run validate       # orca plugin validate: the manifest and host calls, offline
npm run check          # orca plugin check: renders the panel and runs the worker once
```

Tests that need TypeScript find it through `SPYHOP_TYPESCRIPT=<typescript package folder>`,
`./node_modules` (installed by `npm install`) or the global npm root; without one they print
`SKIP`. The headless harness (`node tools/render.mjs --demo …`, see the README) drives the real
worker and panel in Chromium and writes screenshots to `.orca/shots/`; run it for changes to the
panel.

## Naming

Names say what a thing is, in full: `file`, `symbol`, `hunk`, `line`, `thread`, `draft`,
`workspace`, `provider`, `request`, not `f`, `s`, `h`, `l`, `t`, `d`, `ws`, `p`, `r`. ESLint enforces
the basics (`id-length` with a minimum of 3, and a deny list of abbreviations such as `ctx`, `cfg`,
`res`, `msg`, `tmp`, `idx`); the short names that stay allowed are loop indexes (`i`, `j`),
coordinates (`x`, `y`, `dx`, `dy`), `id`, `ok`, `ts` (the TypeScript module) and the Node modules
`fs` / `os`. Comparators take `left` / `right`. Use the words of the glossary in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md#glossary) for the same concept everywhere.

Some names are a contract and do not change with a refactor: request and event names (`mr.load`,
`flow.progress`, …) and their payload fields (`mr`, `ms`, `fkey`, `{ h, i }`), settings keys, storage
keys, the model and Flow graph JSON (cached on disk) and the manifest's contributions. If a cached
format changes, bump its version (`MODEL_VERSION`, `PROMPT_VERSION`, `FLOW_GRAPH_VERSION`) so old
caches rebuild.

## Structure

- one module per responsibility; the worker's handlers live in `src/handlers/`, the logic they use in
  `src/core/`, the panel's parts in `src/view/` (see the module tables in
  [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md));
- small pure functions where possible (the view's `logic.js`, `review.js`, `tags.js`,
  `flowlogic.js` and the model's parts run in Node tests);
- JSDoc on exported functions and types; comments only where the reason is not obvious (GitLab and
  GitHub API quirks, Orca's sandbox rules, Git edge cases).

## Commits

Small commits, one concern each, with a message that says what changed and why. Do not commit
`.orca/`, `node_modules/` or anything with secrets.
