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
const pluginArgIndex = argv0.indexOf('--plugin')
const pluginDir = pluginArgIndex >= 0 ? path.resolve(argv0[pluginArgIndex + 1]) : path.resolve(here, '..')
const argv = process.argv.slice(2)
const option = (name, fallback) => {
  const i = argv.indexOf(`--${name}`)
  return i >= 0 ? argv[i + 1] : fallback
}
const demoMode = argv.includes('--demo')
const { makeDemoRepo, demoGitlab, demoGithub, DEMO, DEMO_RISK } = await import(pathToFileURL(path.join(here, 'demo-repo.mjs')).href)
const githubMode = argv.includes('--github')
if (githubMode && !demoMode) throw new Error('--github needs --demo (a real GitHub workspace is not driven by the harness)')
const demo = demoMode
  ? makeDemoRepo(fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-demo-')) + '/bookshelf', { provider: githubMode ? 'github' : 'gitlab' })
  : null
const demoAnswer = demo ? demoGitlab(demo) : null
const wsPath = demo ? demo.root : path.resolve(option('workspace', process.cwd()))
const theme = option('theme', 'light')
const requestNumber = option('mr', null)
const label = option(
  'label',
  demo ? `demo-${githubMode ? 'gh-' : ''}${theme}` : requestNumber ? `mr-${requestNumber}` : path.basename(wsPath)
)
const outDir = path.resolve(option('out', path.join(pluginDir, '.orca', 'shots')))
const shots = new Set(option('shots', 'overview,narrow,file,symbol,dark').split(','))
const ppDir = option('puppeteer', process.env.PUPPETEER_DIR ?? path.join(process.cwd(), 'node_modules'))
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
  ghMock
    ? ghMock.state.comments.length + (ghMock.state.reviews.some((review) => review.state === 'PENDING' && review.body) ? 1 : 0)
    : fake.drafts.length
const fakeWrites = () =>
  ghMock
    ? ghMock
        .writes()
        .map((write) =>
          write.kind === 'rest'
            ? `${write.method} ${write.endpoint}${write.body?.event ? ` ${write.body.event}` : ''}`
            : `graphql ${write.op}${write.vars?.input?.path ? ` ${write.vars.input.path}${write.vars.input.subjectType === 'FILE' ? ' (file)' : ` ${write.vars.input.startSide ? `${write.vars.input.startSide}:${write.vars.input.startLine}-` : ''}${write.vars.input.side}:${write.vars.input.line}`}` : ''}`
        )
    : fake.writes.map(
        (write) =>
          `${write.method} ${write.endpoint.replace(/^projects\/[^/]+/, 'projects/…')}${write.body?.position ? ` ${write.body.position.position_type}:${write.body.position.old_path === write.body.position.new_path ? '' : write.body.position.old_path + '→'}${write.body.position.new_path} old=${write.body.position.old_line ?? '-'} new=${write.body.position.new_line ?? '-'}${write.body.position.line_range ? ' range' : ''}` : ''}`
      )
worker.deps.run = (cmd, args, cwd) => {
  if (ghMock && (cmd === 'gh' || (cmd === 'git' && args[0] === 'fetch'))) return ghMock.run(cmd, args, cwd)
  if (cmd === 'gh') throw new Error('harness: gh is only mocked with --demo --github')
  // the demo has no remote to fetch from: a fetch "succeeds" with nothing new
  if (demo && cmd === 'git' && args[0] === 'fetch') return ''
  if (cmd !== 'glab') return realRun(cmd, args, cwd)
  const endpoint = args[args.length - 1]
  const methodIndex = args.indexOf('-X')
  const method = methodIndex >= 0 ? args[methodIndex + 1] : 'GET'
  const inputIndex = args.indexOf('--input')
  const body = inputIndex >= 0 ? JSON.parse(fs.readFileSync(args[inputIndex + 1], 'utf8')) : null
  if (method === 'GET' && !endpoint.includes('/draft_notes')) {
    let out
    if (demo) {
      const answer = demoAnswer(endpoint)
      if (answer === undefined) throw new Error(`glab: 404 Not Found (${endpoint})`)
      out = JSON.stringify(answer)
    } else out = realRun(cmd, args, cwd)
    if (/\/discussions\?/.test(endpoint) && fake.published.length) return JSON.stringify([...JSON.parse(out), ...fake.published])
    return out
  }
  fake.writes.push({ method, endpoint, body })
  if (method === 'GET') return JSON.stringify(fake.drafts)
  if (method === 'POST' && endpoint.endsWith('/draft_notes')) {
    const draft = {
      id: fake.nextId++,
      note: body.note,
      position: body.position ?? null,
      discussion_id: body.in_reply_to_discussion_id ?? null,
      resolve_discussion: !!body.resolve_discussion
    }
    fake.drafts.push(draft)
    return JSON.stringify(draft)
  }
  const match = /\/draft_notes\/(\d+)$/.exec(endpoint)
  if (match && method === 'PUT') {
    const draft = fake.drafts.find((candidate) => candidate.id === Number(match[1]))
    Object.assign(draft, { note: body.note })
    return JSON.stringify(draft)
  }
  if (match && method === 'DELETE') {
    fake.drafts = fake.drafts.filter((draft) => draft.id !== Number(match[1]))
    return ''
  }
  if (endpoint.endsWith('/bulk_publish')) {
    for (const pendingDraft of fake.drafts.filter((pending) => !pending.discussion_id))
      fake.published.push({
        id: `fa${pendingDraft.id}`.padEnd(40, '0'),
        notes: [
          {
            id: pendingDraft.id,
            body: pendingDraft.note,
            author: { username: 'you', name: 'You' },
            created_at: new Date().toISOString(),
            resolvable: true,
            resolved: false,
            position: pendingDraft.position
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
worker.deps.openUrl = (url) => popUrls.push(url)
worker.deps.orcaCli = {
  exe: '/fake/orca',
  run: (exe, args) => (cliCalls.push(args), JSON.stringify({ ok: true, result: { opened: true } }))
}
// ---------- claude: mocked unless --risk real ----------
const riskMode = option('risk', null)
if (riskMode === 'mock') {
  worker.deps.claude = async (args, stdin) => {
    await new Promise((resolve) => setTimeout(resolve, 300))
    const asked = /## FILES TO RATE\n([\s\S]*?)\n\n## Diffs/
      .exec(stdin)[1]
      .split('\n')
      .map((line) => line.replace(/^- /, ''))
    const firstLine = (filePath) =>
      Number(new RegExp(`### FILE ${filePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}[\\s\\S]*?\\n\\+(\\d+)\\|`).exec(stdin)?.[1] ?? 0)
    if (demo) {
      const files = asked.map((filePath) => ({ path: filePath, ...(DEMO_RISK.files[filePath] ?? { risk: 'low', findings: [] }) }))
      return JSON.stringify({
        type: 'result',
        subtype: 'success',
        is_error: false,
        total_cost_usd: 0,
        structured_output: { summary: DEMO_RISK.summary, files }
      })
    }
    const files = asked.map((filePath, i) => ({
      path: filePath,
      risk: i % 5 === 0 ? 'high' : i % 3 === 0 ? 'medium' : 'low',
      findings: [
        {
          severity: i % 5 === 0 ? 'high' : i % 3 === 0 ? 'medium' : 'low',
          lines: firstLine(filePath) ? { start: firstLine(filePath), end: firstLine(filePath) + 2, side: 'new' } : null,
          title: `Mock finding in ${filePath.split('/').pop()}`,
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
  ...listed.map((worktree) => ({
    id: worktree.id,
    kind: 'worktree',
    name: worktree.displayName,
    project: null,
    projectId: worktree.projectId,
    path: worktree.path,
    branch: (worktree.branch || '').replace(/^refs\/heads\//, '') || null,
    hostId: worktree.hostId ?? 'local',
    status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: worktree.lastActivityAt ?? null }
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
const wsId = rows.find((row) => row.path === wsPath)?.id ?? `harness::${wsPath}`
if (!rows.some((row) => row.id === wsId))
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
    handle: (name, handler) => (handlers.set(name, handler), { dispose() {} }),
    post: (event, payload) => page?.evaluate((eventName, payload) => window.__post(eventName, payload), event, payload).catch(() => {})
  },
  host: {
    call: async (method, params) => {
      calls.push({ method, params })
      if (method === 'workspace.readContext') {
        const row = rows.find((candidate) => candidate.id === focused)
        return { workspaceId: focused, branch: row?.branch ?? '', displayName: row?.name ?? '', terminals: [] }
      }
      if (method === 'workspace.list')
        return { workspaces: rows.map((row) => (params?.includeStatus ? row : { ...row, status: undefined })), truncated: false }
      if (method === 'editor.open') return { opened: true }
      if (method === 'workspace.open') return { opened: true }
      throw Object.assign(new Error(`not in harness: ${method}`), { code: 'unknown_method' })
    }
  },
  commands: { register: () => ({ dispose() {} }) },
  settings: { get: async () => '', set: async () => {}, onDidChange: () => ({ dispose() {} }) },
  storage: {
    get: async (key) => storage.get(key) ?? null,
    set: async (key, value) => void storage.set(key, value),
    delete: async (key) => void storage.delete(key),
    keys: async () => [...storage.keys()],
    onDidChange: () => ({ dispose() {} })
  },
  log: (message) => process.stderr.write(`[worker] ${message}\n`)
}
worker.default(orcaWorker)

// ---------- static server for plugin/ (local only) ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }
const server = http.createServer((request, response) => {
  const filePath = path.join(pluginDir, decodeURIComponent(new URL(request.url, 'http://x').pathname))
  if (!filePath.startsWith(pluginDir) || !fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) {
    response.writeHead(404).end()
    return
  }
  response.writeHead(200, { 'content-type': MIME[path.extname(filePath)] ?? 'application/octet-stream' }).end(fs.readFileSync(filePath))
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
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
const result = { label, workspace: wsPath, branch, mr: requestNumber ? Number(requestNumber) : null, errors: [], external: [], shots: [] }
try {
  page = await browser.newPage()
  page.on('pageerror', (event) => result.errors.push(`pageerror: ${event.message}`))
  page.on('console', (consoleMessage) => consoleMessage.type() === 'error' && result.errors.push(`console: ${consoleMessage.text()}`))
  page.on('request', (request) => {
    if (!request.url().startsWith(origin) && !request.url().startsWith('data:')) result.external.push(request.url())
  })
  let wsFails = argv.includes('--ws-fail') ? 2 : 0
  await page.exposeFunction('__bridge', async (name, input) => {
    if (name === 'mr.workspaces' && wsFails > 0) {
      wsFails--
      throw Object.assign(new Error('Request timed out after 20000 ms'), { code: 'timeout' })
    }
    const handler = handlers.get(name)
    if (!handler) throw new Error(`unknown_method ${name}`)
    return JSON.parse(
      JSON.stringify(
        await handler(input, { panel: { id: 'p1', surface: 'panel', contributionId: 'spyhop' }, signal: new AbortController().signal })
      )
    )
  })
  await page.exposeFunction('__storeGet', async (key) => storage.get(key) ?? null)
  await page.exposeFunction('__storeSet', async (key, value) => void storage.set(key, value))
  await page.evaluateOnNewDocument(
    (tokens, context) => {
      const listeners = {}
      window.__emit = (eventName, payload) => (listeners[eventName] ?? []).forEach((listener) => listener(payload))
      window.__post = (eventName, payload) => (listeners['post:' + eventName] ?? []).forEach((listener) => listener(payload))
      window.__setTheme = (mode) => {
        const root = document.documentElement
        root.classList.remove('light', 'dark')
        root.classList.add(mode)
        for (const [name, value] of Object.entries(tokens[mode])) root.style.setProperty(`--orca-${name}`, value)
        ;(listeners.theme ?? []).forEach((listener) => listener({ colorScheme: mode }))
      }
      document.addEventListener('DOMContentLoaded', () => window.__setTheme(context.theme))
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
        on(event, handler) {
          ;(listeners[event] ??= []).push(handler)
          if (event === 'workspace.changed') setTimeout(() => handler({ context }), 0)
          return { dispose() {} }
        },
        plugin: {
          request: (name, input) => window.__bridge(name, input ?? null),
          on(event, handler) {
            ;(listeners['post:' + event] ??= []).push(handler)
            return { dispose() {} }
          }
        },
        storage: {
          get: (key) => window.__storeGet(key),
          set: (key, value) => window.__storeSet(key, value),
          delete: async () => {},
          keys: async () => [],
          onDidChange: () => ({ dispose() {} })
        },
        shell: { openExternal: async () => ({ opened: false, reason: 'cancelled' }) },
        ...(context.tabPointer
          ? {
              document: {
                get: async () => ({ version: 1, readOnly: false, content: { kind: 'text', text: context.tabPointer } }),
                onDidChange: () => ({ dispose() {} })
              }
            }
          : context.panelDoc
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
        ? JSON.stringify({
            kind: 'spyhop',
            version: 1,
            workspaceId: wsId,
            mode: requestNumber ? 'mr' : 'auto',
            mr: requestNumber ? Number(requestNumber) : null
          })
        : null
    }
  )
  const wait = (delayMs) => new Promise((resolve) => setTimeout(resolve, delayMs))
  const ready = async () => {
    await page.waitForFunction(() => window.__spyhop?.S.model || document.querySelector('#state .err'), { timeout: 120000 })
    await wait(250)
  }
  const shot = async (name) => {
    const filePath = path.join(outDir, `${label}-${name}.png`)
    await page.screenshot({ path: filePath })
    result.shots.push(filePath)
  }
  await page.setViewport({ width: 1440, height: 900 })
  // --tab: the editor's own entry; --panel-doc: the sidebar page with an orca.document that never answers (as Orca gives it)
  await page.goto(`${origin}/src/${argv.includes('--tab') ? 'tab' : 'panel'}.html`)
  if (argv.includes('--ws-fail')) {
    await page.waitForSelector('#retryBtn', { timeout: 30000 })
    result.wsFail = {
      box: await page.$eval('#state', (element) => element.innerText),
      label: await page.$eval('#wsLabel', (element) => element.textContent)
    }
    await shot('ws-fail')
    await page.click('#retryBtn')
  }
  // The bot chat is focused. The panel must pick a Git workspace by itself, never the bot home.
  await page.waitForFunction(() => window.__spyhop?.S.mrsKnown && (window.__spyhop.S.load || document.querySelector('#state .err')), {
    timeout: 120000
  })
  result.defaultPick = await page.evaluate(() => {
    const panelState = window.__spyhop.S
    const workspace = panelState.workspaces.find((candidate) => candidate.id === panelState.workspaceId)
    return {
      name: workspace?.name ?? null,
      branch: workspace?.branch ?? null,
      mr: workspace?.mr?.iid ?? null,
      listed: panelState.workspaces.length,
      withMr: panelState.workspaces.filter((row) => row.mr).length,
      botListed: panelState.workspaces.some((row) => row.path.includes('/.orca/bots/'))
    }
  })
  // Pick the target workspace in the picker, as a person would.
  await page.click('#wsBtn')
  await page.type('#wsQ', path.basename(wsPath))
  result.pickerShot = path.join(outDir, `${label}-picker.png`)
  await page.screenshot({ path: result.pickerShot })
  await page.evaluate((id) => [...document.querySelectorAll('#wsList [data-ws]')].find((button) => button.dataset.ws === id)?.click(), wsId)
  await page.waitForFunction(
    (id) => window.__spyhop.S.load?.workspace?.id === id || document.querySelector('#state .err'),
    { timeout: 120000 },
    wsId
  )
  result.pickedStored = storage.get('pickedWorkspace')?.id === wsId
  if (argv.includes('--branch')) {
    await page.select('#mode', 'branch')
    await page.waitForFunction(() => window.__spyhop?.S.model?.data.mode === 'branch' || document.querySelector('#state .err'), {
      timeout: 120000
    })
    await wait(250)
  } else if (requestNumber && argv.includes('--tab')) {
    await page.waitForFunction(
      (expectedNumber) => window.__spyhop?.S.model?.data.mr?.iid === expectedNumber || document.querySelector('#state .err'),
      { timeout: 180000 },
      Number(requestNumber)
    )
    await wait(250)
  } else if (requestNumber) {
    // Drive the source controls as a person would: pick "MR number", type it, press Load.
    await page.select('#mode', 'mr')
    await page.type('#mrNum', String(requestNumber))
    await page.click('#loadBtn')
    await page.waitForFunction(
      (expectedNumber) => window.__spyhop?.S.model?.data.mr?.iid === expectedNumber || document.querySelector('#state .err'),
      { timeout: 120000 },
      Number(requestNumber)
    )
    await wait(250)
  } else await ready()
  if (focusTests) {
    const currentWorkspace = () => page.evaluate(() => window.__spyhop.S.workspaceId)
    const other = rows.find((row) => row.id !== wsId && row.kind === 'worktree' && row.branch)
    const emit = async (id) => {
      focused = id
      await page.evaluate(
        (workspaceId) => window.__emit('workspace.changed', { context: { workspaceId, branch: '', displayName: '', terminals: [] } }),
        id
      )
      await wait(400)
    }
    await emit(`bot::${botHome}`)
    const afterBot = await currentWorkspace()
    await emit(other.id)
    const afterGit = await currentWorkspace()
    await page.waitForFunction(() => window.__spyhop.S.load || document.querySelector('#state .err'), { timeout: 120000 })
    await page.click('#pinBtn')
    await emit(wsId)
    const afterPinned = await currentWorkspace()
    result.focus = {
      ignoresBot: afterBot === wsId,
      followsGit: afterGit === other.id,
      pinHolds: afterPinned === other.id,
      pinStored: storage.get('pinned') === true
    }
    await page.click('#pinBtn')
    await emit(wsId)
    result.focus.unpinFollows = (await currentWorkspace()) === wsId
    await page.waitForFunction((id) => window.__spyhop.S.load?.workspace?.id === id, { timeout: 120000 }, wsId)
    await wait(250)
  }

  const err = await page.$eval('#state', (element) => element.innerText.trim())
  const info = await page.evaluate(() => {
    const panelState = window.__spyhop.S
    const data = panelState.model?.data
    return (
      data && {
        mrIid: data.mr?.iid ?? null,
        mode: data.mode,
        base: data.refs.base,
        head: data.refs.head,
        totals: data.totals,
        statCheck: data.statCheck,
        changedSymbols: data.files.reduce((sum, file) => sum + file.symbols.filter((symbol) => symbol.status !== 'unchanged').length, 0),
        edges: data.edges.length,
        unchangedDeps: data.external.length,
        unclassified: data.unclassified.length,
        domNodes: document.querySelectorAll('.node').length,
        domEdges: document.querySelectorAll('.edge').length,
        domSyms: document.querySelectorAll('.sym').length,
        header: document.querySelector('#totals').innerText,
        where: document.querySelector('#where').innerText,
        notes: document.querySelector('#notes').innerText,
        cached: panelState.load?.cached,
        ms: panelState.load?.ms
      }
    )
  })
  if (!info) throw new Error(`panel shows an error: ${err}`)
  Object.assign(result, info)
  const git = (...args) => execFileSync('git', ['-C', wsPath, ...args], { encoding: 'utf8' }).trim()
  result.gitShortstat = git('diff', '--shortstat', `${info.base}...${info.head}`)
  const match = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(result.gitShortstat)
  result.matchesGit =
    !!match &&
    Number(match[1]) === info.totals.files &&
    Number(match[2] ?? 0) === info.totals.add &&
    Number(match[3] ?? 0) === info.totals.del

  if (shots.has('overview')) await shot('overview')
  // interactions: zoom with the wheel, pan by dragging, collapse a group, filter
  const transformBefore = await page.evaluate(() => window.__spyhop.state())
  await page.mouse.move(900, 500)
  await page.mouse.wheel({ deltaY: -300 })
  await wait(100)
  await page.mouse.move(900, 600)
  await page.mouse.down()
  await page.mouse.move(700, 500, { steps: 6 })
  await page.mouse.up()
  const transformAfter = await page.evaluate(() => window.__spyhop.state())
  result.zoomPan = transformAfter.k > transformBefore.k && transformAfter.tx !== transformBefore.tx
  const before = await page.$$eval('.node', (elements) => elements.length)
  await page.click('#collapseAll')
  const collapsedNodes = await page.$$eval('.node', (elements) => elements.length)
  await page.click('#expandAll')
  result.collapse = collapsedNodes === 0 && (await page.$$eval('.node', (elements) => elements.length)) === before
  await page.click('[data-tab="filters"]')
  await page.click('#showExt')
  result.filterExt = (await page.$$eval('.node.unchanged', (elements) => elements.length)) === 0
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
  result.openFile = { message: await page.$eval('#pMsg', (element) => element.textContent), cli: cliCalls.pop() ?? null }
  if (shots.has('file')) await shot('file')
  // the per-column rules list (Filters & stats)
  await page.click('#pClose')
  await page.click('[data-tab="filters"]')
  await page.$eval('#layoutRules', (element) => element.scrollIntoView())
  await wait(150)
  result.rulesRows = await page.$$eval('#layoutRules tr', (elements) => elements.length)
  await shot('rules')
  await page.click('[data-tab="order"]')
  await page.click('[data-tab="symbols"]')
  const symRows = await page.$$('#symList tr[data-sym]')
  result.symbolRows = symRows.length
  if (symRows.length) {
    // prefer a component or interface, the richest symbol views
    const index = await page.$$eval('#symList tr[data-sym]', (rows) =>
      Math.max(
        0,
        rows.findIndex((row) => /component|interface/.test(row.innerText))
      )
    )
    await symRows[index].click()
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
    if (await page.$eval('#panel', (element) => element.classList.contains('open'))) await page.click('#pClose')
    await page.click('#fit')
    await wait(200)
    const resizeReport = {}
    const sideW = () => page.$eval('#side', (element) => Math.round(element.getBoundingClientRect().width))
    const drawerW = () => page.$eval('#panel', (element) => Math.round(element.getBoundingClientRect().width))
    const nodeX = () => page.$eval('#gNodes g.node rect', (element) => Math.round(element.getBoundingClientRect().x))
    const handle = (sel) =>
      page.$eval(sel, (element) => {
        const rect = element.getBoundingClientRect()
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, w: rect.width }
      })
    const drag = async (sel, dx) => {
      const handleBox = await handle(sel)
      await page.mouse.move(handleBox.x, handleBox.y)
      await page.mouse.down()
      await page.mouse.move(handleBox.x + dx / 2, handleBox.y, { steps: 4 })
      await page.mouse.move(handleBox.x + dx, handleBox.y, { steps: 4 })
      await page.mouse.up()
      await wait(150)
    }
    const widthBefore = await sideW()
    const nodeXBefore = await nodeX()
    resizeReport.handleHitWidth = (await handle('#sideHandle')).w
    resizeReport.cursor = await page.$eval('#sideHandle', (element) => getComputedStyle(element).cursor)
    await drag('#sideHandle', 120)
    resizeReport.sideDrag = {
      before: widthBefore,
      after: await sideW(),
      mapShift: (await nodeX()) - nodeXBefore,
      aria: await page.$eval('#sideHandle', (element) => element.getAttribute('aria-valuenow')),
      stored: storage.get('panelWidths')?.side ?? null
    }
    await drag('#sideHandle', 2000)
    resizeReport.sideMax = await sideW()
    await drag('#sideHandle', -2000)
    resizeReport.sideMin = await sideW()
    await page.click('#sideHandle', { count: 2 })
    await wait(150)
    resizeReport.sideReset = { width: await sideW(), stored: storage.get('panelWidths')?.side ?? null }
    await page.focus('#sideHandle')
    await page.keyboard.press('ArrowRight')
    await wait(50)
    resizeReport.sideKey = await sideW()
    await page.keyboard.press('Enter')
    // drawer
    const fid = await page.evaluate(() => window.__spyhop.S.model.files[0].id)
    await page.evaluate((id) => window.__spyhop.openFile(id), fid)
    await wait(400)
    const drawerBefore = await drawerW()
    await drag('#panelHandle', -150)
    resizeReport.drawerDrag = { before: drawerBefore, after: await drawerW(), stored: storage.get('panelWidths')?.drawer ?? null }
    await drag('#panelHandle', 3000)
    resizeReport.drawerMin = await drawerW()
    await drag('#panelHandle', -3000)
    const mainW = await page.$eval('#main', (element) => element.clientWidth)
    resizeReport.drawerMax = { width: await drawerW(), mainW }
    await drag('#panelHandle', 500)
    const dragged = await drawerW()
    // the toolbar buttons are never under the drawer
    const hits = () =>
      page.$$eval('.toolbar button', (elements) =>
        elements.map((button) => {
          const rect = button.getBoundingClientRect()
          const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
          return button.id + ':' + (hit === button || button.contains(hit))
        })
      )
    resizeReport.toolbarVisible = await hits()
    await shot('resize')
    await page.click('#pWide')
    await wait(200)
    const wide = await drawerW()
    await page.click('#pWide')
    await wait(200)
    resizeReport.wideToggle = { dragged, wide, restored: await drawerW() }
    await page.setViewport({ width: 900, height: 800 })
    await wait(250)
    resizeReport.toolbarVisibleAt900 = await hits()
    resizeReport.drawerAt900 = await drawerW()
    await page.setViewport({ width: 1440, height: 900 })
    await wait(200)
    // persistence: the same storage after a reload
    await drag('#panelHandle', -40)
    await page.click('#pClose')
    await drag('#sideHandle', 60)
    const want = { side: await sideW(), stored: storage.get('panelWidths') }
    await page.reload()
    await page.waitForFunction(() => window.__spyhop?.S.model, { timeout: 120000 })
    await wait(300)
    await page.evaluate((id) => window.__spyhop.openFile(id), fid)
    await wait(400)
    resizeReport.persisted = { want, side: await sideW(), drawer: await drawerW() }
    await page.click('#pClose')
    result.resize = resizeReport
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
        (index, not) => {
          const element = document.querySelector('#panel')
          const limit = element.classList.contains('open')
            ? element.getBoundingClientRect().left
            : document.querySelector('#graph').getBoundingClientRect().right
          const list = [...document.querySelectorAll('#gNodes g.node:not(.unchanged)')]
            .filter((group) => group.dataset.id !== not)
            .map((group) => ({ g: group, r: group.querySelector('rect').getBoundingClientRect() }))
            .filter((candidate) => candidate.r.x > 0 && candidate.r.x + 40 < limit && candidate.r.y > 60)
          const chosen = list[index]
          return chosen && { id: chosen.g.dataset.id, x: chosen.r.x + 30, y: chosen.r.y + 10 }
        },
        i,
        notId ?? null
      )
    await page.setViewport({ width: 1700, height: 900 })
    await page.click('#fit')
    await wait(150)
    const first = await nodeAt(0)
    await page.mouse.click(first.x, first.y)
    await wait(150)
    const second = (await nodeAt(0, first.id)) ?? (await page.click('#pClose'), await wait(200), await nodeAt(0, first.id))
    const selection1 = await sel()
    const focusOk = await page.evaluate(
      () => document.querySelector('#graph').classList.contains('focusing') && !!document.querySelector('.node.sel.focus')
    )
    await page.mouse.click(second.x, second.y)
    await wait(100)
    const selection2 = await sel()
    // hover another node and leave: back to the selected one
    await page.mouse.move(first.x, first.y)
    await wait(50)
    await page.mouse.move(5, 300)
    await wait(50)
    const afterHover = await page.evaluate((id) => !!document.querySelector(`.node.focus[data-id="${CSS.escape(id)}"]`), second.id)
    // a drag on the background keeps it
    // an empty spot of the canvas (not a node, the toolbar, the legend or the drawer)
    const emptySpot = () =>
      page.evaluate(() => {
        const rect = document.querySelector('#graph').getBoundingClientRect()
        for (let y = rect.y + 60; y < rect.bottom - 60; y += 23)
          for (let x = rect.x + 20; x < rect.right - 20; x += 37) {
            const hit = document.elementFromPoint(x, y)
            if (hit && (hit.id === 'graph' || (hit.closest('#graph') && !hit.closest('.node') && !hit.closest('text')))) {
              const hitAbove = document.elementFromPoint(x - 80, y - 40)
              if (hitAbove && hitAbove.closest('#graph')) return { x, y }
            }
          }
        return null
      })
    const background = await emptySpot()
    await page.mouse.move(background.x, background.y)
    await page.mouse.down()
    await page.mouse.move(background.x - 80, background.y - 40, { steps: 5 })
    await page.mouse.up()
    await wait(50)
    const selection3 = await sel()
    await page.mouse.wheel({ deltaY: 100 })
    const s3b = await sel()
    await page.click('[data-tab="filters"]')
    await page.click('#hideStories')
    const s3c = await sel()
    await page.click('#hideStories')
    await page.click('[data-tab="order"]')
    // a plain background click clears it
    const background2 = await emptySpot()
    result.bgPoint = background2 && {
      ...background2,
      element: await page.evaluate((point) => {
        const hit = document.elementFromPoint(point.x, point.y)
        return hit.tagName + '.' + (hit.getAttribute('class') ?? '') + '#' + hit.id
      }, background2),
      before: await sel()
    }
    await page.mouse.click(background2.x, background2.y)
    await wait(50)
    const selection4 = await sel()
    await page.mouse.click(first.x, first.y)
    await wait(100)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Escape')
    const selection5 = await sel()
    result.selection = {
      click: selection1 === first.id,
      focusOk,
      clickOther: selection2 === second.id,
      hoverReturns: afterHover,
      dragKeeps: selection3 === second.id,
      zoomKeeps: s3b === second.id,
      filterKeeps: s3c === second.id,
      backgroundClears: selection4 === null,
      escapeClears: selection5 === null
    }
    await page.mouse.click(first.x, first.y)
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
      const panelState = window.__spyhop.S
      const file =
        [...panelState.model.files]
          .sort((left, right) => left.order - right.order)
          .find(
            (candidate) =>
              (candidate.hunks ?? []).some((hunk) => hunk.lines.some((line) => line[0] === '+')) &&
              (candidate.hunks ?? []).some((hunk) => hunk.lines.some((line) => line[0] === '-'))
          ) ??
        panelState.model.files.find((candidate) => (candidate.hunks ?? []).some((hunk) => hunk.lines.some((line) => line[0] === '+')))
      return file.id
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
    result.rangeSelected = await page.$$eval('#pBody tr.lsel', (elements) => elements.length)
    await page.type(
      '[data-composer] textarea',
      'Do we migrate stored books that still have **`author`**?\n\n- saved reading lists\n- shared links'
    )
    await page.click('[data-cm-tab="preview"]')
    await wait(100)
    result.mdPreview = await page.$eval('[data-cm-preview]', (element) => element.innerHTML)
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
    const lineCell = await page.$('#pBody table.diff.split td.ln-new[data-side="r"]')
    if (lineCell) {
      await lineCell.click()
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
    const before = await page.$$eval('#draftList .draft', (elements) => elements.length)
    await page.click('[data-page="review"] [data-cm-save]')
    // wait for this save to land (the list may already hold three drafts)
    await page.waitForFunction(
      (before) =>
        document.querySelectorAll('#draftList .draft').length > before && !document.querySelector('[data-page="review"] [data-composer]'),
      { timeout: 30000 },
      before
    )
    // the list may be scrolled to the selected row: bring the first Edit out from under the sticky tabs
    await page.$eval('#draftList [data-edit-draft]', (element) => element.scrollIntoView({ block: 'center' }))
    const firstEdit = await page.$('#draftList [data-edit-draft]')
    await firstEdit.click()
    await page.$eval('[data-page="review"] [data-composer] textarea', (element) => (element.value = ''))
    await page.type('[data-page="review"] [data-composer] textarea', 'Do we migrate stored books that still have author? (edited)')
    await page.click('[data-page="review"] [data-cm-save]')
    await wait(800)
    await page.click('#draftList [data-del-draft]')
    await page.waitForSelector('#modal:not([hidden])')
    await page.click('#modalOk')
    await wait(800)
    result.draftsBeforeSubmit = fakeDrafts()
    result.submitLabel = await page.$eval('#submitReview', (element) => element.textContent)
    await shot('review-tab')
    await page.click('#submitReview')
    await page.waitForSelector('#modal:not([hidden])')
    await wait(150)
    result.confirmText = await page.$eval('#modalBody', (element) => element.innerText.slice(0, 600))
    await shot('confirm-publish')
    await page.click('#modalOk')
    await wait(1200)
    result.published = {
      reviewMsg: await page.$eval('#reviewMsg', (element) => element.innerText),
      drafts: fakeDrafts(),
      fakePublished: ghMock ? ghMock.state.submitted.length : fake.published.length
    }
    // resolve a thread (fake PUT) when there is one
    const resolveButton = await page.$('[data-resolve]')
    if (resolveButton) {
      await resolveButton.evaluate((button) => button.scrollIntoView({ block: 'center' }))
      await resolveButton.click()
      await page.waitForSelector('#modal:not([hidden])')
      result.resolveConfirm = await page.$eval('#modalBody', (element) => element.innerText.split('\n')[0])
      await page.click('#modalOk')
      await wait(800)
      result.resolveMsg = await page.$eval('#reviewMsg', (element) => element.innerText)
    }
    await page.click('#pClose')
    result.writes = fakeWrites()
    await page.click('[data-tab="order"]')
  }

  // ---------- AI risk analysis ----------
  if (riskMode) {
    if (await page.$eval('#panel', (element) => element.classList.contains('open'))) await page.click('#pClose')
    await wait(200)
    result.riskBtnHit = await page.evaluate(() => {
      const rect = document.querySelector('#riskBtn').getBoundingClientRect()
      const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2)
      return hit?.id || hit?.className || hit?.tagName
    })
    await page.click('#riskBtn')
    if (riskMode === 'show') await page.waitForFunction(() => window.__spyhop.S.risk, { timeout: 60000 })
    result.riskDebug = await page.evaluate(() => {
      const element = document.querySelector('#riskRun')
      const rect = element.getBoundingClientRect()
      return {
        r: [rect.x, rect.y, rect.width, rect.height],
        pageHidden: element.closest('.tabpage').hidden,
        side: document.querySelector('#app').className,
        modal: document.querySelector('#modal').hidden
      }
    })
    const startedAt = Date.now()
    if (riskMode !== 'show') {
      await page.waitForFunction(() => !document.querySelector('#riskRun').disabled, { timeout: 30000 })
      await page.click('#riskRun')
      await page.waitForSelector('#modal:not([hidden])')
      await wait(150)
      result.riskConfirm = await page.$eval('#modalBody', (element) => element.innerText.slice(0, 800))
      await shot('risk-confirm')
      await page.click('#modalOk')
    }
    await page.waitForFunction(() => window.__spyhop.S.riskRunning, { timeout: 30000 }).catch(() => {})
    await wait(1500)
    await shot('risk-progress')
    await page.waitForFunction(() => window.__spyhop.S.risk || (window.__spyhop.S.riskError && !window.__spyhop.S.riskRunning), {
      timeout: 30 * 60 * 1000
    })
    result.riskSeconds = Math.round((Date.now() - startedAt) / 1000)
    const riskState = await page.evaluate(() => ({ risk: window.__spyhop.S.risk, error: window.__spyhop.S.riskError }))
    result.riskError = riskState.error
    if (riskState.risk) {
      result.risk = {
        model: riskState.risk.model,
        ms: riskState.risk.ms,
        chunks: riskState.risk.chunks,
        costUsd: riskState.risk.costUsd,
        skipped: riskState.risk.skipped.length,
        failed: riskState.risk.failed,
        summary: riskState.risk.summary,
        files: riskState.risk.files.map(
          (file) =>
            `${file.risk.toUpperCase().padEnd(6)} ${file.path} — ${(file.findings ?? file.reasons ?? []).map((finding) => (finding.title ? `[${finding.severity}] ${finding.title}${finding.lines ? ` (${finding.lines.side === 'old' ? 'old ' : ''}L${finding.lines.start}-${finding.lines.end})` : ''}: ${finding.risk} Check: ${finding.check}` : finding.text)).join(' | ')}`
        )
      }
      const riskOut = option('risk-out', null)
      if (riskOut) fs.writeFileSync(riskOut, JSON.stringify(riskState.risk, null, 1))
      await page.click('#fit')
      await wait(200)
      await shot('risk-map')
      // a high (or medium) file's drawer with its reasons and markers, then "Make comment"
      const want = option('risk-file', null)
      const hot =
        (want && riskState.risk.files.find((file) => file.path.includes(want))) ||
        riskState.risk.files.find(
          (file) =>
            file.risk === 'high' && (file.findings ?? file.reasons ?? []).some((finding) => finding.lines?.start || finding.lines?.length)
        ) ||
        riskState.risk.files.find((file) => file.risk !== 'low') ||
        riskState.risk.files[0]
      const id = await page.evaluate((filePath) => window.__spyhop.S.model.files.find((file) => file.path === filePath)?.id, hot.path)
      await page.evaluate((fileId) => {
        window.__spyhop.select(fileId)
        window.__spyhop.openFile(fileId)
      }, id)
      await wait(250)
      result.riskDrawer = await page.evaluate(() => ({
        file: document.querySelector('#pTitle b')?.textContent,
        box: !!document.querySelector('#pBody .risk-box'),
        markers: document.querySelectorAll('#pBody .risk-mark, #pBody td.risk-mark').length,
        notes: document.querySelectorAll('#pBody .risk-note, #pBody .finding').length,
        texts: [...document.querySelectorAll('#pBody .risk-note, #pBody .finding')].map((element) =>
          element.innerText.replace(/\s+/g, ' ').slice(0, 160)
        )
      }))
      await shot('risk-file')
      if (argv.includes('--risk-split')) {
        await page.click('#vSplit')
        await wait(300)
        const firstBox = await page.$('#pBody .risk-note, #pBody .finding')
        if (firstBox) await firstBox.evaluate((element) => element.scrollIntoView({ block: 'center' }))
        await wait(200)
        await shot('risk-file-split')
        await page.click('#vUnified')
      }
      if (argv.includes('--review')) {
        await page.click('#pBody [data-risk-comment]')
        await wait(200)
        result.riskComment = await page.$eval('[data-composer] textarea', (element) => element.value).catch(() => null)
        await shot('risk-comment')
        await page.click('[data-cm-cancel]')
      }
      await page.click('#onlyRisk')
      await wait(200)
      result.onlyRiskNodes = await page.$$eval('.node', (elements) => elements.length)
      await page.click('#pClose')
      await page.click('#fit')
      await wait(200)
      await shot('risk-only')
      await page.click('#onlyRisk')
    }
  }

  // ---------- change kinds and the selected list row ----------
  if (argv.includes('--tags')) {
    if (await page.$eval('#modal', (element) => !element.hidden)) await page.click('#modalCancel')
    if (await page.$eval('#panel', (element) => element.classList.contains('open'))) await page.click('#pClose')
    if (await page.$eval('#onlyRisk', (element) => element.checked)) await page.click('#onlyRisk')
    const tagReport = {}
    // centre the target first: a sticky header can cover an element scrolled to the top
    const clickC = async (sel) => {
      await page.$eval(sel, (element) => element.scrollIntoView({ block: 'center' }))
      await page.click(sel)
    }
    tagReport.aiTags = await page.evaluate(() =>
      window.__spyhop.S.model.files.reduce(
        (sum, file) => sum + file.tagsEff.blocks.flatMap((block) => block.tags).filter((tag) => tag.source === 'ai').length,
        0
      )
    )
    tagReport.counts = await page.evaluate(() => {
      const panelState = window.__spyhop.S
      const files = {}
      for (const file of panelState.model.files)
        for (const tagId of new Set(
          [...file.tagsEff.fileTags, ...file.tagsEff.blocks.flatMap((block) => block.tags)].map((tag) => tag.tag)
        ))
          files[tagId] = (files[tagId] ?? 0) + 1
      return files
    })
    tagReport.pills = await page.$$eval('.tpill', (elements) => elements.length)
    tagReport.groupTitles = await page.$$eval('.g-title', (elements) =>
      elements
        .map((element) => element.textContent)
        .filter((text) => /API|LOGIC|FMT/.test(text))
        .slice(0, 4)
    )
    await page.click('[data-tab="filters"]')
    await wait(150)
    tagReport.filterRows = await page.$$eval('#tagFilters tr', (elements) => elements.length)
    const nodes = () => page.$$eval('#gNodes g.node:not(.unchanged)', (elements) => elements.length)
    const all = await nodes()
    await clickC('[data-tagmode="only"][data-tagid="api"]')
    await wait(200)
    tagReport.onlyApi = { nodes: await nodes(), of: all, stored: storage.get('tagFilter') }
    await clickC('[data-tagmode="all"][data-tagid="api"]')
    await clickC('[data-tagmode="hide"][data-tagid="tests"]')
    await wait(200)
    tagReport.hideTests = await nodes()
    await clickC('[data-tagmode="all"][data-tagid="tests"]')
    // bulk: Hide all hides every file; one kind back; All resets; the status header likewise
    await clickC('#tagFilters [data-bulk="none"]')
    await wait(150)
    const bulk = {
      hideAll: await nodes(),
      state: await page.$eval('#tagFilters .bulk-mixed', (element) => element.textContent),
      stored: storage.get('tagFilter')?.hide?.length
    }
    await clickC('[data-tagmode="all"][data-tagid="api"]')
    await wait(150)
    bulk.apiBack = await nodes()
    bulk.apiFiles = tagReport.counts.api ?? 0
    bulk.mixed = await page.$eval('#tagFilters .bulk-mixed', (element) => element.textContent)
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
    tagReport.bulk = bulk
    await page.$eval('#tagFilters', (element) => element.scrollIntoView())
    await shot('tag-filters')
    // a file with api and logic chips, unified then split
    const pick = await page.evaluate(
      (want) => {
        const panelState = window.__spyhop.S
        if (want && panelState.model.files.some((file) => file.path === want))
          return panelState.model.files.find((file) => file.path === want).id
        const score = (file) => new Set(file.tagsEff.blocks.flatMap((block) => block.tags.map((tag) => tag.tag))).size
        return [...panelState.model.files]
          .filter((file) => !file.test)
          .sort((left, right) => score(right) - score(left) || right.tagsEff.blocks.length - left.tagsEff.blocks.length)[0].id
      },
      option('tags-file', demo ? 'libs/bookshelf/store/src/lib/reading-list.store.ts' : null)
    )
    await page.evaluate((id) => {
      window.__spyhop.select(id)
      window.__spyhop.openFile(id)
    }, pick)
    await wait(300)
    tagReport.diff = await page.evaluate(() => ({
      file: document.querySelector('#pTitle b')?.textContent,
      chips: [...document.querySelectorAll('#pBody .tchips .tchip')].map((chip) => chip.textContent),
      gutter: document.querySelectorAll('#pBody td.sg.tg').length
    }))
    const chip = await page.$('#pBody .tchips')
    if (chip) {
      await chip.click()
      tagReport.why = await page.$eval('#pMsg', (element) => element.textContent.slice(0, 300))
    }
    await shot('tags-unified')
    await page.click('#vSplit')
    await wait(200)
    tagReport.split = await page.evaluate(() => ({
      chips: document.querySelectorAll('#pBody table.split .tchip').length,
      bars: document.querySelectorAll('#pBody td.mid.tg').length
    }))
    await shot('tags-split')
    await page.click('#vUnified')
    if (await page.$eval('#panel', (element) => element.classList.contains('wide'))) await page.click('#pWide')
    // hide formatting: a formatting-only hunk folds, "show anyway" opens it
    const fmt = await page.evaluate(() => {
      const panelState = window.__spyhop.S
      // a file with a hunk whose every block is formatting-only
      return (
        panelState.model.files.find((file) => {
          const byH = new Map()
          for (const block of file.tagsEff.blocks) byH.set(block.h, [...(byH.get(block.h) ?? []), block])
          return [...byH.values()].some((blocks) => blocks.every((block) => block.tags.some((tag) => tag.tag === 'formatting')))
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
      tagReport.folded = await page.$$eval('#pBody tr.hcoll', (elements) => elements.length)
      await shot('tags-folded')
      const show = await page.$('#pBody [data-show-hunk]')
      if (show) {
        await show.click()
        await wait(150)
        tagReport.afterShow = await page.$$eval('#pBody tr.hcoll', (elements) => elements.length)
      }
      await clickC('[data-tagmode="all"][data-tagid="formatting"]')
    }
    // the tag filter is remembered across a reload
    await clickC('[data-tagmode="hide"][data-tagid="generated"]')
    await page.reload()
    await page.waitForFunction(() => window.__spyhop?.S.model, { timeout: 120000 })
    await wait(300)
    tagReport.persisted = await page.evaluate(() => [...window.__spyhop.S.filters.tagHide])
    await page.click('[data-tab="filters"]')
    await clickC('[data-tagmode="all"][data-tagid="generated"]')
    // the selected entry in the lists follows the map, both ways
    await page.click('[data-tab="order"]')
    await page.click('#fit')
    await wait(200)
    const listReport = {}
    const nLi = await page.$$eval('ol.order li', (elements) => elements.length)
    const pickN = Math.min(3, nLi)
    const third = await page.$eval(`ol.order li:nth-child(${pickN})`, (element) => element.dataset.id)
    await page.click(`ol.order li:nth-child(${pickN})`)
    await wait(200)
    listReport.listToMap = await page.evaluate(
      (id) => window.__spyhop.S.selected === id && !!document.querySelector(`#gNodes g.node.sel[data-id="${id}"]`),
      third
    )
    listReport.aria = await page.$eval('ol.order li.sel', (element) => [
      element.getAttribute('aria-selected'),
      element.getAttribute('aria-current')
    ])
    listReport.style = await page.$eval('ol.order li.sel', (element) => {
      const computedStyle = getComputedStyle(element)
      return {
        border: computedStyle.borderLeftWidth + ' ' + computedStyle.borderLeftColor,
        bg: computedStyle.backgroundColor,
        weight: computedStyle.fontWeight
      }
    })
    const hov = pickN === 1 ? 2 : 1
    if (nLi > 1) {
      await page.hover(`ol.order li:nth-child(${hov})`)
      listReport.hoverBg = await page.$eval(`ol.order li:nth-child(${hov})`, (element) => getComputedStyle(element).backgroundColor)
    }
    await shot('list-selected-light')
    await page.evaluate(() => window.__setTheme('dark'))
    await wait(150)
    await shot('list-selected-dark')
    await page.evaluate((themeMode) => window.__setTheme(themeMode), theme)
    await page.click('#pClose')
    // a node click selects its list entry and scrolls it into view
    const last = await page.$eval('ol.order li:last-child', (element) => element.dataset.id)
    await page.$eval('#side', (element) => (element.scrollTop = 0))
    await page.evaluate((id) => {
      const element = document.querySelector(`#gNodes g.node[data-id="${id}"]`)
      element?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    }, last)
    await wait(250)
    listReport.mapToList = await page.evaluate((id) => {
      const element = document.querySelector(`ol.order li[data-id="${id}"]`)
      const rect = element.getBoundingClientRect()
      const side = document.querySelector('#side').getBoundingClientRect()
      return (
        element.classList.contains('sel') &&
        element.getAttribute('aria-selected') === 'true' &&
        rect.top >= side.top - 1 &&
        rect.bottom <= side.bottom + 1
      )
    }, last)
    await page.click('#pClose')
    await page.keyboard.press('Escape')
    await wait(100)
    listReport.escapeClears = await page.$$eval('ol.order li.sel, ol.order li[aria-selected]', (elements) => elements.length === 0)
    tagReport.list = listReport
    result.tags = tagReport
  }

  // --flow: the Flow tab (alpha): the diff chain, a selected function, the whole app; light and dark
  if (argv.includes('--flow')) {
    const flowReport = {}
    // room for the graph: no diff drawer, no lists
    await page.evaluate(() => {
      if (document.querySelector('#panel')?.classList.contains('open')) document.querySelector('#pClose')?.click()
      if (!document.querySelector('#app')?.classList.contains('side-closed')) document.querySelector('#sideBtn')?.click()
    })
    await wait(200)
    const startedAt = Date.now()
    await page.click('#vFlow')
    await page.waitForFunction(
      () => {
        const debug = window.__spyhop.flow?.()
        return (debug?.M && debug?.L) || document.querySelector('#flState .err')
      },
      { timeout: 240000 }
    )
    await wait(300)
    flowReport.err = await page.$eval('#flState', (element) => (element.querySelector('.err') ? element.innerText.trim() : ''))
    flowReport.firstShowMs = Date.now() - startedAt
    const stats = () =>
      page.evaluate(() => {
        const debug = window.__spyhop.flow()
        const flow = debug.M
        const name = (i) => (flow.nodes[i].c ? `${flow.nodes[i].c}.` : '') + flow.nodes[i].n
        return {
          view: debug.st.view,
          rows: debug.L.rows.length,
          arrows: debug.L.edges.length,
          functions: flow.nodes.length,
          changed: flow.changed.map(name),
          built: flow.meta.built,
          timings: flow.meta.timings,
          counts: {
            edgesPerKind: flow.meta.counts?.edgesPerKind,
            scopedFiles: flow.meta.counts?.scopedFiles,
            programFiles: flow.meta.counts?.programFiles
          },
          drawn: debug.L.rows.filter((row) => row.id.startsWith('n:')).map((row) => name(Number(row.id.slice(2)))),
          stat: document.querySelector('#flStat')?.textContent ?? '',
          notice: document.querySelector('.fl-notice')?.textContent.trim() ?? '',
          alphaTab: document.querySelector('#vFlow')?.textContent.trim() ?? ''
        }
      })
    flowReport.chain = await stats()
    await shot('flow-chain')
    // select the changed service method: callers and callees light up, the side panel shows it
    const target = await page.evaluate(() => {
      const debug = window.__spyhop.flow()
      const flow = debug.M
      const i = flow.nodes.findIndex((node) => node.c === 'RatingService' && node.n === 'rate')
      return i >= 0 ? i : flow.changed[0]
    })
    await page.evaluate((i) => window.__spyhop.flow().focusFn(i), target)
    await wait(300)
    flowReport.selected = await page.evaluate(() => ({
      title: document.querySelector('#flSide h2')?.textContent ?? '',
      lit: document.querySelectorAll('#flVp .fl-n.fl-hl').length,
      buttons: [...document.querySelectorAll('#flSide button')].map((button) => button.textContent.trim()).slice(0, 6),
      diff: !!document.querySelector('#flSide pre.fl-diff')
    }))
    await shot('flow-selected')
    // Make comment: the drawer opens on the function's changed lines with a draft composer
    if (flowReport.selected.buttons.some((button) => /Make comment/.test(button))) {
      await page.evaluate(() =>
        [...document.querySelectorAll('#flSide button')].find((button) => /Make comment/.test(button.textContent))?.click()
      )
      await wait(400)
      flowReport.comment = await page.evaluate(() => ({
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
    flowReport.all = await stats()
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
    await page.evaluate((themeMode) => window.__setTheme(themeMode), theme)
    // the sidebar's width: the side panel goes under the graph
    await page.setViewport({ width: 460, height: 900 })
    await wait(300)
    await page.evaluate(() => window.__spyhop.flow().fitTo(['root']))
    await shot('flow-narrow')
    flowReport.narrow = await page.evaluate(() => ({
      sideBelow:
        document.querySelector('#flSide').getBoundingClientRect().top > document.querySelector('.fl-stage').getBoundingClientRect().top + 50
    }))
    await page.setViewport({ width: 1440, height: 900 })
    await page.evaluate(() => window.__spyhop.flow().select(null))
    result.flow = flowReport
  }
  if (argv.includes('--panel-doc'))
    result.panelDoc = await page.evaluate(() => ({
      surface: document.documentElement.dataset.surface ?? 'panel',
      workspaces: window.__spyhop.S.workspaces.length,
      mr: window.__spyhop.S.model?.data.mr?.iid ?? null
    }))
  // ---------- editor tab (the page as a custom editor of a .spyhop pointer) ----------
  if (argv.includes('--tab')) {
    result.tab = await page.evaluate(() => ({
      surface: document.documentElement.dataset.surface,
      pinHidden: document.querySelector('#pinBtn').hidden,
      mr: window.__spyhop.S.model?.data.mr?.iid ?? null,
      workspaceId: window.__spyhop.S.workspaceId,
      pinned: window.__spyhop.S.pinned
    }))
    result.tabStoredPin = storage.get('pinned') ?? null
    await page.setViewport({ width: 1800, height: 1000 })
    if (await page.$eval('#panel', (element) => element.classList.contains('open'))) await page.click('#pClose')
    await page.keyboard.press('Escape')
    await page.click('#fit')
    await wait(200)
    await shot('tab')
    await page.setViewport({ width: 1440, height: 900 })
  }

  // ---------- pop out: the same view from the worker's 127.0.0.1 server in another page ----------
  if (argv.includes('--popout')) {
    if (await page.$eval('#panel', (element) => element.classList.contains('open'))) await page.click('#pClose')
    if (argv.includes('--dark-pop')) {
      await page.evaluate(() => window.__setTheme('dark'))
      await wait(150)
    }
    await page.click('#popBtn')
    await page.waitForFunction(() => document.querySelector('#popUrl') || /Could not/.test(document.querySelector('#popMsg').textContent), {
      timeout: 20000
    })
    await shot('popout-button')
    const popoutReport = {
      url: popUrls[popUrls.length - 1] ?? null,
      link: await page.$eval('#popUrl', (element) => element.value).catch(() => null)
    }
    const pop = await browser.newPage()
    const popOrigin = new URL(popoutReport.url).origin
    popoutReport.foreign = []
    popoutReport.errors = []
    pop.on('request', (request) => {
      if (!request.url().startsWith(popOrigin) && !request.url().startsWith('data:')) popoutReport.foreign.push(request.url())
    })
    pop.on('pageerror', (event) => popoutReport.errors.push(event.message))
    await pop.setViewport({ width: 1600, height: 950 })
    await pop.goto(popoutReport.url)
    await pop.waitForFunction(() => window.__spyhop?.S.model || document.querySelector('#state .err'), { timeout: 180000 })
    await wait(800)
    popoutReport.state = await pop.evaluate(() => ({
      surface: document.documentElement.dataset.surface,
      mr: window.__spyhop.S.model?.data.mr?.iid ?? null,
      files: window.__spyhop.S.model?.files.length,
      popBtnHidden: document.querySelector('#popBtn').hidden,
      mode: document.documentElement.dataset.mode,
      orcaBg: getComputedStyle(document.documentElement).getPropertyValue('--orca-background').trim()
    }))
    await pop.screenshot({ path: path.join(outDir, `${label}-popout.png`) })
    result.shots.push(path.join(outDir, `${label}-popout.png`))
    // the same features: open a file, write a draft (fake GitLab), the confirmation before publishing
    const fid = await pop.evaluate(
      () => window.__spyhop.S.model.files.find((file) => (file.hunks ?? []).some((hunk) => hunk.lines.some((line) => line[0] === '+')))?.id
    )
    await pop.evaluate((id) => {
      window.__spyhop.select(id)
      window.__spyhop.openFile(id)
    }, fid)
    await wait(300)
    const lineCell = await pop.$('#pBody table.diff tr.a td.ln-new')
    if (lineCell && popoutReport.state.mr) {
      await lineCell.click()
      await pop.type('[data-composer] textarea', 'Draft from the popped-out window.')
      await pop.click('[data-cm-save]')
      await pop.waitForFunction(() => document.querySelector('#pBody .draft'), { timeout: 30000 })
      await pop.click('#reviewBtn')
      await pop.click('#submitReview')
      await pop.waitForSelector('#modal:not([hidden])')
      await wait(200)
      popoutReport.confirm = await pop.$eval('#modalBody', (element) => element.innerText.slice(0, 200))
      await pop.screenshot({ path: path.join(outDir, `${label}-popout-confirm.png`) })
      result.shots.push(path.join(outDir, `${label}-popout-confirm.png`))
      await pop.click('#modalCancel')
    }
    // the theme captured at pop-out time, with the light / dark toggle
    await pop.click('#themeBtn')
    await wait(150)
    popoutReport.toggled = await pop.evaluate(() => document.documentElement.dataset.mode)
    await pop.screenshot({ path: path.join(outDir, `${label}-popout-toggled.png`) })
    result.shots.push(path.join(outDir, `${label}-popout-toggled.png`))
    await pop.close()
    result.popout = popoutReport
  }

  if (shots.has('dark')) {
    await page.click('#pClose')
    await page.evaluate(() => window.__setTheme('dark'))
    await wait(150)
    result.darkFollows = await page.evaluate(
      () => document.documentElement.dataset.mode === 'dark' && document.documentElement.dataset.tokens === 'orca'
    )
    await shot('dark')
    await page.evaluate((themeMode) => window.__setTheme(themeMode), theme)
  }
  // theme override is kept in the plugin's storage
  await page.click('#themeBtn')
  result.themeStored = storage.get('theme')
  await page.click('#themeBtn')
  await page.click('#themeBtn')
  if (shots.has('narrow')) {
    await page.setViewport({ width: 460, height: 900 })
    await wait(200)
    if (!(await page.$eval('#app', (element) => element.classList.contains('side-closed')))) await page.click('#sideBtn')
    await page.click('#fit')
    await wait(100)
    await shot('narrow')
    await page.click('#sideBtn')
    await wait(150)
    await page.$eval('[data-tab="order"]', (element) => element.click())
    await page.$eval('#side', (element) => (element.scrollTop = 0))
    await wait(150)
    await shot('narrow-lists')
  }
} catch (error) {
  result.errors.push(String(error?.stack ?? error))
} finally {
  await browser.close()
  server.close()
  fs.rmSync(worker.deps.cacheDir, { recursive: true, force: true })
}
result.glabWritesFaked = fake.writes.length
if (ghMock) result.ghWritesFaked = ghMock.writes().length
console.log(JSON.stringify(result, null, 1))
process.exit(result.errors.length || result.external.length ? 1 : 0)
