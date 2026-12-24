#!/usr/bin/env node
// Records the README demo video: the real worker and panel page on the made-up bookshelf demo
// (tools/demo-repo.mjs: mocked GitLab MR !42, mocked risk result, no network), driven like a
// review in Playwright's Chromium with a drawn cursor and captions, at 1440x900.
//
//   node tools/demo-video.mjs [--out docs/demo] [--playwright <node_modules dir with playwright>]
//
// Needs playwright (with its Chromium: `npx playwright install chromium`), a TypeScript package
// (SPYHOP_TYPESCRIPT or resolvable from here) and ffmpeg on PATH. Writes spyhop-demo.mp4 (H.264)
// and spyhop-demo.gif (a short preview) to --out. Nothing is published: GitLab writes go to an
// in-memory fake and the Submit review confirmation is cancelled.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = path.dirname(fileURLToPath(import.meta.url))
const pluginDir = path.resolve(here, '..')
const argv = process.argv.slice(2)
const opt = (n, d) => (argv.includes(`--${n}`) ? argv[argv.indexOf(`--${n}`) + 1] : d)
const outDir = path.resolve(opt('out', path.join(pluginDir, 'docs', 'demo')))
const pwDir = opt('playwright', process.env.PLAYWRIGHT_DIR ?? path.join(process.cwd(), 'node_modules'))
const { chromium } = createRequire(path.join(pwDir, 'x.js'))('playwright')
fs.mkdirSync(outDir, { recursive: true })

// ---------- the demo repository, in a neutral temp path ----------
const { makeDemoRepo, demoGitlab, DEMO, DEMO_RISK } = await import(pathToFileURL(path.join(here, 'demo-repo.mjs')).href)
const demoParent = path.join('/tmp', `spyhop-demo-${process.pid}`)
fs.rmSync(demoParent, { recursive: true, force: true })
const demo = makeDemoRepo(path.join(demoParent, 'bookshelf'))
const answer = demoGitlab(demo)

// ---------- the real worker behind a stand-in host ----------
const worker = await import(pathToFileURL(path.join(pluginDir, 'src', 'worker.ts')).href)
worker.deps.cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-video-cache-'))
const { makeRun } = await import(pathToFileURL(path.join(pluginDir, 'src', 'core', 'exec.ts')).href)
const realRun = makeRun()
const drafts = []
let nextId = 900001
worker.deps.run = (cmd, args, cwd) => {
  if (cmd === 'git' && args[0] === 'fetch') return ''
  if (cmd !== 'glab') return realRun(cmd, args, cwd)
  const endpoint = args[args.length - 1]
  const xi = args.indexOf('-X')
  const method = xi >= 0 ? args[xi + 1] : 'GET'
  const ii = args.indexOf('--input')
  const body = ii >= 0 ? JSON.parse(fs.readFileSync(args[ii + 1], 'utf8')) : null
  if (endpoint.includes('/draft_notes')) {
    if (method === 'GET') return JSON.stringify(drafts)
    if (method === 'POST' && endpoint.endsWith('/draft_notes')) {
      const d = {
        id: nextId++,
        note: body.note,
        position: body.position ?? null,
        discussion_id: body.in_reply_to_discussion_id ?? null,
        resolve_discussion: !!body.resolve_discussion
      }
      drafts.push(d)
      return JSON.stringify(d)
    }
    throw new Error(`demo: refused ${method} ${endpoint}`)
  }
  if (method !== 'GET') throw new Error(`demo: refused ${method} ${endpoint}`)
  const a = answer(endpoint)
  if (a === undefined) throw new Error(`glab: 404 Not Found (${endpoint})`)
  return JSON.stringify(a)
}
worker.deps.openUrl = () => {}
worker.deps.orcaCli = { exe: '/fake/orca', run: () => JSON.stringify({ ok: true, result: { opened: true } }) }
worker.deps.claude = async (_args, stdin) => {
  await new Promise((r) => setTimeout(r, 2500))
  const asked = /## FILES TO RATE\n([\s\S]*?)\n\n## Diffs/
    .exec(stdin)[1]
    .split('\n')
    .map((l) => l.replace(/^- /, ''))
  const files = asked.map((p) => ({ path: p, ...(DEMO_RISK.files[p] ?? { risk: 'low', findings: [] }) }))
  return JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    total_cost_usd: 0,
    structured_output: { summary: DEMO_RISK.summary, files }
  })
}
const handlers = new Map()
const storage = new Map()
let page = null
const wsId = `demo::${demo.root}`
const botHome = path.join(demoParent, 'chat-home')
const rows = [
  {
    id: wsId,
    kind: 'worktree',
    name: 'bookshelf',
    path: demo.root,
    branch: DEMO.branch,
    hostId: 'local',
    status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: Date.now() - 60000 }
  },
  {
    id: `bot::${botHome}`,
    kind: 'folder',
    name: 'chat-home',
    path: botHome,
    branch: null,
    hostId: null,
    status: { state: 'active', unread: false, terminalCount: 1, lastActivityAt: Date.now() }
  }
]
worker.default({
  api: { major: 1, minor: 10 },
  panels: {
    handle: (name, fn) => (handlers.set(name, fn), { dispose() {} }),
    post: (event, payload) => page?.evaluate(([e, p]) => window.__post(e, p), [event, payload]).catch(() => {})
  },
  host: {
    call: async (method, params) => {
      if (method === 'workspace.readContext') return { workspaceId: wsId, branch: DEMO.branch, displayName: 'bookshelf', terminals: [] }
      if (method === 'workspace.list')
        return { workspaces: rows.map((r) => (params?.includeStatus ? r : { ...r, status: undefined })), truncated: false }
      if (method === 'editor.open' || method === 'workspace.open') return { opened: true }
      throw Object.assign(new Error(`not in demo: ${method}`), { code: 'unknown_method' })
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
  log: () => {}
})

// ---------- the plugin folder on 127.0.0.1 ----------
const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }
const server = http.createServer((req, res) => {
  const p = path.join(pluginDir, decodeURIComponent(new URL(req.url, 'http://x').pathname))
  if (!p.startsWith(pluginDir) || !fs.existsSync(p) || fs.statSync(p).isDirectory()) return void res.writeHead(404).end()
  res.writeHead(200, { 'content-type': MIME[path.extname(p)] ?? 'application/octet-stream' }).end(fs.readFileSync(p))
})
await new Promise((r) => server.listen(0, '127.0.0.1', r))
const origin = `http://127.0.0.1:${server.address().port}`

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

const W = 1440
const H = 900
const videoTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-video-'))
const browser = await chromium.launch()
const context = await browser.newContext({
  viewport: { width: W, height: H },
  deviceScaleFactor: 1,
  recordVideo: { dir: videoTmp, size: { width: W, height: H } }
})
page = await context.newPage()
const external = []
const errors = []
page.on('request', (r) => !r.url().startsWith(origin) && !r.url().startsWith('data:') && external.push(r.url()))
page.on('pageerror', (e) => errors.push(e.message))
await page.exposeFunction('__bridge', async (name, input) => {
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
await page.addInitScript(
  ({ tokens, ctx }) => {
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
    document.addEventListener('DOMContentLoaded', () => {
      window.__setTheme('light')
      // a drawn cursor and click ripples (recorded videos have no cursor), and a caption bar
      const st = document.createElement('style')
      st.textContent = `#demo-cursor{position:fixed;z-index:2147483647;left:0;top:0;width:22px;height:22px;pointer-events:none;transform:translate(-3px,-2px);transition:none}
#demo-cursor svg{filter:drop-shadow(0 1px 2px rgba(0,0,0,.45))}
.demo-ripple{position:fixed;z-index:2147483646;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:3px solid #f59e0b;pointer-events:none;animation:demoRipple .6s ease-out forwards}
@keyframes demoRipple{from{transform:scale(.3);opacity:1}to{transform:scale(1.6);opacity:0}}
#demo-caption{position:fixed;z-index:2147483645;left:50%;bottom:28px;transform:translateX(-50%);max-width:900px;padding:10px 18px;border-radius:10px;background:rgba(17,24,39,.88);color:#fff;font:600 17px/1.35 -apple-system,BlinkMacSystemFont,'Segoe UI',sans-serif;box-shadow:0 6px 24px rgba(0,0,0,.3);pointer-events:none;opacity:0;transition:opacity .35s}
#demo-caption.on{opacity:1}#demo-caption small{display:block;font-weight:400;font-size:14px;opacity:.85}`
      document.head.appendChild(st)
      const c = document.createElement('div')
      c.id = 'demo-cursor'
      c.innerHTML =
        '<svg width="22" height="22" viewBox="0 0 24 24"><path d="M4 2l15 11-7 1 4 8-3 1-4-8-5 5z" fill="#111" stroke="#fff" stroke-width="1.5" stroke-linejoin="round"/></svg>'
      document.body.appendChild(c)
      const cap = document.createElement('div')
      cap.id = 'demo-caption'
      document.body.appendChild(cap)
      addEventListener(
        'mousemove',
        (e) => {
          c.style.left = e.clientX + 'px'
          c.style.top = e.clientY + 'px'
        },
        true
      )
      addEventListener(
        'mousedown',
        (e) => {
          const r = document.createElement('div')
          r.className = 'demo-ripple'
          r.style.left = e.clientX + 'px'
          r.style.top = e.clientY + 'px'
          document.body.appendChild(r)
          setTimeout(() => r.remove(), 700)
        },
        true
      )
    })
    Object.defineProperty(window, 'localStorage', {
      get() {
        throw new Error('localStorage used')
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
      shell: { openExternal: async () => ({ opened: false, reason: 'cancelled' }) }
    }
  },
  { tokens: TOKENS, ctx: { workspaceId: wsId, branch: DEMO.branch, displayName: 'bookshelf', terminals: [] } }
)

// ---------- helpers: paced like a person ----------
const wait = (ms) => page.waitForTimeout(ms)
let cur = { x: W / 2, y: H / 2 }
async function moveTo(x, y, ms = 600) {
  const steps = Math.max(8, Math.round(ms / 16))
  await page.mouse.move(x, y, { steps })
  cur = { x, y }
}
async function centerOf(sel) {
  const el = page.locator(sel).first()
  await el.waitFor({ state: 'visible', timeout: 30000 })
  await el.scrollIntoViewIfNeeded()
  const b = await el.boundingBox()
  return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
}
async function click(sel, { pause = 700, ms = 650 } = {}) {
  const p = await centerOf(sel)
  await moveTo(p.x, p.y, ms)
  await wait(180)
  await page.mouse.down()
  await wait(90)
  await page.mouse.up()
  await wait(pause)
}
async function caption(title, sub = '') {
  await page.evaluate(
    ([t, s]) => {
      const c = document.getElementById('demo-caption')
      c.innerHTML = `${t}${s ? `<small>${s}</small>` : ''}`
      c.classList.add('on')
    },
    [title, sub]
  )
  await wait(1400)
}
const hideCaption = () => page.evaluate(() => document.getElementById('demo-caption').classList.remove('on'))
const S = (fn, arg) => page.evaluate(fn, arg)

// ---------- the review ----------
const t0 = Date.now()
await page.goto(`${origin}/src/panel.html`)
await page.waitForFunction(() => window.__spyhop?.S.m, null, { timeout: 120000 })
await moveTo(900, 520, 10)
await wait(800)

// 1) the map: zoom and pan
await caption('Rise above the diff', 'Merge request !42 as a map: files in layer columns, with imports and a review order')
await wait(1200)
await moveTo(860, 330, 700)
for (let i = 0; i < 4; i++) {
  await page.mouse.wheel(0, -160)
  await wait(180)
}
await wait(600)
await page.mouse.down()
await moveTo(700, 420, 900)
await page.mouse.up()
await wait(700)
await click('#fit', { pause: 900 })

// 2) a file from the review order, sticky selection with its edges
await caption('Start where the review order says', 'Selecting a file keeps it and its imports highlighted; the rest dims')
await click('[data-tab="order"]', { pause: 300 })
await click('ol.order li:nth-child(2)', { pause: 1600 })
await hideCaption()

// 3) unified, then split, change-kind tags, filters
await caption('Every change block gets a kind', 'API contract, logic, formatting, docs, tests, config… in unified or side-by-side diffs')
await wait(1000)
await click('#vSplit', { pause: 2200 })
const tagged = await S(() => {
  const r = document.querySelector('#pBody .tchip')?.getBoundingClientRect()
  return r ? { x: r.x + r.width / 2, y: r.y + r.height / 2 } : null
})
if (tagged) {
  await moveTo(tagged.x, tagged.y, 700)
  await wait(1400)
}
await click('#vUnified', { pause: 500 })
await click('#pClose', { pause: 500 })
await caption('Filter on change kinds', 'Hide all, then show only the files that change an API contract')
await click('[data-tab="filters"]', { pause: 600 })
await click('#tagFilters [data-bulk="none"]', { pause: 900 })
await click('[data-tagmode="only"][data-tagid="api"]', { pause: 1800 })
await click('#tagFilters [data-bulk="all"]', { pause: 800 })
await hideCaption()

// 4) risk analysis
await caption('Analyse risks, only when you ask', 'Your local Claude Code rates each file; you confirm what is sent first')
await click('#riskBtn', { pause: 600 })
await page.locator('#riskRun:not([disabled])').waitFor({ timeout: 30000 })
await click('#riskRun', { pause: 1800 })
await click('#modalOk', { pause: 400 })
await page.waitForFunction(() => window.__spyhop.S.risk, null, { timeout: 60000 })
await wait(600)
await click('#fit', { pause: 2000 })
await caption(
  'One box per finding, on its lines',
  'Risk, Why and Check, with a confidence; the high and medium files are outlined on the map'
)
const storeId = await S(() => window.__spyhop.S.m.files.find((f) => f.path.endsWith('reading-list.store.ts')).id)
await click(`#gNodes g.node[data-id="${storeId}"]`, { pause: 900 })
await S(() => document.querySelector('#pBody .finding')?.scrollIntoView({ block: 'center', behavior: 'smooth' }))
await wait(2600)

// 5) a comment from the finding, the draft review, the Submit confirmation (cancelled)
await caption('Turn a finding into a review comment', 'Make comment drafts it on the whole range; drafts stay private until you submit')
await click('#pBody .finding [data-risk-comment]', { pause: 1800 })
await click('[data-cm-save]', { pause: 1200 })
await click('#pClose', { pause: 500 })
await click('[data-tab="review"]', { pause: 1500 })
await click('#submitReview', { pause: 2600 })
await click('#modalCancel', { pause: 700 })
await hideCaption()

// 6) resize the sidebars, dark mode
await caption('Make room, and switch theme', 'Drag the sidebar edge; light or dark follows Orca, or pick one')
const h = await centerOf('#sideHandle')
await moveTo(h.x, h.y, 600)
await page.mouse.down()
await moveTo(h.x + 140, h.y, 900)
await page.mouse.up()
await wait(900)
await click('#themeBtn', { pause: 400 })
const mode = await S(() => document.documentElement.dataset.mode)
if (mode !== 'dark') await click('#themeBtn', { pause: 400 })
await wait(1200)

// 7) end on the map
await click('#fit', { pause: 600 })
await caption('Spyhop', 'Rise above the diff. github.com/flock-community/orca-spyhop')
await moveTo(1180, 760, 900)
await wait(3000)
const seconds = Math.round((Date.now() - t0) / 1000)

// frames to check before publishing: no local paths, no client content
const visibleText = await S(() => document.body.innerText)
const video = page.video()
await context.close()
await browser.close()
server.close()
const webm = await video.path()

// ---------- mp4 (H.264) and a GIF preview ----------
const mp4 = path.join(outDir, 'spyhop-demo.mp4')
const gif = path.join(outDir, 'spyhop-demo.gif')
execFileSync('ffmpeg', [
  '-y',
  '-loglevel',
  'error',
  '-i',
  webm,
  '-c:v',
  'libx264',
  '-preset',
  'slow',
  '-crf',
  opt('crf', '30'),
  '-pix_fmt',
  'yuv420p',
  '-movflags',
  '+faststart',
  '-an',
  mp4
])
const from = opt('gif-from', '38')
const len = opt('gif-length', '22')
const palette = path.join(videoTmp, 'palette.png')
const vf = `fps=10,scale=${opt('gif-width', '760')}:-1:flags=lanczos`
execFileSync('ffmpeg', [
  '-y',
  '-loglevel',
  'error',
  '-ss',
  from,
  '-t',
  len,
  '-i',
  webm,
  '-vf',
  `${vf},palettegen=max_colors=128:stats_mode=diff`,
  palette
])
execFileSync('ffmpeg', [
  '-y',
  '-loglevel',
  'error',
  '-ss',
  from,
  '-t',
  len,
  '-i',
  webm,
  '-i',
  palette,
  '-lavfi',
  `${vf}[x];[x][1:v]paletteuse=dither=bayer:bayer_scale=4:diff_mode=rectangle`,
  gif
])
fs.copyFileSync(webm, path.join(videoTmp, 'raw.webm'))
const size = (p) => `${(fs.statSync(p).size / 1024 / 1024).toFixed(2)} MB`
console.log(
  JSON.stringify(
    {
      seconds,
      mp4,
      mp4Size: size(mp4),
      gif,
      gifSize: size(gif),
      raw: path.join(videoTmp, 'raw.webm'),
      errors,
      external,
      localPathsOnPage: /\/Users\//.test(visibleText)
    },
    null,
    1
  )
)
fs.rmSync(demoParent, { recursive: true, force: true })
process.exit(errors.length || external.length ? 1 : 0)
