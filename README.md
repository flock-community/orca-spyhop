# Spyhop

**Rise above the diff.**

Orcas *spyhop*: they rise straight up out of the water, head above the surface, and turn slowly to
look around. They see the whole picture first, and only then decide where to go.

Reviewing a merge request is the same. A long list of diffs hides the shape of the change: which
layers it touches, what depends on what, where the logic moved and where only the formatting did.
Spyhop is an [Orca](https://github.com/stablyai/orca) plugin that lifts you above the diff, shows
the change as a map, and then takes you down to the line that matters.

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
- [How it works](#how-it-works)
- [Development](#development)
- [Limits](#limits)
- [Contributing](#contributing)
- [License](#license)

## What it does

- **A map of the MR.** Changed files in columns by layer, grouped by project: models, store and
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
- **Comments as a GitLab draft review.** Comment on a line, a range, a file or the MR, reply to
  and resolve threads. Comments are GitLab draft notes, visible only to you until you submit the
  review, which shows exactly what will be posted first.
- **Unified or side-by-side diff,** with word-level highlights, threads and risk markers in both.
- **Workspace picker.** Choose any of your Orca Git workspaces, grouped by project, with the
  branch's open MR; or follow the focused workspace; or pin one. Type an MR number to review any
  MR of the project, or compare the branch with its base when there is no MR.
- **Fetch before load.** Before each load the MR's source and target branches are fetched into
  remote-tracking refs (fetch only: never your working tree or branch), and the panel tells you
  when the MR has new commits or your checkout is behind.
- **Editor tab and pop-out.** Open the review in an Orca editor tab, or pop it out into a browser
  window on your own machine for a big screen.

## Screenshots

All screenshots are of a made-up demo repository (`tools/demo-repo.mjs`) with a mocked MR and a
mocked risk analysis.

| | Light | Dark |
|---|---|---|
| Overview map | ![overview, light](docs/screenshots/overview-light.png) | ![overview, dark](docs/screenshots/overview-dark.png) |
| Change-kind tags in the split diff | ![tags, light](docs/screenshots/tags-split-light.png) | ![tags, dark](docs/screenshots/tags-split-dark.png) |
| Risk findings in the split diff (mocked result) | ![risks, light](docs/screenshots/risk-light.png) | ![risks, dark](docs/screenshots/risk-dark.png) |
| Comment composer | ![composer, light](docs/screenshots/composer-light.png) | ![composer, dark](docs/screenshots/composer-dark.png) |

## Requirements

- **Orca 1.4.291 or newer** (`engines.orca` in `orca-plugin.json`). Built and tested on macOS;
  local workspaces only.
- **git** on the machine.
- **[glab](https://gitlab.com/gitlab-org/cli), signed in** to your GitLab (`glab auth login`; any
  GitLab: gitlab.com or self-managed). The GitLab host and project come from the workspace's git
  remote, so nothing is configured per project.
- **TypeScript** for symbols and imports: the workspace's own `node_modules/typescript`, else the
  repository's main checkout or another worktree of it, else a global install (`npm i -g
  typescript`). Without one you get a files-only map (files, +/−, diffs).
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
access. That is what lets it run `git`, `glab` and `claude` as you. On top of that it asks for:

| Capability | Why |
|---|---|
| `storage:own` | Remembers your choices: theme, picked workspace, pin, diff view, list widths, filters. |
| `settings:own` | Reads its settings (below). |
| `workspace:read` | Lists your workspaces and follows the focused one, to find the Git repo and branch to review. |
| `workspace:write` | Only to **open files in the editor** (`workspace.open` + `editor.open`). Orca has no narrower capability for this; the same grant also covers renaming workspaces, hiding projects, focusing terminals and running commands, which Spyhop never calls. |

What the worker does with your login:

- **git:** reads the repository; fetches the MR's branches into remote-tracking refs before each
  load. The only change to a checkout is *Update checkout* (a fast-forward, after you confirm).
- **glab:** reads the MR, its threads and your drafts. It **writes** only draft notes, the bulk
  publish of your drafts and resolving a thread, each after a click (publish and resolve after a
  confirmation). Any other write is refused in code (`src/core/gitlab.ts`).
- **claude:** runs only when you click *Analyse risks* and confirm.
- **Orca's CLI** (`orca file open --line --focus`): to jump to a line when you open a file.

## Privacy

- **GitLab:** all GitLab traffic goes through `glab` with your own login, to the GitLab of the
  workspace's remote. The plugin stores no token.
- **Anthropic:** the MR title, description and diff (with columns, changed symbols and imports)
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
| Branch comparison base (`baseRef`) | `origin/master`, then `origin/main` | Base for a branch without an open MR. |
| Fetch time limit (`fetchTimeoutSec`) | 60 | Seconds before a fetch is stopped and the load uses what the clone has. |
| Check for new commits (`headCheckMinutes`) | 2 | While the panel is visible; 0 is off. It never reloads by itself. |
| Open in editor (`openWith`) | `auto` | `auto`: Orca's CLI (jumps to the line), else the plugin API. |
| Risk: model (`riskModel`) | `claude-sonnet-5-5` | Model for `claude -p --model`. |
| Risk: effort, characters per call, total size, time limit, budget | model default, 120k, 400k, 300 s, none | Limits for the analysis. Big MRs are split by column; past the total, tests and translations are skipped first. |
| `glabPath`, `claudePath`, `orcaCliPath` | empty | Full paths when the tools are not on PATH. |

**Layout rules.** A JSON object or array of `{ id, label?, columns?, cols?, rules?, prependRules?,
fallback?, projects? }`. `prependRules` run before the built-in rules, `rules` replaces them,
`projects` lists GitLab project paths (exact) or regexes that always use that layout, and a new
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

## How it works

- **Worker** (`src/worker.ts`, `src/extras.ts`): resolves the workspace's repo, branch, GitLab
  remote and open MR (`glab api`, GET), fetches, diffs `base...head` from the MR's `diff_refs`, and
  builds the model. It answers the panel's requests (`mr.load`, `mr.chunk`, review, risk, open
  file) and sends big models in chunks. Models are cached by project and SHAs.
- **Model** (`src/core/model.ts`): parses both sides with the workspace's TypeScript; symbols and
  members per file, imports through tsconfig `paths` (root and nested), workspace packages
  (pnpm / npm / yarn, `exports` with source conditions first) and barrels, and imports that resolve
  to nothing.
- **Layout** (`src/core/layout.ts`): ordered rules place every file in a column; built-in
  `frontend` and `backend` layouts, tunable with `layoutRules`.
- **Tags** (`src/core/tags.ts`): token- and AST-level comparison per change block (formatting,
  comments, API contract, logic, …); the risk analysis can add AI logic tags on top.
- **Risk** (`src/core/risk.ts`, `src/view/review.js`): builds the prompt, splits big MRs, runs
  `claude -p` with a JSON schema (prompt version 3: findings with severity, lines, title, risk,
  why, check, confidence, kind), validates, de-duplicates and retries once, and caches the result.
  Results cached by an earlier version (reasons with line numbers) stay readable: they are
  converted to findings (lines merged into ranges, repeated reasons shown once) until you re-run.
- **GitLab** (`src/core/gitlab.ts`): threads, draft notes and positions (`diff_refs`, line codes
  for ranges, file positions), with an allowlist for the few write endpoints.
- **Panel** (`src/panel.html`, `src/view/`; the editor tab opens `src/tab.html`, the same page with a surface marker): an HTML panel that draws the map (SVG), lists and the
  diff drawer, and follows Orca's theme tokens. The same page runs as the editor tab and the
  pop-out.
- **Editor tab:** *Tab* (or the palette command *Spyhop: open the review in an editor tab*) writes
  a small pointer file (`<workspace>/.spyhop/<project>-mr<iid>.spyhop`, ignored by Git) and opens
  it; the page opens as the custom editor for `.spyhop` files and stays on that MR, independent of
  the panel's workspace and pin.
- **Pop-out** (`src/core/popout.ts`): *Pop out* starts a small server in the worker, **bound to
  127.0.0.1 only**, and opens the review in your default browser. Every URL carries a **random
  per-session token** (compared in constant time); the Host and Origin must be its own, API calls
  need POST, JSON and a custom header, there is no CORS and the page has a strict CSP. The window
  runs the same handlers with the same confirmations. The server **stops 30 minutes after the last
  window closed**, or when the plugin stops.

## Development

```sh
orca plugin validate . --json     # manifest and host calls, offline
orca plugin test . --json         # the tests in test/ (Node, with orca/testing)
orca plugin check . --json        # renders the panel and runs the worker once
orca plugin dev load . --json     # load this folder in Orca (approve the access it prints)
```

- Tests build small made-up Git repositories in a temp folder and never talk to a real GitLab or
  run the real `claude` (`test/gitlab.ts` is a mocked glab). Tests that need TypeScript find it
  through `SPYHOP_TYPESCRIPT=<typescript package folder>`, `./node_modules`, or the global npm
  root; without one they print `SKIP`.
- `node tools/demo-repo.mjs <dir>` creates the demo repository of the screenshots.
- `npm install` then `npm run demo:video` records the demo video with Playwright
  (`npx playwright install chromium` once; needs ffmpeg) into `docs/demo/`: the mp4 and a GIF
  preview. It uses the same demo repository, mocked GitLab and mocked risk result; nothing is
  published.
- `node tools/render.mjs --demo [--theme dark] --review --select --tags --risk mock
  [--popout] [--tab]` runs the real worker and panel outside Orca against the demo (headless
  Chromium; needs `puppeteer`, `--puppeteer <node_modules dir>` or `PUPPETEER_DIR`), drives it and
  writes screenshots to `.orca/shots/`. GitLab writes go to an in-memory fake; it fails on page
  errors or any request outside its own 127.0.0.1 server. Without `--demo` it reviews a real
  workspace (`--workspace <dir>`), with GitLab reads through your glab.

## Limits

- GitLab only (through glab). Local workspaces only (no SSH / WSL hosts).
- Symbols and imports cover TypeScript; HTML, SCSS, JSON and YAML show line counts and diffs.
  Workspace packages are read at the head commit only.
- Uncommitted changes are not part of the branch comparison.
- Threads written on an older version are placed by their line number and marked "outdated";
  GitLab's own mapping of outdated positions is not reproduced. A comment range stays inside one
  hunk; binary files take no line comments.
- The risk analysis sees only the diff and the context Spyhop sends, not the repository, so it can
  be wrong, and it uses your Claude account.
- The pop-out opens in the default browser (`open` on macOS, `xdg-open` on Linux, `start` on
  Windows); only macOS is tested.

## Contributing

Issues and pull requests are welcome. Keep changes small and covered by a test in `test/`, run
`orca plugin validate`, `orca plugin test` and `orca plugin check` before you open a pull request,
and use only made-up code and names in fixtures and screenshots.

## License

[MIT](LICENSE) © 2026 the orca-spyhop contributors (flock-community).
