# Changelog

## 1.0.0

The first stable release. The behaviour of 0.9.0-alpha.1 is unchanged; the code was reorganised for
the people who maintain it:

- **Readable names** everywhere (worker, panel, tests and tools): files, symbols, hunks, lines,
  threads, drafts, workspaces, providers and requests instead of one- and two-letter names; one
  word per concept (see the glossary in `docs/ARCHITECTURE.md`). Request and event names, payload
  fields, settings and storage keys, cache formats and the manifest are unchanged, so installed
  panels, settings and caches keep working.
- **Modules with one responsibility each**: the model builder is split into `src/core/model/`
  (diff, files, symbols, symbol diff, imports, review order, stat check); the worker's handlers
  moved to `src/handlers/` (load, workspaces, review, risk, editor, flow); the panel's 2,450-line
  script is one module per part of the page (`src/view/`), wired in page order by `main.js`.
- **Tooling**: prettier, eslint (with naming rules) and `tsc` as devDependencies with npm scripts
  (`format`, `lint`, `typecheck`); the tree passes all three. JSDoc on every exported function.
- Dead code removed (an old alias, an unused export and an unused computation per change block);
  duplicated helpers merged (`escapeHtml`, the DOM helpers).
- Tests: 92 (was 86), with unit tests for the model builder's parts; a pop-out test that failed about
  one run in 64 is fixed.
- Docs: `docs/ARCHITECTURE.md` (modules, data flow, providers, caches, wire formats, glossary),
  `CONTRIBUTING.md`, this changelog.

Flow stays **alpha** (marked in the panel, the settings and the README).

## 0.9.0-alpha.1

- **Flow tab (alpha)**: the call graph of the changed functions, built with the workspace's
  TypeScript in a worker thread (progress, cancel, time and size limits), cached per head SHA and
  scope. Calls direct, via DI, via interface, callback or external; the diff chain by default, the
  whole scope on request; transparent infrastructure by rules; select, isolate, hide, collapse,
  search, open in editor and Make comment on a changed function.
- The demo repository gained a small backend so Flow has a chain to show; the harness got `--flow`.

## 0.8.1

- GitHub: pending comments are read from the review threads (the REST list has no lines);
  the review summary is kept in the plugin's storage and sent with the submit, as GitHub refuses a
  body on a pending review started without one.

## 0.8.0

- **GitHub pull requests** next to GitLab merge requests: a provider layer picks GitLab or GitHub
  from the remote's host (a *Code hosts* setting for GitHub Enterprise). Drafts are the person's
  pending review (line, range, file and general comments, replies, edit, delete), submitted as
  Comment, Approve or Request changes; threads with reply and resolve; fork PRs through
  `refs/pull/<n>/head`.

## 0.7.0

- Risk findings: one box per distinct risk on its line range (prompt version 3: severity, lines,
  title, risk, why, check, confidence, kind), validated and de-duplicated; Make comment prefills the
  range. Results of the previous prompt version stay readable.
- The demo video and its GIF preview in the README.

## 0.6.1

- The sidebar panel no longer takes itself for the editor tab (Orca gives every frame an
  `orca.document`); the tab has its own entry page. Failed or timed-out loads show the real error,
  a hint and Retry.

## 0.6.0

- First public version: the map of a GitLab merge request (layer columns, TypeScript symbols,
  imports, review order), change kinds per diff block with filters, unified and split diffs, review
  comments as GitLab draft notes, an AI risk analysis through a local Claude Code on request, a
  workspace picker, fetch before each load, the editor tab and the pop-out window on 127.0.0.1.
