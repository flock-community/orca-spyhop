# Spyhop architecture

Spyhop is an Orca plugin with two halves that talk through Orca's plugin API:

- the **worker** (`src/worker.ts`, TypeScript, run by Orca as a trusted worker on this machine):
  reads the workspace's Git repository, asks GitLab (`glab api`) or GitHub (`gh api`) about the
  request, builds the review model with the workspace's own TypeScript compiler, runs the risk
  analysis and the Flow build on request, and writes the person's own drafts;
- the **panel** (`src/panel.html` + `src/view/*.js`, plain browser JavaScript with JSDoc types, no
  build step): the map, lists, drawer, review, risk and Flow tabs. The same page runs as the sidebar
  panel, as the editor tab (`src/tab.html`, the same page plus a surface marker) and as the pop-out
  window (served by the worker on 127.0.0.1).

```
 panel (src/view, sandboxed frame)            worker (src/worker.ts, Node)
 ─────────────────────────────────            ────────────────────────────
 host.orca.plugin.request('mr.load') ───────▶ handlers/load.ts ─▶ core/load.ts ─▶ core/model.ts
            ◀──── { key, chunks, … } ───────                     (git, glab / gh, TypeScript)
 request('mr.chunk', { key, index }) ×n ────▶ model cache (memory + disk)
 viewLogic.prepare(model) → map / lists / drawer
 request('mr.review.*', 'mr.draft.*') ──────▶ handlers/review.ts ─▶ core/provider.ts
                                                                  ├ core/gitlab.ts (glab)
                                                                  └ core/github.ts (gh)
 request('mr.risk.run') ────────────────────▶ handlers/risk.ts ─▶ core/risk.ts (claude -p)
            ◀── post 'mr.risk.progress' ────
 request('flow.build') ─────────────────────▶ handlers/flow.ts ─▶ core/flow.ts ─▶ worker thread
            ◀── post 'flow.progress' ───────                      core/flow-thread.mjs → flowgraph.mjs
 request('flow.chunk', { fkey, index }) ×n ─▶ finished graph cache
```

The request and event names, their payloads and the stored keys are the plugin's public contract
(installed panels, caches and settings depend on them): see `src/protocol.ts`. Renaming code never
renames them.

## Worker modules

| Module | Responsibility |
| --- | --- |
| `src/worker.ts` | `activate()`: wraps Orca's panels API so every handler is also available to the pop-out window, builds the runner (git, glab, gh) and the remote options from the settings, registers all handlers; the pop-out and `mr.surfaces` handlers; `deactivate()`. |
| `src/protocol.ts` | Types of every request, answer and posted event (the panel reads the same JSON). |
| `src/handlers/load.ts` | `mr.load` (workspace → repo → remote → target → fetch → TypeScript → model, cached) and `mr.chunk`. |
| `src/handlers/workspaces.ts` | `mr.workspaces`: Orca's Git workspaces with their branch's open request. |
| `src/handlers/review.ts` | Drafts, threads, preview, publish, resolve, head check, update checkout. |
| `src/handlers/risk.ts` | `mr.risk.get`, `mr.risk.run` (background job with progress posts), `mr.risk.cancel`. |
| `src/handlers/editor.ts` | `mr.openTab` (the `.spyhop` pointer file and the palette command) and `mr.openFile`. |
| `src/handlers/flow.ts` | `flow.get`, `flow.build`, `flow.cancel`, `flow.chunk`, the Flow settings. |
| `src/handlers/context.ts` | What the handlers share: settings, the review target of a request (`hostFor`), the cached model, the `{ ok }` / `{ ok: false, error }` wrapper. |
| `src/core/exec.ts` | Running git / glab / gh without prompts; `ReviewError` (code, message, hint). |
| `src/core/load.ts` | Repo, remote and provider detection, the target (request or branch comparison), finding a TypeScript compiler, the model cache and its key, chunks. |
| `src/core/fetch.ts` | Fetching the request's branches into remote-tracking refs (fetch only), the checkout state and the fast-forward. |
| `src/core/workspaces.ts` | Which Orca workspaces are Git work trees; open requests per project. |
| `src/core/provider.ts` | Provider detection (host mapping setting, gh's logins), the `Provider` interface, the words per host (MR / PR, ! / #). |
| `src/core/gitlab.ts` | GitLab through glab: MR, discussions, draft notes, positions, publish, resolve; an allowlist for writes. |
| `src/core/github.ts` | GitHub through gh: PR, review threads (GraphQL), the person's pending review, submit, resolve; an allowlist for writes. |
| `src/core/model.ts` | `buildModel`: the steps of the model, in the order its JSON depends on. |
| `src/core/model/*.ts` | The steps: `diff.ts` (changed files, hunks), `files.ts` (projects, test paths, languages), `symbols.ts` (the TypeScript symbol analyzer), `symbol-diff.ts`, `imports.ts` (tsconfig paths, workspace packages, barrels), `review-order.ts`, `stat-check.ts`. |
| `src/core/layout.ts` | The layout columns (frontend, backend, custom) and the rules that place a file. |
| `src/core/tags.ts` | Change kinds per diff block (formatting, comments, API, logic, rename, tests, config, deps, generated). |
| `src/core/risk.ts` | The risk prompt, chunking, the `claude -p` runner, answer validation, the risk cache. |
| `src/core/flow.ts`, `flow-thread.mjs`, `flowgraph.mjs` | The Flow scope and rules, the worker-thread job, the call-graph builder, finishing the graph for the panel. |
| `src/core/open.ts` | Opening a file in Orca's editor (CLI with line, else the plugin API). |
| `src/core/popout.ts` | The pop-out server (127.0.0.1, per-session token, CSP, no CORS). |

## Panel modules

`src/view/main.js` is the page's entry: it calls each part's `wire…()` function in page order and
then `start()`. Every part is one module:

| Module | Part of the page |
| --- | --- |
| `panel-state.js` | `state` (what is loaded, selected, filtered, open), `host` (Orca's frame API and the surface), the plugin's own storage. |
| `dom.js`, `html.js` | `getElement`, `svgElement`, `escapeHtml`. |
| `theme.js`, `header.js` | Theme; title, where, notes, totals and the state box. |
| `loading.js` | `mr.load`, chunks, showing the model. |
| `lists.js` | Review order, symbols, status and change-kind filters. |
| `map.js` | The SVG map, the sticky selection, zoom and pan. |
| `panel-widths.js` | Resizable side list and drawer. |
| `drawer.js` | The detail drawer: diff (unified / split) with threads, drafts, risk markers, chips, the comment box. |
| `modal.js` | Confirmations. |
| `review-panel.js`, `risk-panel.js` | The Review and Risks tabs. |
| `source-controls.js`, `workspace-picker.js`, `head-check.js` | Source controls, the workspace picker, the head timer and Update checkout. |
| `surfaces.js` | Editor tab and pop-out buttons, map / Flow switch. |
| `flow.js` | The Flow tab's DOM and wiring. |
| `logic.js`, `review.js`, `tags.js`, `flowlogic.js`, `resize.js` | Pure view logic (no DOM), tested in Node: layout, HTML of lists and diffs, comment placement, risk findings, change-kind filters, the Flow layout, panel widths. |

Sandboxed frames block the browser's storage and network: the panel uses `host.orca.storage`
and `host.orca.plugin.request` only (a test checks every view file).

`window.__spyhop` is a debug hook for the headless harness (`tools/render.mjs`): `S` is the panel
state, `state()` the map transform, `flow()` the Flow tab's internals.

## Providers

`findRemote` picks the review remote (origin; on GitHub an `upstream` on the same host wins, the fork
set-up), `detectProvider` decides GitLab or GitHub from the host (the *Code hosts* setting, github.com
and `*.ghe.com`, hosts `gh` is logged in to, else GitLab), and `providerFor` returns one `Provider`:

- `openForBranch`, `getRequest`, `finishRefs`, `currentRefs`, `listOpen`, `fetchPlan` (reads);
- `listThreads`, `listDrafts`, `createDraft`, `updateDraft`, `deleteDraft`, `submit`, `setResolved`,
  `validThreadId` (the review), `events` (how a review is submitted), `error` (a provider error as a
  `ReviewError`).

GitLab drafts are draft notes; GitHub drafts are the comments of the person's pending review, and
the GitHub review summary is kept in the plugin's storage (`githubSummaries`) until submit, because
GitHub refuses a body on a pending review started without one.

## Caches and versions

| Cache | Where | Key | Version |
| --- | --- | --- | --- |
| Model JSON | memory (8) + `<cache>/orca-spyhop/<sha256>.json` | `project|mode|base|head|v<MODEL_VERSION>|ts<version>[|L<layout hash>][|barrels]` | `MODEL_VERSION` (`src/core/model.ts`, 5) |
| Risk result | `<cache>/orca-spyhop/risk/<sha256>.json` | project, request, base, head, model, effort, size limits, `p<PROMPT_VERSION>` | `PROMPT_VERSION` (`src/core/risk.ts`, 3; results of versions 2 and 1 stay readable) |
| Raw Flow graph | memory (4) + `<cache>/orca-spyhop/flow/` | `flow|project|head|g<FLOW_GRAPH_VERSION>|ts<version>|<scope hash>` | `FLOW_GRAPH_VERSION` (`src/core/flowgraph.mjs`, 1) |
| Finished Flow graph | memory (6) | raw key + model key and layoutRules hash | — |
| Workspaces / open requests | memory | 15 s / 2 min | — |

`<cache>` is `XDG_CACHE_HOME`, `~/Library/Caches` or `~/.cache`. Bump the version when a cached
format changes: the key changes and old entries rebuild.

The panel's storage keys (the plugin's own storage): `theme`, `statusFilter`, `tagFilter`,
`diffView`, `panelWidths`, `pinned`, `pickedWorkspace`, `sourceByWorkspace`, `mainView`,
`flowView`; the worker's: `githubSummaries`. Settings keys are those of `orca-plugin.json`.

## Wire formats

The model JSON (`ReviewModel`, `src/core/types.ts`) keeps its field names (`files`, `edges`,
`hunks`, `add`, `del`, `symbols`, …). Hunk lines are `[sign, oldLine, newLine, text]`; a line
position is `{ h, i }` (hunk index, line index in it); a change block is `{ h, from, to, tags }`.

The Flow graph is compact because it is cached on disk and can be large:

- `files[]`: `p` path, `test` 1/0, `root` 1 (in the scope's roots); finished graphs add `proj`
  project name, `pr` project root, `g` folder group, `layer`, `why` layout rule, `st` model status,
  `t` transparent rule id;
- `nodes[]`: `n` name, `c` class, `k` kind (function, method, arrow, ctor, test, module,
  external, deleted, …), `f` file index (-1: external), `l` / `e` start / end line, `x` exported,
  `sig` signature, `en` entry kind, `pkg` package (externals), `cdk` stacks that reference it;
  finished graphs add `d` diff status, `tg` change kinds, `t` transparent rule id, `cm` where a
  comment goes (`{ h, a, b }`: hunk, first and last changed line), `old` (deleted function);
- `edges[]`: `[from, to, kind index, count]`, kinds `direct`, `di`, `interface`, `callback`,
  `external`.

## Glossary

One word per concept, in code, tests and docs:

| Word | Meaning |
| --- | --- |
| request | A GitLab merge request or a GitHub pull request. Protocol fields and handler names keep `mr` (`mr.load`, `{ mr: 42 }`, `MrInfo`). |
| request number | The GitLab iid or the GitHub PR number (`requestNumber`, `iid` in GitLab code, `prNumber` in GitHub code). |
| provider | The GitLab or GitHub implementation of `Provider`; `kind` is `gitlab` or `github`. |
| remote | The Git remote the request is looked up through (`Remote`: name, url, host, projectPath, provider). |
| workspace | An Orca workspace: a folder; Spyhop reviews those that are Git work trees (`WorkspaceRef`, `GitWorkspace`). |
| target | What is reviewed: a request or the branch comparison, with its base and head SHAs (`Target`). |
| diff refs | The base, start and head SHAs of a request (`DiffRefs`, GitLab's `diff_refs`). |
| model | The review model JSON (`ReviewModel`); in the panel, `state.model` is the prepared model (`viewLogic.prepare`). |
| changed file | A file of the diff (`ModelFile`); an **external file** is an unchanged file an import reaches. |
| hunk, line, block | A diff hunk; a hunk line `[sign, old, new, text]`; a block is a run of changed lines in a hunk. |
| symbol, member | A top-level TypeScript declaration and its parts (methods, fields, routes, actions, …). |
| symbol change | A symbol with its status between base and head (`diffSymbols`). |
| change kind (tag) | What a block's change is: api, logic, formatting, comments, rename, tests, config, deps, generated (`Tag`, `FileTags`). |
| layout, column | The map's columns (`Layout`, `LayoutColumn`); a file's column is its `category` in the model JSON. |
| edge | An import, type import, re-export, asset or `uses` (template selector) link between files. |
| review order | The order the lists suggest: types first, tests last, dependencies before dependants. |
| thread | A discussion on the request (GitLab discussion, GitHub review thread); `Discussion` in code. |
| draft | The person's unpublished comment (GitLab draft note, a comment of the GitHub pending review); `Draft`. |
| composer | The open comment box (`state.composer`). |
| risk result, file risk, finding | The analysis (`RiskResult`), one file's risk with its findings (`FileRisk`), one distinct risk on a line range (`Finding`). |
| flow graph, flow node, flow edge | The call graph of the Flow tab, its functions and calls (see Wire formats). |
| scope | The files the Flow graph covers (`FlowScope`). |
| transparent | A Flow node drawn see-through (logging, middleware, …) by a rule or by the person. |
| surface | Where the page runs: `panel`, `tab` or `popout` (`host.surface`). |
| host | In the panel: Orca's frame API and the surface (`host.orca`); in the worker, `hostOrca` is the API Orca hands to `activate()`. |
