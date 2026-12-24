# Spyhop

**Rise above the diff.**

Orcas *spyhop*: they rise straight up out of the water, head above the surface, and turn slowly to
look around. They see the whole picture first, and only then decide where to go.

Reviewing a merge request (or a pull request) is the same. A long list of diffs hides the shape of the change: which
layers it touches, what depends on what, where the logic moved and where only the formatting did.
Spyhop is an [Orca](https://github.com/stablyai/orca) plugin that lifts you above the diff, shows
the change as a map, and then takes you down to the line that matters. It works with **GitLab
merge requests** (gitlab.com and self-managed, through `glab`) and **GitHub pull requests**
(github.com and GitHub Enterprise, through `gh`), picked from the workspace's git remote.

[![Spyhop demo: a risk analysis, a finding on its lines and a draft comment](docs/demo/spyhop-demo.gif)](docs/demo/spyhop-demo.mp4)

▶ [Watch the full demo](docs/demo/spyhop-demo.mp4) (1.5 minutes, no sound: the map, review
order, change kinds, risk findings, a draft review, resizing and dark mode).

Watch the demo on the project page: https://flock-community.github.io/orca-spyhop/

## Contents

- [What it does](#what-it-does)
- [Screenshots](#screenshots)
- [Requirements](#requirements)
- [Install](#install)
- [Access it asks for, and why](#access-it-asks-for-and-why)
- [Privacy](#privacy)
- [Settings](#settings)
- [Flow (alpha)](#flow-alpha)
- [How it works](#how-it-works)
- [GitLab and GitHub: what differs](#gitlab-and-github-what-differs)
- [Development](#development)
- [Limits](#limits)
- [Contributing](#contributing)
- [License](#license)

## What it does

- **A map of the merge or pull request.** Changed files in columns by layer, grouped by project: models, store and
  services, UI, lazy / feature, translations and so on for an Angular / Nx frontend; API →
  Services → Repository, then models, config / infra and tests for a backend. Files are coloured
  added / changed / deleted / renamed, with import edges, the unchanged files they import, and a
  suggested review order (dependencies first). Zoom, pan, collapse, filter and search.
- **Symbols.** The TypeScript symbols each file adds, changes or removes (classes, components,
  interfaces and their members, functions, stores, routes), and who uses them, with the diff of a
  single symbol or member.
- **Change kinds.** Every change block gets tags from deterministic rules: formatting, comments /
  docs, API contract (breaking or additive), business logic, rename / move, tests, config / build,
  dependencies, generated. Filter on them (Only / Hide), and fold formatting-only hunks.
- **AI risk analysis, on request.** *Analyse risks* asks your local Claude Code to rate each file
  high / medium / low and list its findings: one per distinct risk, each with a short title, the
  line range it is about, *Risk* (what can go wrong), *Why* (what in the diff shows it), *Check*
  (what to look up and where) and a confidence. High and medium files are outlined on the map.
  In the diff each finding is one box after the last line of its range, with a bar over the
  range and "also lines" links to other places, on the old or new side in split view. Near-
  identical findings are merged. *Make comment* opens a draft on the whole range, prefilled with
  the title, risk and check (never posted by itself).
- **Comments as a draft review.** Comment on a line, a range, a file or the whole MR / PR, reply
  to and resolve threads. On GitLab comments are draft notes; on GitHub they go into your pending
  review. Either way only you see them until you submit the review, which shows exactly what will
  be posted first (on GitHub you choose there to comment, approve or request changes).
- **Unified or side-by-side diff,** with word-level highlights, threads and risk markers in both.
- **Workspace picker.** Choose any of your Orca Git workspaces, grouped by project, with the
  branch's open MR (`!42`) or PR (`#42`); or follow the focused workspace; or pin one. Type a
  number to review any MR / PR of the project, or compare the branch with its base when there is
  none.
- **Fetch before load.** Before each load the source and target branches are fetched into
  remote-tracking refs (fetch only: never your working tree or branch; a fork's head through
  `refs/merge-requests/<iid>/head` or `refs/pull/<n>/head`), and the panel tells you when there
  are new commits or your checkout is behind.
- **Editor tab and pop-out.** Open the review in an Orca editor tab, or pop it out into a browser
  window on your own machine for a big screen.
- **Flow (alpha).** A call graph next to the map: the changed functions and the call paths from
  entry points to them and from them down to external packages, across handlers, services and
  repositories. See [Flow (alpha)](#flow-alpha).

## Screenshots

All screenshots are of a made-up demo repository (`tools/demo-repo.mjs`) with a mocked GitLab MR
and a mocked risk analysis; the GitHub version of the panel looks the same, with PR #n.

| | Light | Dark |
|---|---|---|
| Overview map | ![overview, light](docs/screenshots/overview-light.png) | ![overview, dark](docs/screenshots/overview-dark.png) |
| Change-kind tags in the split diff | ![tags, light](docs/screenshots/tags-split-light.png) | ![tags, dark](docs/screenshots/tags-split-dark.png) |
| Risk findings in the split diff (mocked result) | ![risks, light](docs/screenshots/risk-light.png) | ![risks, dark](docs/screenshots/risk-dark.png) |
| Comment composer | ![composer, light](docs/screenshots/composer-light.png) | ![composer, dark](docs/screenshots/composer-dark.png) |
| Flow (alpha): the diff chain | ![flow diff chain, light](docs/screenshots/flow-chain-light.png) | ![flow diff chain, dark](docs/screenshots/flow-chain-dark.png) |
| Flow (alpha): a selected function | ![flow selection, light](docs/screenshots/flow-selected-light.png) | ![flow selection, dark](docs/screenshots/flow-selected-dark.png) |
| Flow (alpha): the whole app | ![flow whole app, light](docs/screenshots/flow-all-light.png) | ![flow whole app, dark](docs/screenshots/flow-all-dark.png) |

## Requirements

- **Orca 1.4.291 or newer** (`engines.orca` in `orca-plugin.json`). Built and tested on macOS;
  local workspaces only.
- **git** on the machine.
- **For GitLab: [glab](https://gitlab.com/gitlab-org/cli), signed in** to your GitLab
  (`glab auth login`; gitlab.com or self-managed).
- **For GitHub: [gh](https://cli.github.com), signed in** (`gh auth login`; for GitHub Enterprise
  `gh auth login --hostname <host>`). Writing review comments needs the `repo` scope that
  `gh auth login` asks for.
- You need only the CLI of the host you use. The host, project and provider come from the
  workspace's git remote (origin; on GitHub an `upstream` remote wins, for forks), so nothing is
  configured per project. github.com, `*.ghe.com` and hosts `gh` is logged in to are GitHub;
  gitlab.com and other hosts are GitLab; map anything else in *Code hosts* (below).
- **TypeScript** for symbols and imports: the workspace's own `node_modules/typescript`, else the
  repository's main checkout or another worktree of it, else a global install (`npm i -g
  typescript`). Without one you get a files-only map (files, +/−, diffs). It must be TypeScript 5
  or 6: TypeScript 7 (the native compiler) has no JavaScript compiler API, so a workspace or global
  install of 7 is skipped. The Flow tab needs it too.
- **Optional: [Claude Code](https://claude.com/claude-code)** (`claude` on PATH, signed in) for
  the risk analysis. Everything else works without it.

## Install

> **Not in Orca's plugin catalog yet.** Searching in Orca's Settings → Plugins will not find
> Spyhop. Install it from this repository with the Orca CLI instead.

**From GitHub**, in a terminal:

```sh
orca plugin install flock-community/orca-spyhop --json
# exits 3 (approval_required) and lists what the plugin asks for, with a fingerprint
orca plugin install flock-community/orca-spyhop --approve <fingerprint> --json
```

Installed this way the plugin's key is **`flock-community.spyhop`** (Orca derives the publisher
from the repository owner). Then open the **Spyhop** panel in the right sidebar.

**As a development folder:** clone the repository and load the clone:

```sh
git clone https://github.com/flock-community/orca-spyhop.git
orca plugin dev load ./orca-spyhop --json            # prints the access and a fingerprint
orca plugin dev load ./orca-spyhop --approve <fingerprint> --json
orca plugin open local.spyhop --panel spyhop
```

A development folder is a separate plugin (`local.spyhop`) with its own approval.

## Access it asks for, and why

Spyhop runs its own worker (`trusted-worker`): a Node.js process on your machine with your user's
access. That is what lets it run `git`, `glab`, `gh` and `claude` as you. On top of that it asks for:

| Capability | Why |
|---|---|
| `storage:own` | Remembers your choices: theme, picked workspace, pin, diff view, list widths, filters. |
| `settings:own` | Reads its settings (below). |
| `workspace:read` | Lists your workspaces and follows the focused one, to find the Git repo and branch to review. |
| `workspace:write` | Only to **open files in the editor** (`workspace.open` + `editor.open`). Orca has no narrower capability for this; the same grant also covers renaming workspaces, hiding projects, focusing terminals and running commands, which Spyhop never calls. |

What the worker does with your login:

- **git:** reads the repository; fetches the MR / PR branches into remote-tracking refs before
  each load. The only change to a checkout is *Update checkout* (a fast-forward, after you confirm).
- **glab (GitLab):** reads the MR, its threads and your drafts. It **writes** only draft notes,
  the bulk publish of your drafts and resolving a thread, each after a click (publish and resolve
  after a confirmation). Any other write is refused in code (`src/core/gitlab.ts`).
- **gh (GitHub):** reads the PR, its review threads, conversation and your pending review. It
  **writes** only to your own pending review of that PR (start it, add, edit and delete its
  comments, its summary, discard it once empty), submits it, and resolves or reopens threads, each
  after a click (submit and resolve after a confirmation). Any other REST endpoint or GraphQL
  operation is refused in code (`src/core/github.ts`).
- **claude:** runs only when you click *Analyse risks* and confirm.
- **Orca's CLI** (`orca file open --line --focus`): to jump to a line when you open a file.

## Privacy

- **GitLab / GitHub:** all traffic to the code host goes through `glab` or `gh` with your own
  login, to the host of the workspace's remote. The plugin stores no token.
- **Anthropic:** the MR / PR title, description and diff (with columns, changed symbols and imports)
  are sent to Claude **only when you click *Analyse risks* and confirm**. The confirmation names the
  model, the number of files and characters, and the files that will not be sent. It runs
  `claude -p` with no tools, no MCP servers and no session persistence, in an empty temp folder,
  through your Claude Code login.
- **Nothing else:** no telemetry, no analytics, no other network calls. The pop-out window is
  served on 127.0.0.1 only.
- **On disk:** models and risk results are cached per project and commit in
  `~/Library/Caches/orca-spyhop/` (macOS) or `~/.cache/orca-spyhop/` (`$XDG_CACHE_HOME` when set).
  Editor-tab pointers go to `<workspace>/.spyhop/`, a folder with its own `*` `.gitignore`.

## Settings

Settings → Spyhop:

| Setting | Default | What |
|---|---|---|
| Map layout (`layout`) | `auto` | `frontend`, `backend` or `auto`: a project mapped in the layout rules, else what the changed files look like. |
| Layout rules (`layoutRules`) | empty | JSON to tune columns, rules, project mappings and tags (below). |
| Show barrel files (`showBarrels`) | off | Draw imports through an `index.ts` to the barrel instead of the declaring file. |
| Enable Flow (alpha) (`flowEnabled`) | on | Shows the Flow tab. Off hides it and builds nothing. |
| Flow scope (`flowScope`) | empty | Folders or globs for the Flow graph, one per line; `!` leaves files out. Empty: the projects / libs the changes touch plus what they import. |
| Flow time limit, size limit, collapse above | 180 s, 6000 files, 250 functions | A longer build is stopped; a bigger scope is not built; above the function count the graph starts collapsed to file boxes. |
| Code hosts (`providerHosts`) | empty | Which hosts are GitHub or GitLab, one per line: `git.example.com=github`, `code.example.com=gitlab`. Needed only for a host the rules above get wrong. |
| Branch comparison base (`baseRef`) | `origin/master`, then `origin/main` | Base for a branch without an open MR / PR. |
| Fetch time limit (`fetchTimeoutSec`) | 60 | Seconds before a fetch is stopped and the load uses what the clone has. |
| Check for new commits (`headCheckMinutes`) | 2 | While the panel is visible; 0 is off. It never reloads by itself. |
| Open in editor (`openWith`) | `auto` | `auto`: Orca's CLI (jumps to the line), else the plugin API. |
| Risk: model (`riskModel`) | `claude-sonnet-5-5` | Model for `claude -p --model`. |
| Risk: effort, characters per call, total size, time limit, budget | model default, 120k, 400k, 300 s, none | Limits for the analysis. Big reviews are split by column; past the total, tests and translations are skipped first. |
| `glabPath`, `ghPath`, `claudePath`, `orcaCliPath` | empty | Full paths when the tools are not on PATH. |

**Layout rules.** A JSON object or array of `{ id, label?, columns?, cols?, rules?, prependRules?,
fallback?, projects? }`. `prependRules` run before the built-in rules, `rules` replaces them,
`projects` lists project paths (GitLab `group/project`, GitHub `owner/repo`; exact) or regexes that always use that layout, and a new
`id` adds a layout. A rule matches when all its fields match (regexes, case-insensitive): `name`
(file name), `path`, `dir` (one folder; the deepest folder wins), `project` / `root` (Nx project
name / folder) and `content` (file text). For example, with made-up projects:

```json
[
  { "id": "frontend", "projects": ["acme/web/bookshelf"] },
  {
    "id": "backend",
    "projects": ["acme/services/parcel-tracker", "-api$"],
    "prependRules": [{ "column": "repository", "dir": "^warehouse$", "why": "dbt warehouse" }]
  },
  {
    "tags": {
      "disable": ["formatting"],
      "rules": [{ "tag": "generated", "path": "^gen/", "why": "codegen" }],
      "apiPaths": ["^libs/contracts/"]
    }
  }
]
```

The `tags` entry turns tags off, adds file-level tag rules, and marks extra paths whose exported
symbols are an API contract. Filters & stats in the panel lists which rule placed how many files,
and the file drawer names the rule for each file.

A `flow` entry tunes the Flow tab: `transparent` adds rules for code drawn transparent (a regex on
the file `path`, on the function name `fn` as `Class.method`, or on an external package `pkg`),
`disable` turns built-in ones off (`logging`, `middleware`, `metrics`, `di`, `infra`), and
`layers` adds column rules (the same shape as `prependRules`, columns `api`, `services`,
`repository`, `other`):

```json
{
  "flow": {
    "transparent": [{ "id": "mappers", "path": "/mappers/", "why": "mapping code" }],
    "disable": ["di"],
    "layers": [{ "column": "repository", "dir": "^gateways$", "why": "gateways call other systems" }]
  }
}
```

## Flow (alpha)

> **Alpha.** Call resolution is incomplete and the layout can be slow on large apps. Feedback
> welcome: open an issue. Turn it off with Settings → Spyhop → *Enable Flow (alpha)*.

![Flow tab: a changed service method selected, its callers and callees lit, the side panel with its diff](docs/screenshots/flow-selected-light.png)

The **Flow** tab next to the map shows functions instead of files: one box per file (methods
under their class), file boxes grouped per project or folder, columns by layer from the layout
rules (API → Services → Repository → Other → External), and the calls between them. Arrows are
styled by how a call was resolved: **direct**, **via DI** (an injected constructor parameter or
property, or a class handed to a container or handler factory), **via interface** (the
implementing class, or the class a DI token is registered with), **callback** (a function passed as
an argument) and **external** (a package outside the repository, also when it is not installed).

- **Diff chain** (the default): the changed, added and deleted functions of the merge or pull
  request, every call path from an entry point down to them and from them down to externals; the
  rest is hidden, or faded with *fade instead of hide*. *Depth* limits how many calls up and down
  it follows; *Whole app* shows the whole scope.
- **Common infrastructure is transparent** by default (logging, middleware, metrics and tracing,
  DI container setup, CDK / infrastructure code and their packages), and the diff chain does not
  walk through it, so the chain stays readable. The rules sit in the same `layoutRules` JSON as the
  layout and tags (above); the list under the side panel turns each rule off or on.
- **Click** a function: its callers and callees light up (with Depth), and the side panel shows its
  signature, `file:line`, callers and callees with the kind of each call, and its diff, with
  **Open in editor** at the line and, on a changed function, **Make comment** (a draft on its
  changed lines in the comment flow of the map). **Isolate chain** lays out just one function's
  neighbourhood. Right-click to hide or make transparent a function, file, folder or project (a
  restore list keeps them); double-click a file header to collapse or expand it. Search, a tests
  and an externals toggle and edge-kind filters are in the bar.
- **Built in the background.** The worker builds the graph with the workspace's own TypeScript in
  a worker thread, with progress and *Cancel*, and stops at the time limit. It is cached on disk
  per head SHA and scope, so opening the tab again is instant. Files that differ between the
  checkout and the request's head are read from Git at the head, so the graph is the head's even
  when the checkout is elsewhere. Above 250 functions the graph starts collapsed to file boxes.
- **Layout** is Spyhop's own small layered layout (columns, stacked boxes ordered by their
  connections, curved arrows), so nothing is loaded from a CDN and there is no extra dependency.

Limits: calls through function-typed parameters and properties, computed calls (`x[key]()`),
factory results, `useFactory` / `useValue` DI providers and calls on `any` are not resolved (the
overview lists how many and why); message hops (queues, topics, events) are not followed;
constants and schemas are not nodes, so a change that only touches them shows no changed function;
a class handed to a factory links to its `handle` / `execute` / `run` / `process` method, a
heuristic. On a large monorepo the first build is dominated by TypeScript's program build (tens of
seconds when cold); narrow *Flow scope* when it is too slow.

## How it works

The module map, the data flow between worker and panel, the caches and a glossary are in
[docs/ARCHITECTURE.md](docs/ARCHITECTURE.md).

- **Worker** (`src/worker.ts`, handlers in `src/handlers/`): resolves the workspace's repo, branch, remote,
  provider and open MR / PR (`glab api` or `gh api`, GET), fetches, diffs `base...head` (GitLab:
  the MR's `diff_refs`; GitHub: the merge-base of the PR's base and head, which is what "Files
  changed" shows), and builds the model. It answers the panel's requests (`mr.load`, `mr.chunk`, review, risk, open
  file) and sends big models in chunks. Models are cached by project and SHAs.
- **Model** (`src/core/model.ts`, steps in `src/core/model/`): parses both sides with the workspace's TypeScript; symbols and
  members per file, imports through tsconfig `paths` (root and nested), workspace packages
  (pnpm / npm / yarn, `exports` with source conditions first) and barrels, and imports that resolve
  to nothing.
- **Layout** (`src/core/layout.ts`): ordered rules place every file in a column; built-in
  `frontend` and `backend` layouts, tunable with `layoutRules`.
- **Tags** (`src/core/tags.ts`): token- and AST-level comparison per change block (formatting,
  comments, API contract, logic, …); the risk analysis can add AI logic tags on top.
- **Risk** (`src/core/risk.ts`, `src/handlers/risk.ts`, `src/view/review.js`): builds the prompt, splits big MRs, runs
  `claude -p` with a JSON schema (prompt version 3: findings with severity, lines, title, risk,
  why, check, confidence, kind), validates, de-duplicates and retries once, and caches the result.
  Results cached by an earlier version (reasons with line numbers) stay readable: they are
  converted to findings (lines merged into ranges, repeated reasons shown once) until you re-run.
- **Providers** (`src/core/provider.ts`): detection from the remote host and one small interface
  (find and read the request, list open ones, threads, drafts, submit, resolve) with two
  implementations. **GitLab** (`src/core/gitlab.ts`): discussions, draft notes and positions
  (`diff_refs`, line codes for ranges, file positions). **GitHub** (`src/core/github.ts`): REST
  for the PR, its reviews and the pending review's comments, GraphQL for review threads and for
  adding to, editing and deleting from the pending review (`addPullRequestReviewThread` with
  `line` / `side` and `startLine` / `startSide`, `subjectType: FILE` for file comments). Both have
  an allowlist for their few writes.
- **Panel** (`src/panel.html`, `src/view/`, one module per part of the page; the editor tab opens
  `src/tab.html`, the same page with a surface marker): an HTML panel that draws the map (SVG), lists
  and the diff drawer, and follows Orca's theme tokens. The same page runs as the editor tab and the
  pop-out.
- **Editor tab:** *Tab* (or the palette command *Spyhop: open the review in an editor tab*) writes
  a small pointer file (`<workspace>/.spyhop/<project>-mr<iid>.spyhop` or `-pr<n>.spyhop`, ignored by Git) and opens
  it; the page opens as the custom editor for `.spyhop` files and stays on that MR, independent of
  the panel's workspace and pin.
- **Pop-out** (`src/core/popout.ts`): *Pop out* starts a small server in the worker, **bound to
  127.0.0.1 only**, and opens the review in your default browser. Every URL carries a **random
  per-session token** (compared in constant time); the Host and Origin must be its own, API calls
  need POST, JSON and a custom header, there is no CORS and the page has a strict CSP. The window
  runs the same handlers with the same confirmations. The server **stops 30 minutes after the last
  window closed**, or when the plugin stops.

## GitLab and GitHub: what differs

- **One pending review per PR.** GitHub keeps one pending review per person and PR. Spyhop reuses
  it, also when you started it on github.com, and its comments show as your drafts. A pending
  review stays on the commit it was started on: after new commits, a comment on a line that is not
  the same in that commit is refused (submit or discard the pending review first); an unchanged
  line is placed there with a warning.
- **General comments.** On GitLab every general comment is its own draft note. On GitHub there is
  one review summary, and GitHub takes it only with the submit (a pending review started without
  one cannot get one before), as github.com's own "Finish your review" does. Spyhop keeps it on
  your machine (the plugin's own storage) until you submit; a second general comment is added to
  it. A summary alone is enough to submit.
- **Submit.** GitLab publishes the drafts as comments (approve on GitLab itself). GitHub submits the
  review as *Comment* (preselected), *Approve* or *Request changes*; request changes needs a
  summary.
- **Resolve with a reply.** GitLab stores "resolve the thread when published" with the draft.
  GitHub has no such flag: Spyhop remembers it while Orca runs and resolves the thread right after
  you submit the review from Spyhop.
- **Conversation.** GitHub's conversation comments and submitted review summaries are listed under
  the PR, without Reply or Resolve (they are not threads).
- **Outdated threads.** GitHub says itself which threads are outdated; they are listed on their
  file, not placed on a line of the current diff.
- **Older GitHub Enterprise Server** without file-level comments: a file comment is added to the
  review summary, naming the file (like older GitLab, where it becomes a general comment).
- **Forks.** A GitLab fork MR is fetched through `refs/merge-requests/<iid>/head`, a GitHub fork PR
  through `refs/pull/<n>/head`; *Update checkout* is not offered for a fork's head.

## Development

```sh
npm install                       # the dev tools (prettier, eslint, typescript, @types/node, playwright)
npm run types                     # Orca's plugin typings into .orca/types (for typecheck and editors)
npm run format:check              # prettier (npm run format writes)
npm run lint                      # eslint, with the naming rules of CONTRIBUTING.md
npm run typecheck                 # tsc over src and test
orca plugin validate . --json     # manifest and host calls, offline (npm run validate)
orca plugin test . --json         # the tests in test/ (Node, with orca/testing; npm test)
orca plugin check . --json        # renders the panel and runs the worker once (npm run check)
orca plugin dev load . --json     # load this folder in Orca (approve the access it prints)
```

The plugin has no build step: Orca runs the TypeScript worker as is and the panel loads its
JavaScript modules directly.

- Tests build small made-up Git repositories in a temp folder and never talk to a real GitLab or
  GitHub or run the real `claude` (`test/gitlab.ts` is a mocked glab, `test/github.ts` a mocked
  gh). Tests that need TypeScript find it
  through `SPYHOP_TYPESCRIPT=<typescript package folder>`, `./node_modules`, or the global npm
  root; without one they print `SKIP`.
- `node tools/demo-repo.mjs <dir> [--github]` creates the demo repository of the screenshots (with
  `--github` its remote is a fictional GitHub Enterprise): an Angular / Nx frontend and a small
  backend (`apps/bookshelf-api`: handlers → services → repositories, a DI container, a typed and an
  uninstalled client package) so the Flow tab has a chain to show.
- `npm install` then `npm run demo:video` records the demo video with Playwright
  (`npx playwright install chromium` once; needs ffmpeg) into `docs/demo/`: the mp4 and a GIF
  preview. It uses the same demo repository, mocked GitLab and mocked risk result; nothing is
  published.
- `node tools/render.mjs --demo [--github] [--theme dark] --review --select --tags --risk mock
  [--flow] [--popout] [--tab]` runs the real worker and panel outside Orca against the demo (headless
  Chromium; needs `puppeteer`, `--puppeteer <node_modules dir>` or `PUPPETEER_DIR`), drives it and
  writes screenshots to `.orca/shots/`. GitLab writes go to an in-memory fake; with `--github` the
  demo is PR #42 and every gh call goes to the mocked gh of `test/github.ts`; it fails on page
  errors or any request outside its own 127.0.0.1 server. Without `--demo` it reviews a real
  workspace (`--workspace <dir>`), with GitLab reads through your glab. `--flow` opens the Flow tab
  and takes the diff chain, a selected function (with *Make comment*) and the whole app, light and
  dark (`--shots none` skips the map shots).

## Limits

- GitLab (through glab) and GitHub (through gh) only: Bitbucket, Azure DevOps and others get the
  branch comparison without comments. Local workspaces only (no SSH / WSL hosts).
- Symbols and imports cover TypeScript; HTML, SCSS, JSON and YAML show line counts and diffs.
  Workspace packages are read at the head commit only.
- Uncommitted changes are not part of the branch comparison.
- GitLab threads written on an older version are placed by their line number and marked
  "outdated"; GitLab's own mapping of outdated positions is not reproduced. A comment range stays inside one
  hunk; binary files take no line comments.
- The risk analysis sees only the diff and the context Spyhop sends, not the repository, so it can
  be wrong, and it uses your Claude account.
- Flow is an alpha: see [its limits](#flow-alpha).
- The pop-out opens in the default browser (`open` on macOS, `xdg-open` on Linux, `start` on
  Windows); only macOS is tested.

## Contributing

Issues and pull requests are welcome: see [CONTRIBUTING.md](CONTRIBUTING.md) (checks to run, naming,
structure) and [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md). Keep changes small and covered by a test
in `test/`, and use only made-up code and names in fixtures and screenshots. Changes per version are
in [CHANGELOG.md](CHANGELOG.md).

## License

[MIT](LICENSE) © 2026 the orca-spyhop contributors (flock-community).
