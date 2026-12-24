#!/usr/bin/env node
// Headless check of the Spyhop panel outside Orca: serves the plugin folder on 127.0.0.1, runs the real
// worker (src/worker.ts) in this Node process behind a stand-in `orca` frame API, opens
// src/panel.html in headless Chromium (puppeteer), drives it, takes screenshots and compares the
// model's totals with `git diff --shortstat base...head`.
//
// Usage: node tools/render.mjs --demo | --workspace <dir> [--mr <iid>] [--label name] [--out dir] [--theme light|dark]
//          [--branch] [--focus-tests] [--puppeteer <node_modules dir with puppeteer>] [--shots overview,narrow,file,symbol,dark]
//          [--github] [--flow] [--review] [--select] [--risk mock|real|show] [--risk-out <file.json>] [--risk-file <path part>] [--risk-split] [--cache-from <dir>] [--plugin <dir>] [--resize] [--tags] [--popout] [--tab] [--panel-doc] [--ws-fail]
// --demo builds the made-up demo repository of tools/demo-repo.mjs in a temp folder and answers
// GitLab from its mock MR !42 (no network, no real workspaces listed); without it the stand-in host
// lists Orca's real workspaces (`orca worktree list`) and GitLab GETs go to glab.
// --demo --github: the same demo as GitHub PR #42 on a fictional github.example.com, answered by the
// mocked gh of test/github.ts (pending review, threads, submit, resolve all in memory).
// Read-only on GitLab: every glab call that is not a GET (and every draft_notes call) is answered by
// an in-memory fake here, so drafts, publish and resolve are exercised without touching a real MR.
// `--risk real` runs the real `claude -p` (sends the diff to Anthropic); `mock` answers locally.
// Opening files goes to a recorded fake of the Orca CLI (no tab opens). Needs Node >= 23 (runs .ts).
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const argv0 = process.argv.slice(2)
const pi = argv0.indexOf('--plugin')
const pluginDir = pi >= 0 ? path.resolve(argv0[pi + 1]) : path.resolve(here, '..')
const argv = process.argv.slice(2)
const opt = (n, d) => {
  const i = argv.indexOf(`--${n}`)
  return i >= 0 ? argv[i + 1] : d
}
const demoMode = argv.includes('--demo')
const { makeDemoRepo, demoGitlab, demoGithub, DEMO, DEMO_RISK } = await import(pathToFileURL(path.join(here, 'demo-repo.mjs')).href)
const githubMode = argv.includes('--github')
if (githubMode && !demoMode) throw new Error('--github needs --demo (a real GitHub workspace is not driven by the harness)')
const demo = demoMode
  ? makeDemoRepo(fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-demo-')) + '/bookshelf', { provider: githubMode ? 'github' : 'gitlab' })
  : null
const demoAnswer = demo ? demoGitlab(demo) : null
const wsPath = demo ? demo.root : path.resolve(opt('workspace', process.cwd()))
const theme = opt('theme', 'light')
const mr = opt('mr', null)
const label = opt('label', demo ? `demo-${githubMode ? 'gh-' : ''}${theme}` : mr ? `mr-${mr}` : path.basename(wsPath))
const outDir = path.resolve(opt('out', path.join(pluginDir, '.orca', 'shots')))
const shots = new Set(opt('shots', 'overview,narrow,file,symbol,dark').split(','))
const ppDir = opt('puppeteer', process.env.PUPPETEER_DIR ?? path.join(process.cwd(), 'node_modules'))
const puppeteer = createRequire(path.join(ppDir, 'x.js'))('puppeteer')
fs.mkdirSync(outDir, { recursive: true })

// ---------- the real worker behind a stand-in host ----------
const worker = await import(pathToFileURL(path.join(pluginDir, 'src', 'worker.ts')).href)
worker.deps.cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-harness-'))
// --cache-from <dir>: start from a copy of a real cache (models and risk results), never the original
if (argv0.includes('--cache-from'))
  fs.cpSync(path.resolve(argv0[argv0.indexOf('--cache-from') + 1]), worker.deps.cacheDir, { recursive: true })
const { makeRun } = await import(pathToFileURL(path.join(pluginDir, 'src', 'core', 'exec.ts')).href)
// ---------- GitLab writes never leave this process ----------
const realRun = makeRun()
const fake = { drafts: [], published: [], writes: [], nextId: 900001 }
// --github: a mocked gh answers everything GitHub (reads and the pending review's writes)
const ghMock = githubMode
  ? (await import(pathToFileURL(path.join(pluginDir, 'test', 'github.ts')).href)).mockGithub(realRun, demoGithub(demo).pr, {
      viewer: 'you',
      threads: demoGithub(demo).threads,
      issueComments: demoGithub(demo).issueComments
    })
  : null
worker.deps.ghHosts = new Set()
const fakeDrafts = () =>
  ghMock ? ghMock.state.comments.length + (ghMock.state.reviews.some((r) => r.state === 'PENDING' && r.body) ? 1 : 0) : fake.drafts.length
const fakeWrites = () =>
  ghMock
    ? ghMock
        .writes()
        .map((w) =>
          w.kind === 'rest'
            ? `${w.method} ${w.endpoint}${w.body?.event ? ` ${w.body.event}` : ''}`
            : `graphql ${w.op}${w.vars?.input?.path ? ` ${w.vars.input.path}${w.vars.input.subjectType === 'FILE' ? ' (file)' : ` ${w.vars.input.startSide ? `${w.vars.input.startSide}:${w.vars.input.startLine}-` : ''}${w.vars.input.side}:${w.vars.input.line}`}` : ''}`
        )
    : fake.writes.map(
        (w) =>
          `${w.method} ${w.endpoint.replace(/^projects\/[^/]+/, 'projects/…')}${w.body?.position ? ` ${w.body.position.position_type}:${w.body.position.old_path === w.body.position.new_path ? '' : w.body.position.old_path + '→'}${w.body.position.new_path} old=${w.body.position.old_line ?? '-'} new=${w.body.position.new_line ?? '-'}${w.body.position.line_range ? ' range' : ''}` : ''}`
      )
worker.deps.run = (cmd, args, cwd) => {
  if (ghMock && (cmd === 'gh' || (cmd === 'git' && args[0] === 'fetch'))) return ghMock.run(cmd, args, cwd)
  if (cmd === 'gh') throw new Error('harness: gh is only mocked with --demo --github')
  // the demo has no remote to fetch from: a fetch "succeeds" with nothing new
  if (demo && cmd === 'git' && args[0] === 'fetch') return ''
  if (cmd !== 'glab') return realRun(cmd, args, cwd)
  const endpoint = args[args.length - 1]
  const xi = args.indexOf('-X')
  const method = xi >= 0 ? args[xi + 1] : 'GET'
  const ii = args.indexOf('--input')
  const body = ii >= 0 ? JSON.parse(fs.readFileSync(args[ii + 1], 'utf8')) : null
  if (method === 'GET' && !endpoint.includes('/draft_notes')) {
    let out
    if (demo) {
      const a = demoAnswer(endpoint)
      if (a === undefined) throw new Error(`glab: 404 Not Found (${endpoint})`)
      out = JSON.stringify(a)
    } else out = realRun(cmd, args, cwd)
    if (/\/discussions\?/.test(endpoint) && fake.published.length) return JSON.stringify([...JSON.parse(out), ...fake.published])
    return out
  }
  fake.writes.push({ method, endpoint, body })
  if (method === 'GET') return JSON.stringify(fake.drafts)
  if (method === 'POST' && endpoint.endsWith('/draft_notes')) {
    const d = {
      id: fake.nextId++,
      note: body.note,
      position: body.position ?? null,
      discussion_id: body.in_reply_to_discussion_id ?? null,
      resolve_discussion: !!body.resolve_discussion
    }
    fake.drafts.push(d)
    return JSON.stringify(d)
  }
  const dm = /\/draft_notes\/(\d+)$/.exec(endpoint)
  if (dm && method === 'PUT') {
    const d = fake.drafts.find((x) => x.id === Number(dm[1]))
    Object.assign(d, { note: body.note })
    return JSON.stringify(d)
  }
  if (dm && method === 'DELETE') {
    fake.drafts = fake.drafts.filter((x) => x.id !== Number(dm[1]))
    return ''
  }
  if (endpoint.endsWith('/bulk_publish')) {
    for (const d of fake.drafts.filter((x) => !x.discussion_id))
      fake.published.push({
        id: `fa${d.id}`.padEnd(40, '0'),
        notes: [
          {
            id: d.id,
            body: d.note,
            author: { username: 'you', name: 'You' },
            created_at: new Date().toISOString(),
            resolvable: true,
            resolved: false,
            position: d.position
          }
        ]
      })
    fake.drafts = []
    return ''
  }
  if (/\/discussions\/[0-9a-f]+$/.test(endpoint) && method === 'PUT') return JSON.stringify({ id: endpoint.split('/').pop(), notes: [] })
  throw new Error(`harness: unexpected glab ${method} ${endpoint}`)
}
// ---------- opening files: a recorded fake of the Orca CLI ----------
const cliCalls = []
const popUrls = []
worker.deps.openUrl = (u) => popUrls.push(u)
worker.deps.orcaCli = {
  exe: '/fake/orca',
  run: (exe, args) => (cliCalls.push(args), JSON.stringify({ ok: true, result: { opened: true } }))
}
// ---------- claude: mocked unless --risk real ----------
const riskMode = opt('risk', null)
if (riskMode === 'mock') {
  worker.deps.claude = async (args, stdin) => {
    await new Promise((r) => setTimeout(r, 300))
    const asked = /## FILES TO RATE\n([\s\S]*?)\n\n## Diffs/
      .exec(stdin)[1]
      .split('\n')
      .map((l) => l.replace(/^- /, ''))
    const firstLine = (p) =>
      Number(new RegExp(`### FILE ${p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?\\n\\+(\\d+)\\|`).exec(stdin)?.[1] ?? 0)
    if (demo) {
      const files = asked.map((p) => ({ path: p, ...(DEMO_RISK.files[p] ?? { risk: 'low', findings: [] }) }))
      return JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0,
        structured_output: { summary: DEMO_RISK.summary, files }
      })
    }
    const files = asked.map((p, i) => ({
      path: p,
      risk: i % 5 === 0 ? 'high' : i % 3 === 0 ? 'medium' : 'low',
      findings: [
        {
          severity: i % 5 === 0 ? 'high' : i % 3 === 0 ? 'medium' : 'low',
          lines: firstLine(p) ? { start: firstLine(p), end: firstLine(p) + 2, side: 'new' } : null,
          title: `Mock finding in ${p.split('/').pop()}`,
          risk: 'The changed condition may break callers.',
          why: 'The condition changed.',
          check: 'Check the callers.',
          confidence: 'medium',
          kind: 'logic'
        }
      ]
    }))
    return JSON.stringify({
      type: 'result',
      subtype: 'success',
      is_error: false,
      total_cost_usd: 0,
      structured_output: { summary: 'Mock summary: the store and API changes carry the most risk.', files }
    })
  }
}
const handlers = new Map()
const storage = new Map()
const calls = []
let page = null
// Orca's real workspace list (read through the CLI; none in --demo), plus a focused bot chat home.
const botHome = path.join(os.homedir(), '.orca', 'bots', 'harness')
const listed = demo ? [] : JSON.parse(execFileSync('orca', ['worktree', 'list', '--json'], { encoding: 'utf8' })).result.worktrees
const rows = [
  ...listed.map((w) => ({
    id: w.id,
    kind: 'worktree',
    name: w.displayName,
    project: null,
    projectId: w.projectId,
    path: w.path,
    branch: (w.branch || '').replace(/^refs\/heads\//, '') || null,
    hostId: w.hostId ?? 'local',
    status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: w.lastActivityAt ?? null }
  })),
  {
    id: `bot::${botHome}`,
    kind: 'folder',
    name: 'chat-home',
    project: null,
    path: botHome,
    branch: null,
    hostId: null,
    status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: Date.now() }
  }
]
const wsId = rows.find((w) => w.path === wsPath)?.id ?? `harness::${wsPath}`
if (!rows.some((w) => w.id === wsId))
  rows.push({
    id: wsId,
    kind: 'worktree',
    name: path.basename(wsPath),
    path: wsPath,
    branch: demo ? DEMO.branch : null,
    hostId: 'local',
    status: demo ? { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: Date.now() - 60000 } : null
  })
const focusTests = argv.includes('--focus-tests')
let focused = `bot::${botHome}`
const branch = execFileSync('git', ['-C', wsPath, 'branch', '--show-current'], { encoding: 'utf8' }).trim()
const orcaWorker = {
  api: { major: 1, minor: 10 },
  panels: {
    handle: (name, fn) => (handlers.set(name, fn), { dispose() {} }),
    post: (event, payload) => page?.evaluate((e, p) => window.__post(e, p), event, payload).catch(() => {})
  },
  host: {
    call: async (method, params) => {
      calls.push({ method, params })
      if (method === 'workspace.readContext') {
        const w = rows.find((r) => r.id === focused)
        return { workspaceId: focused, branch: w?.branch ?? '', displayName: w?.name ?? '', terminals: [] }
      }
      if (method === 'workspace.list')
        return { workspaces: rows.map((r) => (params?.includeStatus ? r : { ...r, status: undefined })), truncated: false }
      if (method === 'editor.open') return { opened: true }
      if (method === 'workspace.open') return { opened: true }
      throw Object.assign(new Error(`not in harness: ${method}`), { code: 'unknown_method' })
    }
  },
  commands: { register: () => ({ dispose() {} }) },
  settings: { get: async () => '', set: async () => {}, onDidChange: () => ({ dispose() {} }) },
  storage: {
    get: async (k) => storage.get(k) ?? null,
    set: async (k, v) => void storage.set(k, v),
    delete: async (k) => void storage.delete(k),
    keys: async () => [...storage.keys()],
    onDidChange: () => ({ dispose() {} })
  },
  log: (m) => process.stderr.write(`[worker] ${m}\n`)
}
worker.default(orcaWorker)

// ---------- static server for plugin/ (local only) ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }
const server = http.createServer((req, res) => {
  const p = path.join(pluginDir, decodeURIComponent(new URL(req.url, 'http://x').pathname))
  if (!p.startsWith(pluginDir) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) {
    res.writeHead(404).end()
    return
  }
  res.writeHead(200, { 'content-type': MIME[path.extname(p)] ?? 'application/octet-stream' }).end(fs.readFileSync(p))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`

// Approximations of Orca's light and dark tokens, as the frame shell sets them.
const TOKENS = {
  light: {
    background: '#ffffff',
    foreground: '#0a0a0a',
    card: '#ffffff',
    'card-foreground': '#0a0a0a',
    muted: '#f4f4f5',
    'muted-foreground': '#71717a',
    border: '#e4e4e7',
    input: '#e4e4e7',
    ring: '#a1a1aa',
    primary: '#18181b',
    'primary-foreground': '#fafafa',
    accent: '#f4f4f5',
    radius: '6px'
  },
  dark: {
    background: '#0a0a0a',
    foreground: '#fafafa',
    card: '#141414',
    'card-foreground': '#fafafa',
    muted: '#262626',
    'muted-foreground': '#a1a1aa',
    border: '#2e2e2e',
    input: '#2e2e2e',
    ring: '#52525b',
    primary: '#fafafa',
    'primary-foreground': '#18181b',
    accent: '#262626',
    radius: '6px'
  }
}

const browser = await puppeteer.launch({ headless: true, args: ['--no-sandbox'] })
const result = { label, workspace: wsPath, branch, mr: mr ? Number(mr) : null, errors: [], external: [], shots: [] }
try {
  page = await browser.newPage()
  page.on('pageerror', (e) => result.errors.push(`pageerror: ${e.message}`))
  page.on('console', (m) => m.type() === 'error' && result.errors.push(`console: ${m.text()}`))
  page.on('request', (r) => {
    if (!r.url().startsWith(origin) && !r.url().startsWith('data:')) result.external.push(r.url())
  })
  let wsFails = argv.includes('--ws-fail') ? 2 : 0
  await page.exposeFunction('__bridge', async (name, input) => {
    if (name === 'mr.workspaces' && wsFails > 0) {
      wsFails--
      throw Object.assign(new Error('Request timed out after 20000 ms'), { code: 'timeout' })
    }
    const fn = handlers.get(name)
    if (!fn) throw new Error(`unknown_method ${name}`)
    return JSON.parse(
      JSON.stringify(
        await fn(input, { panel: { id: 'p1', surface: 'panel', contributionId: 'spyhop' }, signal: new AbortController().signal })
      )
    )
  })
  await page.exposeFunction('__storeGet', async (k) => storage.get(k) ?? null)
  await page.exposeFunction('__storeSet', async (k, v) => void storage.set(k, v))
  await page.evaluateOnNewDocument(
    (tokens, ctx) => {
      const listeners = {}
      window.__emit = (e, p) => (listeners[e] ?? []).forEach((f) => f(p))
      window.__post = (e, p) => (listeners['post:' + e] ?? []).forEach((f) => f(p))
      window.__setTheme = (mode) => {
        const root = document.documentElement
        root.classList.remove('light', 'dark')
        root.classList.add(mode)
        for (const [k, v] of Object.entries(tokens[mode])) root.style.setProperty(`--orca-${k}`, v)
        ;(listeners.theme ?? []).forEach((f) => f({ colorScheme: mode }))
      }
      document.addEventListener('DOMContentLoaded', () => window.__setTheme(ctx.theme))
      // localStorage is blocked in Orca's sandboxed frames; make any use fail loudly here too.
      Object.defineProperty(window, 'localStorage', {
        get() {
          throw new Error('localStorage used')
        }
      })
      Object.defineProperty(window, 'sessionStorage', {
        get() {
          throw new Error('sessionStorage used')
        }
      })
      window.orca = {
        api: { major: 1, minor: 10 },
        locale: 'en',
        on(event, fn) {
          ;(listeners[event] ??= []).push(fn)
          if (event === 'workspace.changed') setTimeout(() => fn({ context: ctx }), 0)
          return { dispose() {} }
        },
        plugin: {
          request: (name, input) => window.__bridge(name, input ?? null),
          on(event, fn) {
            ;(listeners['post:' + event] ??= []).push(fn)
            return { dispose() {} }
          }
        },
        storage: {
          get: (k) => window.__storeGet(k),
          set: (k, v) => window.__storeSet(k, v),
          delete: async () => {},
          keys: async () => [],
          onDidChange: () => ({ dispose() {} })
        },
        shell: { openExternal: async () => ({ opened: false, reason: 'cancelled' }) },
        ...(ctx.tabPointer
          ? {
              document: {
                get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: ctx.tabPointer } }),
                onDidChange: () => ({ dispose() {} })
              }
            }
          : ctx.panelDoc
            ? { document: { get: () => new Promise(() => {}), onDidChange: () => ({ dispose() {} }) } }
            : {})
      }
    },
    TOKENS,
    {
      workspaceId: `bot::${botHome}`,
      branch: '',
      displayName: 'chat-home',
      terminals: [],
      theme,
      panelDoc: argv.includes('--panel-doc'),
      tabPointer: argv.includes('--tab')
        ? JSON.stringify({ kind: 'spyhop', version: 1, workspaceId: wsId, mode: mr ? 'mr' : 'auto', mr: mr ? Number(mr) : null })
        : null
    }
  )
  const wait = (ms) => new Promise((r) => setTimeout(r, ms))
  const ready = async () => {
    await page.waitForFunction(() => window.__spyhop?.S.m || document.querySelector('#state .err'), { timeout: 120000 })
    await wait(250)
  }
  const shot = async (name) => {
    const p = path.join(outDir, `${label}-${name}.png`)
    await page.screenshot({ path: p })
    result.shots.push(p)
  }
  await page.setViewport({ width: 1440, height: 900 })
  // --tab: the editor's own entry; --panel-doc: the sidebar page with an orca.document that never answers (as Orca gives it)
  await page.goto(`${origin}/src/${argv.includes('--tab') ? 'tab' : 'panel'}.html`)
  if (argv.includes('--ws-fail')) {
    await page.waitForSelector('#retryBtn', { timeout: 30000 })
    result.wsFail = { box: await page.$eval('#state', (e) => e.innerText), label: await page.$eval('#wsLabel', (e) => e.textContent) }
    await shot('ws-fail')
    await page.click('#retryBtn')
  }
  // The bot chat is focused. The panel must pick a Git workspace by itself, never the bot home.
  await page.waitForFunction(() => window.__spyhop?.S.mrsKnown && (window.__spyhop.S.load || document.querySelector('#state .err')), {
    timeout: 120000
  })
  result.defaultPick = await page.evaluate(() => {
    const S = window.__spyhop.S
    const w = S.workspaces.find((x) => x.id === S.workspaceId)
    return {
      name: w?.name ?? null,
      branch: w?.branch ?? null,
      mr: w?.mr?.iid ?? null,
      listed: S.workspaces.length,
      withMr: S.workspaces.filter((x) => x.mr).length,
      botListed: S.workspaces.some((x) => x.path.includes('/.orca/bots/'))
    }
  })
  // Pick the target workspace in the picker, as a person would.
  await page.click('#wsBtn')
  await page.type('#wsQ', path.basename(wsPath))
  result.pickerShot = path.join(outDir, `${label}-picker.png`)
  await page.screenshot({ path: result.pickerShot })
  await page.evaluate((id) => [...document.querySelectorAll('#wsList [data-ws]')].find((b) => b.dataset.ws === id)?.click(), wsId)
  await page.waitForFunction(
    (id) => window.__spyhop.S.load?.workspace?.id === id || document.querySelector('#state .err'),
    { timeout: 120000 },
    wsId
  )
  result.pickedStored = storage.get('pickedWorkspace')?.id === wsId
  if (argv.includes('--branch')) {
    await page.select('#mode', 'branch')
    await page.waitForFunction(() => window.__spyhop?.S.m?.data.mode === 'branch' || document.querySelector('#state .err'), {
      timeout: 120000
    })
    await wait(250)
  } else if (mr && argv.includes('--tab')) {
    await page.waitForFunction(
      (n) => window.__spyhop?.S.m?.data.mr?.iid === n || document.querySelector('#state .err'),
      { timeout: 180000 },
      Number(mr)
    )
    await wait(250)
  } else if (mr) {
    // Drive the source controls as a person would: pick "MR number", type it, press Load.
    await page.select('#mode', 'mr')
    await page.type('#mrNum', String(mr))
    await page.click('#loadBtn')
    await page.waitForFunction(
      (n) => window.__spyhop?.S.m?.data.mr?.iid === n || document.querySelector('#state .err'),
      { timeout: 120000 },
      Number(mr)
    )
    await wait(250)
  } else await ready()
  if (focusTests) {
    const cur = () => page.evaluate(() => window.__spyhop.S.workspaceId)
    const other = rows.find((r) => r.id !== wsId && r.kind === 'worktree' && r.branch)
    const emit = async (id) => {
      focused = id
      await page.evaluate(
        (x) => window.__emit('workspace.changed', { context: { workspaceId: x, branch: '', displayName: '', terminals: [] } }),
        id
      )
      await wait(400)
    }
    await emit(`bot::${botHome}`)
    const afterBot = await cur()
    await emit(other.id)
    const afterGit = await cur()
    await page.waitForFunction(() => window.__spyhop.S.load || document.querySelector('#state .err'), { timeout: 120000 })
    await page.click('#pinBtn')
    await emit(wsId)
    const afterPinned = await cur()
    result.focus = {
      ignoresBot: afterBot === wsId,
      followsGit: afterGit === other.id,
      pinHolds: afterPinned === other.id,
      pinStored: storage.get('pinned') === true
    }
    await page.click('#pinBtn')
    await emit(wsId)
    result.focus.unpinFollows = (await cur()) === wsId
    await page.waitForFunction((id) => window.__spyhop.S.load?.workspace?.id === id, { timeout: 120000 }, wsId)
    await wait(250)
  }

  const err = await page.$eval('#state', (e) => e.innerText.trim())
  const info = await page.evaluate(() => {
    const S = window.__spyhop.S
    const d = S.m?.data
    return (
      d && {
        mrIid: d.mr?.iid ?? null,
        mode: d.mode,
        base: d.refs.base,
        head: d.refs.head,
        totals: d.totals,
        statCheck: d.statCheck,
        changedSymbols: d.files.reduce((s, f) => s + f.symbols.filter((x) => x.status !== 'unchanged').length, 0),
        edges: d.edges.length,
        unchangedDeps: d.external.length,
        unclassified: d.unclassified.length,
        domNodes: document.querySelectorAll('.node').length,
        domEdges: document.querySelectorAll('.edge').length,
        domSyms: document.querySelectorAll('.sym').length,
        header: document.querySelector('#totals').innerText,
        where: document.querySelector('#where').innerText,
        notes: document.querySelector('#notes').innerText,
        cached: S.load?.cached,
        ms: S.load?.ms
      }
    )
  })
  if (!info) throw new Error(`panel shows an error: ${err}`)
  Object.assign(result, info)
  const git = (...a) => execFileSync('git', ['-C', wsPath, ...a], { encoding: 'utf8' }).trim()
  result.gitShortstat = git('diff', '--shortstat', `${info.base}...${info.head}`)
  const m = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(result.gitShortstat)
  result.matchesGit =
    !!m && Number(m[1]) === info.totals.files && Number(m[2] ?? 0) === info.totals.add && Number(m[3] ?? 0) === info.totals.del

  if (shots.has('overview')) await shot('overview')
  // interactions: zoom with the wheel, pan by dragging, collapse a group, filter
  const t0 = await page.evaluate(() => window.__spyhop.state())
  await page.mouse.move(900, 500)
  await page.mouse.wheel({ deltaY: -300 })
  await wait(100)
  await page.mouse.move(900, 600)
  await page.mouse.down()
  await page.mouse.move(700, 500, { steps: 6 })
  await page.mouse.up()
  const t1 = await page.evaluate(() => window.__spyhop.state())
  result.zoomPan = t1.k > t0.k && t1.tx !== t0.tx
  const before = await page.$$eval('.node', (n) => n.length)
  await page.click('#collapseAll')
  const collapsedNodes = await page.$$eval('.node', (n) => n.length)
  await page.click('#expandAll')
  result.collapse = collapsedNodes === 0 && (await page.$$eval('.node', (n) => n.length)) === before
  await page.click('[data-tab="filters"]')
  await page.click('#showExt')
  result.filterExt = (await page.$$eval('.node.unchanged', (n) => n.length)) === 0
  await page.click('#showExt')
  await page.click('[data-tab="order"]')
  await page.click('#fit')

  // file drawer from the review order, then a symbol from the symbol list
  await page.click('ol.order li:nth-child(1)')
  await wait(250)
  result.fileDrawer = await page.evaluate(() => ({
    open: document.querySelector('#panel').classList.contains('open'),
    title: document.querySelector('#pTitle').innerText.split('\n')[0],
    diffRows: document.querySelectorAll('#pBody table.diff tr').length,
    openButton: document.querySelector('#pOpen').textContent
  }))
  await page.click('#pOpen')
  await wait(150)
  result.openFile = { msg: await page.$eval('#pMsg', (e) => e.textContent), cli: cliCalls.pop() ?? null }
  if (shots.has('file')) await shot('file')
  // the per-column rules list (Filters & stats)
  await page.click('#pClose')
  await page.click('[data-tab="filters"]')
  await page.$eval('#layoutRules', (e) => e.scrollIntoView())
  await wait(150)
  result.rulesRows = await page.$$eval('#layoutRules tr', (r) => r.length)
  await shot('rules')
  await page.click('[data-tab="order"]')
  await page.click('[data-tab="symbols"]')
  const symRows = await page.$$('#symList tr[data-sym]')
  result.symbolRows = symRows.length
  if (symRows.length) {
    // prefer a component or interface, the richest symbol views
    const idx = await page.$$eval('#symList tr[data-sym]', (rows) =>
      Math.max(
        0,
        rows.findIndex((r) => /component|interface/.test(r.innerText))
      )
    )
    await symRows[idx].click()
    await wait(250)
    result.symbolDrawer = await page.evaluate(() => ({
      h: document.querySelector('#pBody h3')?.innerText,
      diffRows: document.querySelectorAll('#symDiff table.diff tr').length,
      openButton: document.querySelector('#pOpen').textContent
    }))
    if (shots.has('symbol')) await shot('symbol')
  }
  // ---------- resizable lists and drawer ----------
  if (argv.includes('--resize')) {
    if (await page.$eval('#panel', (e) => e.classList.contains('open'))) await page.click('#pClose')
    await page.click('#fit')
    await wait(200)
    const R = {}
    const sideW = () => page.$eval('#side', (e) => Math.round(e.getBoundingClientRect().width))
    const drawerW = () => page.$eval('#panel', (e) => Math.round(e.getBoundingClientRect().width))
    const nodeX = () => page.$eval('#gNodes g.node rect', (e) => Math.round(e.getBoundingClientRect().x))
    const handle = (sel) =>
      page.$eval(sel, (e) => {
        const r = e.getBoundingClientRect()
        return { x: r.x + r.width / 2, y: r.y + r.height / 2, w: r.width }
      })
    const drag = async (sel, dx) => {
      const h = await handle(sel)
      await page.mouse.move(h.x, h.y)
      await page.mouse.down()
      await page.mouse.move(h.x + dx / 2, h.y, { steps: 4 })
      await page.mouse.move(h.x + dx, h.y, { steps: 4 })
      await page.mouse.up()
      await wait(150)
    }
    const w0 = await sideW()
    const x0 = await nodeX()
    R.handleHitWidth = (await handle('#sideHandle')).w
    R.cursor = await page.$eval('#sideHandle', (e) => getComputedStyle(e).cursor)
    await drag('#sideHandle', 120)
    R.sideDrag = {
      before: w0,
      after: await sideW(),
      mapShift: (await nodeX()) - x0,
      aria: await page.$eval('#sideHandle', (e) => e.getAttribute('aria-valuenow')),
      stored: storage.get('panelWidths')?.side ?? null
    }
    await drag('#sideHandle', 2000)
    R.sideMax = await sideW()
    await drag('#sideHandle', -2000)
    R.sideMin = await sideW()
    await page.click('#sideHandle', { count: 2 })
    await wait(150)
    R.sideReset = { width: await sideW(), stored: storage.get('panelWidths')?.side ?? null }
    await page.focus('#sideHandle')
    await page.keyboard.press('ArrowRight')
    await wait(50)
    R.sideKey = await sideW()
    await page.keyboard.press('Enter')
    // drawer
    const fid = await page.evaluate(() => window.__spyhop.S.m.files[0].id)
    await page.evaluate((id) => window.__spyhop.openFile(id), fid)
    await wait(400)
    const d0 = await drawerW()
    await drag('#panelHandle', -150)
    R.drawerDrag = { before: d0, after: await drawerW(), stored: storage.get('panelWidths')?.drawer ?? null }
    await drag('#panelHandle', 3000)
    R.drawerMin = await drawerW()
    await drag('#panelHandle', -3000)
    const mainW = await page.$eval('#main', (e) => e.clientWidth)
    R.drawerMax = { width: await drawerW(), mainW }
    await drag('#panelHandle', 500)
    const dragged = await drawerW()
    // the toolbar buttons are never under the drawer
    const hits = () =>
      page.$$eval('.toolbar button', (bs) =>
        bs.map((b) => {
          const r = b.getBoundingClientRect()
          const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
          return b.id + ':' + (e === b || b.contains(e))
        })
      )
    R.toolbarVisible = await hits()
    await shot('resize')
    await page.click('#pWide')
    await wait(200)
    const wide = await drawerW()
    await page.click('#pWide')
    await wait(200)
    R.wideToggle = { dragged, wide, restored: await drawerW() }
    await page.setViewport({ width: 900, height: 800 })
    await wait(250)
    R.toolbarVisibleAt900 = await hits()
    R.drawerAt900 = await drawerW()
    await page.setViewport({ width: 1440, height: 900 })
    await wait(200)
    // persistence: the same storage after a reload
    await drag('#panelHandle', -40)
    await page.click('#pClose')
    await drag('#sideHandle', 60)
    const want = { side: await sideW(), stored: storage.get('panelWidths') }
    await page.reload()
    await page.waitForFunction(() => window.__spyhop?.S.m, { timeout: 120000 })
    await wait(300)
    await page.evaluate((id) => window.__spyhop.openFile(id), fid)
    await wait(400)
    R.persisted = { want, side: await sideW(), drawer: await drawerW() }
    await page.click('#pClose')
    result.resize = R
  }

  // ---------- sticky selection ----------
  if (argv.includes('--select')) {
    await page.click('#pClose')
    await page.click('#fit')
    await wait(150)
    const sel = () => page.evaluate(() => window.__spyhop.S.selected)
    // nodes left of the drawer (it opens on the right when a node is clicked)
    const nodeAt = (i, notId) =>
      page.evaluate(
        (k, not) => {
          const pn = document.querySelector('#panel')
          const limit = pn.classList.contains('open')
            ? pn.getBoundingClientRect().left
            : document.querySelector('#graph').getBoundingClientRect().right
          const list = [...document.querySelectorAll('#gNodes g.node:not(.unchanged)')]
            .filter((g) => g.dataset.id !== not)
            .map((g) => ({ g, r: g.querySelector('rect').getBoundingClientRect() }))
            .filter((x) => x.r.x > 0 && x.r.x + 40 < limit && x.r.y > 60)
          const x = list[k]
          return x && { id: x.g.dataset.id, x: x.r.x + 30, y: x.r.y + 10 }
        },
        i,
        notId ?? null
      )
    await page.setViewport({ width: 1700, height: 900 })
    await page.click('#fit')
    await wait(150)
    const a = await nodeAt(0)
    await page.mouse.click(a.x, a.y)
    await wait(150)
    const b = (await nodeAt(0, a.id)) ?? (await page.click('#pClose'), await wait(200), await nodeAt(0, a.id))
    const s1 = await sel()
    const focusOk = await page.evaluate(
      () => document.querySelector('#graph').classList.contains('focusing') && !!document.querySelector('.node.sel.focus')
    )
    await page.mouse.click(b.x, b.y)
    await wait(100)
    const s2 = await sel()
    // hover another node and leave: back to the selected one
    await page.mouse.move(a.x, a.y)
    await wait(50)
    await page.mouse.move(5, 300)
    await wait(50)
    const afterHover = await page.evaluate((id) => !!document.querySelector(`.node.focus[data-id="${CSS.escape(id)}"]`), b.id)
    // a drag on the background keeps it
    // an empty spot of the canvas (not a node, the toolbar, the legend or the drawer)
    const emptySpot = () =>
      page.evaluate(() => {
        const r = document.querySelector('#graph').getBoundingClientRect()
        for (let y = r.y + 60; y < r.bottom - 60; y += 23)
          for (let x = r.x + 20; x < r.right - 20; x += 37) {
            const e = document.elementFromPoint(x, y)
            if (e && (e.id === 'graph' || (e.closest('#graph') && !e.closest('.node') && !e.closest('text')))) {
              const e2 = document.elementFromPoint(x - 80, y - 40)
              if (e2 && e2.closest('#graph')) return { x, y }
            }
          }
        return null
      })
    const bg = await emptySpot()
    await page.mouse.move(bg.x, bg.y)
    await page.mouse.down()
    await page.mouse.move(bg.x - 80, bg.y - 40, { steps: 5 })
    await page.mouse.up()
    await wait(50)
    const s3 = await sel()
    await page.mouse.wheel({ deltaY: 100 })
    const s3b = await sel()
    await page.click('[data-tab="filters"]')
    await page.click('#hideStories')
    const s3c = await sel()
    await page.click('#hideStories')
    await page.click('[data-tab="order"]')
    // a plain background click clears it
    const bg2 = await emptySpot()
    result.bgPoint = bg2 && {
      ...bg2,
      el: await page.evaluate((p) => {
        const e = document.elementFromPoint(p.x, p.y)
        return e.tagName + '.' + (e.getAttribute('class') ?? '') + '#' + e.id
      }, bg2),
      before: await sel()
    }
    await page.mouse.click(bg2.x, bg2.y)
    await wait(50)
    const s4 = await sel()
    await page.mouse.click(a.x, a.y)
    await wait(100)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    const s5 = await sel()
    result.selection = {
      click: s1 === a.id,
      focusOk,
      clickOther: s2 === b.id,
      hoverReturns: afterHover,
      dragKeeps: s3 === b.id,
      zoomKeeps: s3b === b.id,
      filterKeeps: s3c === b.id,
      backgroundClears: s4 === null,
      escapeClears: s5 === null
    }
    await page.mouse.click(a.x, a.y)
    await wait(150)
    await shot('selected')
    await page.setViewport({ width: 1440, height: 900 })
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
  }

  // ---------- review comments (fake GitLab writes) ----------
  if (argv.includes('--review')) {
    await page.waitForFunction(() => window.__spyhop.S.review || window.__spyhop.S.reviewError, { timeout: 60000 })
    result.review = await page.evaluate(() => ({
      threads: window.__spyhop.S.review?.discussions.length ?? null,
      error: window.__spyhop.S.reviewError,
      badges: document.querySelectorAll('.n-cm').length
    }))
    // a changed file with added lines, opened from the review order
    const target = await page.evaluate(() => {
      const S = window.__spyhop.S
      const f =
        [...S.m.files]
          .sort((a, b) => a.order - b.order)
          .find(
            (x) =>
              (x.hunks ?? []).some((h) => h.lines.some((l) => l[0] === '+')) &&
              (x.hunks ?? []).some((h) => h.lines.some((l) => l[0] === '-'))
          ) ?? S.m.files.find((x) => (x.hunks ?? []).some((h) => h.lines.some((l) => l[0] === '+')))
      return f.id
    })
    await page.evaluate((id) => {
      window.__spyhop.select(id)
      window.__spyhop.openFile(id)
    }, target)
    await wait(200)
    // click the new line number of the first added line, shift-click two lines further
    await page.click('#pBody table.diff tr.a td.ln-new')
    const third = await page.$$('#pBody table.diff tr.a td.ln-new')
    if (third[2]) {
      await page.keyboard.down('Shift')
      await third[2].click()
      await page.keyboard.up('Shift')
    }
    result.rangeSelected = await page.$$eval('#pBody tr.lsel', (r) => r.length)
    await page.type(
      '[data-composer] textarea',
      'Do we migrate stored books that still have **`author`**?\n\n- saved reading lists\n- shared links'
    )
    await page.click('[data-cm-tab="preview"]')
    await wait(100)
    result.mdPreview = await page.$eval('[data-cm-preview]', (e) => e.innerHTML)
    await shot('composer')
    await page.click('[data-cm-tab="write"]')
    await page.click('[data-cm-save]')
    await page.waitForFunction(() => document.querySelector('#pBody .draft'), { timeout: 30000 })
    // a removed line (old side) and a whole-file comment
    const del = await page.$('#pBody table.diff tr.d td.lo')
    if (del) {
      await del.click()
      await page.type('[data-composer] textarea', 'Was this removed on purpose?')
      await page.click('[data-cm-save]')
      await page.waitForFunction(() => document.querySelectorAll('#pBody .draft').length >= 2, { timeout: 30000 })
    }
    await page.click('#pComment')
    await page.type('[data-composer] textarea', 'Please add a migration note for author → authors.')
    await page.click('[data-cm-save]')
    await wait(800)
    await shot('drafts')
    // side by side with the same drafts
    await page.click('#vSplit')
    await wait(200)
    result.split = await page.evaluate(() => ({
      rows: document.querySelectorAll('#pBody table.diff.split tr.sp').length,
      fillers: document.querySelectorAll('#pBody td.fill').length,
      words: document.querySelectorAll('#pBody mark.wd').length,
      drafts: document.querySelectorAll('#pBody .draft').length,
      wide: document.querySelector('#panel').classList.contains('wide')
    }))
    await shot('split')
    const ln = await page.$('#pBody table.diff.split td.ln-new[data-side="r"]')
    if (ln) {
      await ln.click()
      result.splitComposer = !!(await page.$('#pBody [data-composer]'))
      await page.click('[data-cm-cancel]')
    }
    await page.click('#vUnified')
    await page.click('#pWide')
    result.viewStored = storage.get('diffView')
    // general comment from the Review tab, then edit and delete a draft
    await page.click('#reviewBtn')
    await page.click('#generalBtn')
    await page.type('[data-page="review"] [data-composer] textarea', 'Harness general comment.')
    const before = await page.$$eval('#draftList .draft', (d) => d.length)
    await page.click('[data-page="review"] [data-cm-save]')
    // wait for this save to land (the list may already hold three drafts)
    await page.waitForFunction(
      (n) => document.querySelectorAll('#draftList .draft').length > n && !document.querySelector('[data-page="review"] [data-composer]'),
      { timeout: 30000 },
      before
    )
    // the list may be scrolled to the selected row: bring the first Edit out from under the sticky tabs
    await page.$eval('#draftList [data-edit-draft]', (b) => b.scrollIntoView({ block: 'center' }))
    const firstEdit = await page.$('#draftList [data-edit-draft]')
    await firstEdit.click()
    await page.$eval('[data-page="review"] [data-composer] textarea', (t) => (t.value = ''))
    await page.type('[data-page="review"] [data-composer] textarea', 'Do we migrate stored books that still have author? (edited)')
    await page.click('[data-page="review"] [data-cm-save]')
    await wait(800)
    await page.click('#draftList [data-del-draft]')
    await page.waitForSelector('#modal:not([hidden])')
    await page.click('#modalOk')
    await wait(800)
    result.draftsBeforeSubmit = fakeDrafts()
    result.submitLabel = await page.$eval('#submitReview', (e) => e.textContent)
    await shot('review-tab')
    await page.click('#submitReview')
    await page.waitForSelector('#modal:not([hidden])')
    await wait(150)
    result.confirmText = await page.$eval('#modalBody', (e) => e.innerText.slice(0, 600))
    await shot('confirm-publish')
    await page.click('#modalOk')
    await wait(1200)
    result.published = {
      reviewMsg: await page.$eval('#reviewMsg', (e) => e.innerText),
      drafts: fakeDrafts(),
      fakePublished: ghMock ? ghMock.state.submitted.length : fake.published.length
    }
    // resolve a thread (fake PUT) when there is one
    const res = await page.$('[data-resolve]')
    if (res) {
      await res.evaluate((b) => b.scrollIntoView({ block: 'center' }))
      await res.click()
      await page.waitForSelector('#modal:not([hidden])')
      result.resolveConfirm = await page.$eval('#modalBody', (e) => e.innerText.split('\n')[0])
      await page.click('#modalOk')
      await wait(800)
      result.resolveMsg = await page.$eval('#reviewMsg', (e) => e.innerText)
    }
    await page.click('#pClose')
    result.writes = fakeWrites()
    await page.click('[data-tab="order"]')
  }

  // ---------- AI risk analysis ----------
  if (riskMode) {
    if (await page.$eval('#panel', (e) => e.classList.contains('open'))) await page.click('#pClose')
    await wait(200)
    result.riskBtnHit = await page.evaluate(() => {
      const r = document.querySelector('#riskBtn').getBoundingClientRect()
      const e = document.elementFromPoint(r.x + r.width / 2, r.y + r.height / 2)
      return e?.id || e?.className || e?.tagName
    })
    await page.click('#riskBtn')
    if (riskMode === 'show') await page.waitForFunction(() => window.__spyhop.S.risk, { timeout: 60000 })
    result.riskDebug = await page.evaluate(() => {
      const b = document.querySelector('#riskRun')
      const r = b.getBoundingClientRect()
      return {
        r: [r.x, r.y, r.width, r.height],
        pageHidden: b.closest('.tabpage').hidden,
        side: document.querySelector('#app').className,
        modal: document.querySelector('#modal').hidden
      }
    })
    const t0 = Date.now()
    if (riskMode !== 'show') {
      await page.waitForFunction(() => !document.querySelector('#riskRun').disabled, { timeout: 30000 })
      await page.click('#riskRun')
      await page.waitForSelector('#modal:not([hidden])')
      await wait(150)
      result.riskConfirm = await page.$eval('#modalBody', (e) => e.innerText.slice(0, 800))
      await shot('risk-confirm')
      await page.click('#modalOk')
    }
    await page.waitForFunction(() => window.__spyhop.S.riskRunning, { timeout: 30000 }).catch(() => {})
    await wait(1500)
    await shot('risk-progress')
    await page.waitForFunction(() => window.__spyhop.S.risk || (window.__spyhop.S.riskError && !window.__spyhop.S.riskRunning), {
      timeout: 30 * 60 * 1000
    })
    result.riskSeconds = Math.round((Date.now() - t0) / 1000)
    const r = await page.evaluate(() => ({ risk: window.__spyhop.S.risk, error: window.__spyhop.S.riskError }))
    result.riskError = r.error
    if (r.risk) {
      result.risk = {
        model: r.risk.model,
        ms: r.risk.ms,
        chunks: r.risk.chunks,
        costUsd: r.risk.costUsd,
        skipped: r.risk.skipped.length,
        failed: r.risk.failed,
        summary: r.risk.summary,
        files: r.risk.files.map(
          (f) =>
            `${f.risk.toUpperCase().padEnd(6)} ${f.path} — ${(f.findings ?? f.reasons ?? []).map((x) => (x.title ? `[${x.severity}] ${x.title}${x.lines ? ` (${x.lines.side === 'old' ? 'old ' : ''}L${x.lines.start}-${x.lines.end})` : ''}: ${x.risk} Check: ${x.check}` : x.text)).join(' | ')}`
        )
      }
      const ro = opt('risk-out', null)
      if (ro) fs.writeFileSync(ro, JSON.stringify(r.risk, null, 1))
      await page.click('#fit')
      await wait(200)
      await shot('risk-map')
      // a high (or medium) file's drawer with its reasons and markers, then "Make comment"
      const want = opt('risk-file', null)
      const hot =
        (want && r.risk.files.find((f) => f.path.includes(want))) ||
        r.risk.files.find((f) => f.risk === 'high' && (f.findings ?? f.reasons ?? []).some((x) => x.lines?.start || x.lines?.length)) ||
        r.risk.files.find((f) => f.risk !== 'low') ||
        r.risk.files[0]
      const id = await page.evaluate((p) => window.__spyhop.S.m.files.find((f) => f.path === p)?.id, hot.path)
      await page.evaluate((x) => {
        window.__spyhop.select(x)
        window.__spyhop.openFile(x)
      }, id)
      await wait(250)
      result.riskDrawer = await page.evaluate(() => ({
        file: document.querySelector('#pTitle b')?.textContent,
        box: !!document.querySelector('#pBody .risk-box'),
        markers: document.querySelectorAll('#pBody .risk-mark, #pBody td.risk-mark').length,
        notes: document.querySelectorAll('#pBody .risk-note, #pBody .finding').length,
        texts: [...document.querySelectorAll('#pBody .risk-note, #pBody .finding')].map((e) =>
          e.innerText.replace(/\s+/g, ' ').slice(0, 160)
        )
      }))
      await shot('risk-file')
      if (argv.includes('--risk-split')) {
        await page.click('#vSplit')
        await wait(300)
        const firstBox = await page.$('#pBody .risk-note, #pBody .finding')
        if (firstBox) await firstBox.evaluate((e) => e.scrollIntoView({ block: 'center' }))
        await wait(200)
        await shot('risk-file-split')
        await page.click('#vUnified')
      }
      if (argv.includes('--review')) {
        await page.click('#pBody [data-risk-comment]')
        await wait(200)
        result.riskComment = await page.$eval('[data-composer] textarea', (t) => t.value).catch(() => null)
        await shot('risk-comment')
        await page.click('[data-cm-cancel]')
      }
      await page.click('#onlyRisk')
      await wait(200)
      result.onlyRiskNodes = await page.$$eval('.node', (n) => n.length)
      await page.click('#pClose')
      await page.click('#fit')
      await wait(200)
      await shot('risk-only')
      await page.click('#onlyRisk')
    }
  }

  // ---------- change kinds and the selected list row ----------
  if (argv.includes('--tags')) {
    if (await page.$eval('#modal', (e) => !e.hidden)) await page.click('#modalCancel')
    if (await page.$eval('#panel', (e) => e.classList.contains('open'))) await page.click('#pClose')
    if (await page.$eval('#onlyRisk', (e) => e.checked)) await page.click('#onlyRisk')
    const G = {}
    // centre the target first: a sticky header can cover an element scrolled to the top
    const clickC = async (sel) => {
      await page.$eval(sel, (e) => e.scrollIntoView({ block: 'center' }))
      await page.click(sel)
    }
    G.aiTags = await page.evaluate(() =>
      window.__spyhop.S.m.files.reduce((n, f) => n + f.tagsEff.blocks.flatMap((b) => b.tags).filter((t) => t.source === 'ai').length, 0)
    )
    G.counts = await page.evaluate(() => {
      const S = window.__spyhop.S
      const files = {}
      for (const f of S.m.files)
        for (const t of new Set([...f.tagsEff.fileTags, ...f.tagsEff.blocks.flatMap((b) => b.tags)].map((x) => x.tag)))
          files[t] = (files[t] ?? 0) + 1
      return files
    })
    G.pills = await page.$$eval('.tpill', (p) => p.length)
    G.groupTitles = await page.$$eval('.g-title', (t) =>
      t
        .map((x) => x.textContent)
        .filter((x) => /API|LOGIC|FMT/.test(x))
        .slice(0, 4)
    )
    await page.click('[data-tab="filters"]')
    await wait(150)
    G.filterRows = await page.$$eval('#tagFilters tr', (r) => r.length)
    const nodes = () => page.$$eval('#gNodes g.node:not(.unchanged)', (n) => n.length)
    const all = await nodes()
    await clickC('[data-tagmode="only"][data-tagid="api"]')
    await wait(200)
    G.onlyApi = { nodes: await nodes(), of: all, stored: storage.get('tagFilter') }
    await clickC('[data-tagmode="all"][data-tagid="api"]')
    await clickC('[data-tagmode="hide"][data-tagid="tests"]')
    await wait(200)
    G.hideTests = await nodes()
    await clickC('[data-tagmode="all"][data-tagid="tests"]')
    // bulk: Hide all hides every file; one kind back; All resets; the status header likewise
    await clickC('#tagFilters [data-bulk="none"]')
    await wait(150)
    const bulk = {
      hideAll: await nodes(),
      state: await page.$eval('#tagFilters .bulk-mixed', (e) => e.textContent),
      stored: storage.get('tagFilter')?.hide?.length
    }
    await clickC('[data-tagmode="all"][data-tagid="api"]')
    await wait(150)
    bulk.apiBack = await nodes()
    bulk.apiFiles = G.counts.api ?? 0
    bulk.mixed = await page.$eval('#tagFilters .bulk-mixed', (e) => e.textContent)
    await shot('bulk-mixed')
    await clickC('#tagFilters [data-bulk="all"]')
    await wait(150)
    bulk.reset = await nodes()
    await clickC('#statusFilters [data-bulk="none"]')
    await wait(150)
    bulk.statusNone = await nodes()
    bulk.statusStored = storage.get('statusFilter')
    await clickC('#statusFilters [data-bulk="all"]')
    await wait(150)
    bulk.statusAll = await nodes()
    G.bulk = bulk
    await page.$eval('#tagFilters', (e) => e.scrollIntoView())
    await shot('tag-filters')
    // a file with api and logic chips, unified then split
    const pick = await page.evaluate(
      (want) => {
        const S = window.__spyhop.S
        if (want && S.m.files.some((f) => f.path === want)) return S.m.files.find((f) => f.path === want).id
        const score = (f) => new Set(f.tagsEff.blocks.flatMap((b) => b.tags.map((t) => t.tag))).size
        return [...S.m.files]
          .filter((f) => !f.test)
          .sort((a, b) => score(b) - score(a) || b.tagsEff.blocks.length - a.tagsEff.blocks.length)[0].id
      },
      opt('tags-file', demo ? 'libs/bookshelf/store/src/lib/reading-list.store.ts' : null)
    )
    await page.evaluate((id) => {
      window.__spyhop.select(id)
      window.__spyhop.openFile(id)
    }, pick)
    await wait(300)
    G.diff = await page.evaluate(() => ({
      file: document.querySelector('#pTitle b')?.textContent,
      chips: [...document.querySelectorAll('#pBody .tchips .tchip')].map((c) => c.textContent),
      gutter: document.querySelectorAll('#pBody td.sg.tg').length
    }))
    const chip = await page.$('#pBody .tchips')
    if (chip) {
      await chip.click()
      G.why = await page.$eval('#pMsg', (e) => e.textContent.slice(0, 300))
    }
    await shot('tags-unified')
    await page.click('#vSplit')
    await wait(200)
    G.split = await page.evaluate(() => ({
      chips: document.querySelectorAll('#pBody table.split .tchip').length,
      bars: document.querySelectorAll('#pBody td.mid.tg').length
    }))
    await shot('tags-split')
    await page.click('#vUnified')
    if (await page.$eval('#panel', (e) => e.classList.contains('wide'))) await page.click('#pWide')
    // hide formatting: a formatting-only hunk folds, "show anyway" opens it
    const fmt = await page.evaluate(() => {
      const S = window.__spyhop.S
      // a file with a hunk whose every block is formatting-only
      return (
        S.m.files.find((f) => {
          const byH = new Map()
          for (const b of f.tagsEff.blocks) byH.set(b.h, [...(byH.get(b.h) ?? []), b])
          return [...byH.values()].some((bs) => bs.every((b) => b.tags.some((t) => t.tag === 'formatting')))
        })?.id ?? null
      )
    })
    if (fmt) {
      await clickC('[data-tagmode="hide"][data-tagid="formatting"]')
      await page.evaluate((id) => {
        window.__spyhop.select(id)
        window.__spyhop.openFile(id)
      }, fmt)
      await wait(300)
      G.folded = await page.$$eval('#pBody tr.hcoll', (r) => r.length)
      await shot('tags-folded')
      const show = await page.$('#pBody [data-show-hunk]')
      if (show) {
        await show.click()
        await wait(150)
        G.afterShow = await page.$$eval('#pBody tr.hcoll', (r) => r.length)
      }
      await clickC('[data-tagmode="all"][data-tagid="formatting"]')
    }
    // the tag filter is remembered across a reload
    await clickC('[data-tagmode="hide"][data-tagid="generated"]')
    await page.reload()
    await page.waitForFunction(() => window.__spyhop?.S.m, { timeout: 120000 })
    await wait(300)
    G.persisted = await page.evaluate(() => [...window.__spyhop.S.filt.tagHide])
    await page.click('[data-tab="filters"]')
    await clickC('[data-tagmode="all"][data-tagid="generated"]')
    // the selected entry in the lists follows the map, both ways
    await page.click('[data-tab="order"]')
    await page.click('#fit')
    await wait(200)
    const L = {}
    const nLi = await page.$$eval('ol.order li', (l) => l.length)
    const pickN = Math.min(3, nLi)
    const third = await page.$eval(`ol.order li:nth-child(${pickN})`, (li) => li.dataset.id)
    await page.click(`ol.order li:nth-child(${pickN})`)
    await wait(200)
    L.listToMap = await page.evaluate(
      (id) => window.__spyhop.S.selected === id && !!document.querySelector(`#gNodes g.node.sel[data-id="${id}"]`),
      third
    )
    L.aria = await page.$eval('ol.order li.sel', (li) => [li.getAttribute('aria-selected'), li.getAttribute('aria-current')])
    L.style = await page.$eval('ol.order li.sel', (li) => {
      const c = getComputedStyle(li)
      return { border: c.borderLeftWidth + ' ' + c.borderLeftColor, bg: c.backgroundColor, weight: c.fontWeight }
    })
    const hov = pickN === 1 ? 2 : 1
    if (nLi > 1) {
      await page.hover(`ol.order li:nth-child(${hov})`)
      L.hoverBg = await page.$eval(`ol.order li:nth-child(${hov})`, (li) => getComputedStyle(li).backgroundColor)
    }
    await shot('list-selected-light')
    await page.evaluate(() => window.__setTheme('dark'))
    await wait(150)
    await shot('list-selected-dark')
    await page.evaluate((t) => window.__setTheme(t), theme)
    await page.click('#pClose')
    // a node click selects its list entry and scrolls it into view
    const last = await page.$eval('ol.order li:last-child', (li) => li.dataset.id)
    await page.$eval('#side', (e) => (e.scrollTop = 0))
    await page.evaluate((id) => {
      const g = document.querySelector(`#gNodes g.node[data-id="${id}"]`)
      g?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }, last)
    await wait(250)
    L.mapToList = await page.evaluate((id) => {
      const li = document.querySelector(`ol.order li[data-id="${id}"]`)
      const r = li.getBoundingClientRect()
      const side = document.querySelector('#side').getBoundingClientRect()
      return (
        li.classList.contains('sel') && li.getAttribute('aria-selected') === 'true' && r.top >= side.top - 1 && r.bottom <= side.bottom + 1
      )
    }, last)
    await page.click('#pClose')
    await page.keyboard.press('Escape')
    await wait(100)
    L.escapeClears = await page.$$eval('ol.order li.sel, ol.order li[aria-selected]', (x) => x.length === 0)
    G.list = L
    result.tags = G
  }

  // --flow: the Flow tab (alpha): the diff chain, a selected function, the whole app; light and dark
  if (argv.includes('--flow')) {
    const F = {}
    // room for the graph: no diff drawer, no lists
    await page.evaluate(() => {
      if (document.querySelector('#panel')?.classList.contains('open')) document.querySelector('#pClose')?.click()
      if (!document.querySelector('#app')?.classList.contains('side-closed')) document.querySelector('#sideBtn')?.click()
    })
    await wait(200)
    const t0 = Date.now()
    await page.click('#vFlow')
    await page.waitForFunction(
      () => {
        const d = window.__spyhop.flow?.()
        return (d?.M && d?.L) || document.querySelector('#flState .err')
      },
      { timeout: 240000 }
    )
    await wait(300)
    F.err = await page.$eval('#flState', (e) => (e.querySelector('.err') ? e.innerText.trim() : ''))
    F.firstShowMs = Date.now() - t0
    const stats = () =>
      page.evaluate(() => {
        const d = window.__spyhop.flow()
        const M = d.M
        const name = (i) => (M.nodes[i].c ? `${M.nodes[i].c}.` : '') + M.nodes[i].n
        return {
          view: d.st.view,
          rows: d.L.rows.length,
          arrows: d.L.edges.length,
          functions: M.nodes.length,
          changed: M.changed.map(name),
          built: M.meta.built,
          timings: M.meta.timings,
          counts: {
            edgesPerKind: M.meta.counts?.edgesPerKind,
            scopedFiles: M.meta.counts?.scopedFiles,
            programFiles: M.meta.counts?.programFiles
          },
          drawn: d.L.rows.filter((r) => r.id.startsWith('n:')).map((r) => name(Number(r.id.slice(2)))),
          stat: document.querySelector('#flStat')?.textContent ?? '',
          notice: document.querySelector('.fl-notice')?.textContent.trim() ?? '',
          alphaTab: document.querySelector('#vFlow')?.textContent.trim() ?? ''
        }
      })
    F.chain = await stats()
    await shot('flow-chain')
    // select the changed service method: callers and callees light up, the side panel shows it
    const target = await page.evaluate(() => {
      const d = window.__spyhop.flow()
      const M = d.M
      const i = M.nodes.findIndex((n) => n.c === 'RatingService' && n.n === 'rate')
      return i >= 0 ? i : M.changed[0]
    })
    await page.evaluate((i) => window.__spyhop.flow().focusFn(i), target)
    await wait(300)
    F.selected = await page.evaluate(() => ({
      title: document.querySelector('#flSide h2')?.textContent ?? '',
      lit: document.querySelectorAll('#flVp .fl-n.fl-hl').length,
      buttons: [...document.querySelectorAll('#flSide button')].map((b) => b.textContent.trim()).slice(0, 6),
      diff: !!document.querySelector('#flSide pre.fl-diff')
    }))
    await shot('flow-selected')
    // Make comment: the drawer opens on the function's changed lines with a draft composer
    if (F.selected.buttons.some((b) => /Make comment/.test(b))) {
      await page.evaluate(() => [...document.querySelectorAll('#flSide button')].find((b) => /Make comment/.test(b.textContent))?.click())
      await wait(400)
      F.comment = await page.evaluate(() => ({
        drawer: document.querySelector('#panel')?.classList.contains('open') ?? false,
        label: document.querySelector('[data-composer]')?.textContent.trim().slice(0, 120) ?? ''
      }))
      await page.evaluate(() => document.querySelector('#pClose')?.click())
      await wait(200)
    }
    // the whole app
    await page.evaluate(() => window.__spyhop.flow().select(null))
    await page.click('#flAll')
    await wait(400)
    F.all = await stats()
    await shot('flow-all')
    // dark
    await page.evaluate(() => window.__setTheme('dark'))
    await wait(250)
    await shot('flow-all-dark')
    await page.click('#flChain')
    await wait(300)
    await shot('flow-chain-dark')
    await page.evaluate((i) => window.__spyhop.flow().focusFn(i), target)
    await wait(300)
    await shot('flow-selected-dark')
    await page.evaluate((t) => window.__setTheme(t), theme)
    // the sidebar's width: the side panel goes under the graph
    await page.setViewport({ width: 460, height: 900 })
    await wait(300)
    await page.evaluate(() => window.__spyhop.flow().fitTo(['root']))
    await shot('flow-narrow')
    F.narrow = await page.evaluate(() => ({
      sideBelow:
        document.querySelector('#flSide').getBoundingClientRect().top > document.querySelector('.fl-stage').getBoundingClientRect().top + 50
    }))
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluate(() => window.__spyhop.flow().select(null))
    result.flow = F
  }
  if (argv.includes('--panel-doc'))
    result.panelDoc = await page.evaluate(() => ({
      surface: document.documentElement.dataset.surface ?? 'panel',
      workspaces: window.__spyhop.S.workspaces.length,
      mr: window.__spyhop.S.m?.data.mr?.iid ?? null
    }))
  // ---------- editor tab (the page as a custom editor of a .spyhop pointer) ----------
  if (argv.includes('--tab')) {
    result.tab = await page.evaluate(() => ({
      surface: document.documentElement.dataset.surface,
      pinHidden: document.querySelector('#pinBtn').hidden,
      mr: window.__spyhop.S.m?.data.mr?.iid ?? null,
      ws: window.__spyhop.S.workspaceId,
      pinned: window.__spyhop.S.pinned
    }))
    result.tabStoredPin = storage.get('pinned') ?? null
    await page.setViewport({ width: 1800, height: 1000 })
    if (await page.$eval('#panel', (e) => e.classList.contains('open'))) await page.click('#pClose')
    await page.keyboard.press('Escape')
    await page.click('#fit')
    await wait(200)
    await shot('tab')
    await page.setViewport({ width: 1440, height: 900 })
  }

  // ---------- pop out: the same view from the worker's 127.0.0.1 server in another page ----------
  if (argv.includes('--popout')) {
    if (await page.$eval('#panel', (e) => e.classList.contains('open'))) await page.click('#pClose')
    if (argv.includes('--dark-pop')) {
      await page.evaluate(() => window.__setTheme('dark'))
      await wait(150)
    }
    await page.click('#popBtn')
    await page.waitForFunction(() => document.querySelector('#popUrl') || /Could not/.test(document.querySelector('#popMsg').textContent), {
      timeout: 20000
    })
    await shot('popout-button')
    const P = { url: popUrls[popUrls.length - 1] ?? null, link: await page.$eval('#popUrl', (e) => e.value).catch(() => null) }
    const pop = await browser.newPage()
    const popOrigin = new URL(P.url).origin
    P.foreign = []
    P.errors = []
    pop.on('request', (r) => {
      if (!r.url().startsWith(popOrigin) && !r.url().startsWith('data:')) P.foreign.push(r.url())
    })
    pop.on('pageerror', (e) => P.errors.push(e.message))
    await pop.setViewport({ width: 1600, height: 950 })
    await pop.goto(P.url)
    await pop.waitForFunction(() => window.__spyhop?.S.m || document.querySelector('#state .err'), { timeout: 180000 })
    await wait(800)
    P.state = await pop.evaluate(() => ({
      surface: document.documentElement.dataset.surface,
      mr: window.__spyhop.S.m?.data.mr?.iid ?? null,
      files: window.__spyhop.S.m?.files.length,
      popBtnHidden: document.querySelector('#popBtn').hidden,
      mode: document.documentElement.dataset.mode,
      orcaBg: getComputedStyle(document.documentElement).getPropertyValue('--orca-background').trim()
    }))
    await pop.screenshot({ path: path.join(outDir, `${label}-popout.png`) })
    result.shots.push(path.join(outDir, `${label}-popout.png`))
    // the same features: open a file, write a draft (fake GitLab), the confirmation before publishing
    const fid = await pop.evaluate(
      () => window.__spyhop.S.m.files.find((f) => (f.hunks ?? []).some((h) => h.lines.some((l) => l[0] === '+')))?.id
    )
    await pop.evaluate((id) => {
      window.__spyhop.select(id)
      window.__spyhop.openFile(id)
    }, fid)
    await wait(300)
    const ln = await pop.$('#pBody table.diff tr.a td.ln-new')
    if (ln && P.state.mr) {
      await ln.click()
      await pop.type('[data-composer] textarea', 'Draft from the popped-out window.')
      await pop.click('[data-cm-save]')
      await pop.waitForFunction(() => document.querySelector('#pBody .draft'), { timeout: 30000 })
      await pop.click('#reviewBtn')
      await pop.click('#submitReview')
      await pop.waitForSelector('#modal:not([hidden])')
      await wait(200)
      P.confirm = await pop.$eval('#modalBody', (e) => e.innerText.slice(0, 200))
      await pop.screenshot({ path: path.join(outDir, `${label}-popout-confirm.png`) })
      result.shots.push(path.join(outDir, `${label}-popout-confirm.png`))
      await pop.click('#modalCancel')
    }
    // the theme captured at pop-out time, with the light / dark toggle
    await pop.click('#themeBtn')
    await wait(150)
    P.toggled = await pop.evaluate(() => document.documentElement.dataset.mode)
    await pop.screenshot({ path: path.join(outDir, `${label}-popout-toggled.png`) })
    result.shots.push(path.join(outDir, `${label}-popout-toggled.png`))
    await pop.close()
    result.popout = P
  }

  if (shots.has('dark')) {
    await page.click('#pClose')
    await page.evaluate(() => window.__setTheme('dark'))
    await wait(150)
    result.darkFollows = await page.evaluate(
      () => document.documentElement.dataset.mode === 'dark' && document.documentElement.dataset.tokens === 'orca'
    )
    await shot('dark')
    await page.evaluate((t) => window.__setTheme(t), theme)
  }
  // theme override is kept in the plugin's storage
  await page.click('#themeBtn')
  result.themeStored = storage.get('theme')
  await page.click('#themeBtn')
  await page.click('#themeBtn')
  if (shots.has('narrow')) {
    await page.setViewport({ width: 460, height: 900 })
    await wait(200)
    if (!(await page.$eval('#app', (e) => e.classList.contains('side-closed')))) await page.click('#sideBtn')
    await page.click('#fit')
    await wait(100)
    await shot('narrow')
    await page.click('#sideBtn')
    await wait(150)
    await page.$eval('[data-tab="order"]', (e) => e.click())
    await page.$eval('#side', (e) => (e.scrollTop = 0))
    await wait(150)
    await shot('narrow-lists')
  }
} catch (e) {
  result.errors.push(String(e?.stack ?? e))
} finally {
  await browser.close()
  server.close()
  fs.rmSync(worker.deps.cacheDir, { recursive: true, force: true })
}
result.glabWritesFaked = fake.writes.length
if (ghMock) result.ghWritesFaked = ghMock.writes().length
console.log(JSON.stringify(result, null, 1))
process.exit(result.errors.length || result.external.length ? 1 : 0)
