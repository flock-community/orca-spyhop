// The panel's view logic (src/view/logic.js) on the fixture model, and static checks of the panel
// page: it loads only its own files, never uses localStorage / sessionStorage, and makes no requests.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import * as V from '../src/view/logic.js'
import { makeRun } from '../src/core/exec.ts'
import { loadTypescript, makeModel, resolveRepo, resolveTarget } from '../src/core/load.ts'
import { findTypescriptDir, makeFixtureRepo } from './fixture.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const noMatch = (text: string, re: RegExp, message?: string) => assert.ok(!re.test(text), message ?? `unexpected ${re}`)
const read = (p: string) => fs.readFileSync(path.join(root, p), 'utf8')

function fixtureModel() {
  const fx = makeFixtureRepo()
  try {
    const run = makeRun()
    const repo = resolveRepo(fx.root, run)
    const t = resolveTarget({ mode: 'branch' }, repo, null, run)
    return JSON.parse(JSON.stringify(makeModel(repo.root, t, loadTypescript(repo.root).ts, run)))
  } finally {
    fx.dispose()
  }
}

test('layout, filters, collapse and edges on the fixture model', () => {
  if (!findTypescriptDir()) {
    console.log('SKIP: no TypeScript found; set SPYHOP_TYPESCRIPT')
    return
  }
  const m = V.prepare(fixtureModel())
  const filt = V.defaultFilters()
  const all = V.computeLayout(m, filt, new Set())
  // every changed file and every imported unchanged file gets a node
  assert.equal(all.pos.size, m.all.length)
  const groups = all.boxes.filter((b: any) => b.kind === 'g').map((b: any) => b.cat)
  assert.deepEqual(groups, ['models', 'store', 'ui', 'translations', 'e2e'])
  // columns go left to right in COLS order
  const x = (cat: string) => all.boxes.find((b: any) => b.id === `g:${cat}`).x
  assert.ok(x('models') < x('store') && x('store') < x('ui'))

  // filters
  const noTests = { ...V.defaultFilters(), hideTests: true }
  assert.equal(V.computeLayout(m, noTests, new Set()).pos.size, all.pos.size - 2)
  const onlyAdded = { ...V.defaultFilters(), st: new Set(['added']) }
  assert.ok([...V.computeLayout(m, onlyAdded, new Set()).pos.keys()].every((id) => m.byId.get(id).status === 'added'))
  const noI18n = { ...V.defaultFilters(), hideI18n: true }
  assert.ok(![...V.computeLayout(m, noI18n, new Set()).pos.keys()].some((id) => m.byId.get(id).category === 'translations'))

  // collapse a group: its nodes disappear but stay anchored for edges
  const collapsed = V.computeLayout(m, filt, new Set(['g:models']))
  const item = m.files.find((f: any) => f.path.endsWith('models/src/lib/item.ts'))
  assert.equal(collapsed.pos.has(item.id), false)
  assert.equal(collapsed.anchors.get(item.id)?.id, 'g:models')
  const edges = V.edgePaths(m, collapsed, filt)
  assert.ok(
    edges.some((e: any) => e.ends.includes(item.id)),
    'edges reach the collapsed group'
  )
  assert.ok(V.edgePaths(m, all, filt).every((e: any) => /^M[\d.-]+,[\d.-]+ C/.test(e.d)))

  // search highlights by path or symbol name
  assert.equal(V.matches(item, { ...filt, q: 'item' }), true)
  assert.equal(V.matches(item, { ...filt, q: 'zzz' }), false)
})

test('drawer HTML: symbols, member diffs, escaping and the changed line to open', () => {
  if (!findTypescriptDir()) return
  const m = V.prepare(fixtureModel())
  const item = m.files.find((f: any) => f.path.endsWith('models/src/lib/item.ts'))
  const body = V.fileBodyHtml(m, item)
  assert.match(body, /Symbols \(1 changed, 1 unchanged\)/)
  assert.match(body, /data-sym="Item"/)
  assert.match(body, /<h3>Diff<\/h3><table class="diff">/)
  assert.match(body, /Used by \(3\)/)
  // the first added line is where "Open in editor" goes; for a symbol, its first added line
  assert.equal(V.changedLine(item), 3)
  const iface = item.symbols.find((s: any) => s.name === 'Item')
  assert.equal(V.changedLine(item, iface), 3)
  const sym = V.symbolBodyHtml(item, iface)
  assert.match(sym, /data-mh="4,4"/) // the added price field links to its own lines
  const priceOnly = V.diffTable(item, V.keepInRanges([4, 4], null))
  assert.match(priceOnly, /price/)
  noMatch(priceOnly, /name: string/)

  // HTML in code is escaped, never injected
  const evil = { lang: 'ts', hunks: [{ header: '@@ -1 +1 @@', lines: [['+', null, 1, '<img src=x onerror=alert(1)>']] }] }
  noMatch(V.diffTable(evil, null), /<img/)
  assert.equal(V.escapeHtml('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;')

  // lists: review order, symbol list search, totals badge
  const order = V.orderHtml(m, V.defaultFilters())
  const ids = [...order.matchAll(/data-id="(f\d+)"/g)].map((x) => x[1])
  assert.deepEqual(
    ids,
    [...m.files].sort((a: any, b: any) => a.order - b.order).map((f: any) => f.id)
  )
  const syms = V.symbolListHtml(m, { ...V.defaultFilters(), q: 'select' })
  assert.match(syms, /selectItems/)
  noMatch(syms, /ItemCardComponent/)
  assert.match(V.totalsHtml(m.data), /✓ matches git diff --stat/)
  assert.match(V.statsHtml(m), /Models \/ types/)
})

test('panel page: own files only, plugin storage only, no network', () => {
  const html = read('src/panel.html')
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((x) => x[1])
  assert.deepEqual(
    refs.filter((r) => !r.startsWith('./') && r !== 'data:,'),
    []
  )
  for (const r of refs.filter((x) => x.startsWith('./'))) assert.ok(fs.existsSync(path.join(root, 'src', r)), r)
  for (const f of ['src/view/main.js', 'src/view/logic.js', 'src/view/review.js', 'src/view/resize.js', 'src/view/panel.css']) {
    const src = read(f)
    noMatch(src, /\blocalStorage\b|\bsessionStorage\b|indexedDB|document\.cookie/, `${f}: sandboxed frames block browser storage`)
    noMatch(src, /\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|https?:\/\/(?!www\.w3\.org)/, `${f}: no network`)
  }
  // the worker talks to GitLab only through `glab api` (no HTTP client of its own)
  for (const f of [
    'src/worker.ts',
    'src/extras.ts',
    'src/core/load.ts',
    'src/core/exec.ts',
    'src/core/model.ts',
    'src/core/gitlab.ts',
    'src/core/risk.ts',
    'src/core/open.ts'
  ]) {
    const src = read(f)
    noMatch(src, /from 'node:(https?|net|tls|dgram)'|\bfetch\(|XMLHttpRequest/, `${f}: no network of its own`)
  }
  noMatch(read('src/core/load.ts'), /'(-X|--method)'|'(POST|PUT|PATCH|DELETE)'/, 'glab api is only used for GETs')
  // GitLab writes exist only in core/gitlab.ts, behind its endpoint allowlist; the rest only reads
  for (const f of ['src/worker.ts', 'src/extras.ts', 'src/core/workspaces.ts', 'src/core/risk.ts', 'src/core/open.ts'])
    noMatch(read(f), /'-X'|'--method'|\.send\('(POST|PUT|DELETE)'/, `${f}: no direct glab writes`)
  assert.match(read('src/core/gitlab.ts'), /WRITE_ENDPOINT\.test\(endpoint\)/)
  // the risk analysis runs claude without tools
  assert.match(read('src/core/risk.ts'), /'--tools',\s*''/)
})

test('workspace picker: default choice, grouping, search, labels', () => {
  const ws = (id: string, project: string, lastActivityAt: number, mr: number | null, path = `/w/${id}`) => ({
    id,
    name: `ws ${id}`,
    project,
    path,
    branch: `feat/${id}`,
    lastActivityAt,
    mr: mr ? { iid: mr, title: `MR ${mr}`, target: 'master' } : null
  })
  const list = [ws('a', 'Webshop', 30, null), ws('b', 'Webshop', 20, 42), ws('c', 'webshop-api', 25, 108), ws('d', 'dashboard', 40, null)]
  // last picked wins (by id, or by folder when the id changed)
  assert.equal(V.chooseWorkspace(list, { picked: { id: 'b', path: '/w/b' }, focusedId: 'a' }), 'b')
  assert.equal(V.chooseWorkspace(list, { picked: { id: 'old-id', path: '/w/d' }, focusedId: null }), 'd')
  // else the most recently active one with an open MR (not merely the most recent)
  assert.equal(V.chooseWorkspace(list, { picked: null, focusedId: 'a' }), 'c')
  // else the focused one, else the most recent
  const noMr = list.map((w) => ({ ...w, mr: null }))
  assert.equal(V.chooseWorkspace(noMr, { picked: { id: 'gone' }, focusedId: 'a' }), 'a')
  assert.equal(V.chooseWorkspace(noMr, { picked: null, focusedId: 'bot' }), 'd')
  assert.equal(V.chooseWorkspace([], { picked: null, focusedId: null }), null)

  const html = V.workspaceMenuHtml(list, '', 'b', 'a')
  const projects = [...html.matchAll(/class="ws-proj">([^<]+)</g)].map((x) => x[1].trim())
  assert.deepEqual(projects, ['dashboard', 'Webshop', 'webshop-api'])
  const order = [...html.matchAll(/data-ws="([^"]+)"/g)].map((x) => x[1])
  assert.deepEqual(order, ['d', 'a', 'b', 'c'], 'newest activity first within a project')
  assert.match(html, /data-ws="b"[^>]*>.*?!42/)
  assert.match(html, /class="ws-item sel" data-ws="b"/)
  assert.match(html, /data-ws="a".*?focused/)
  const q = (text: string) => [...V.workspaceMenuHtml(list, text, null, null).matchAll(/data-ws="([^"]+)"/g)].map((x) => x[1])
  assert.deepEqual(q('!108'), ['c'])
  assert.deepEqual(q('api'), ['c'])
  assert.deepEqual(q('feat/b'), ['b'])
  assert.deepEqual(q('zzz'), [])
  assert.match(V.workspaceMenuHtml([], '', null, null), /No Git workspaces/)
  assert.equal(V.workspaceLabel(list[1]), 'ws b · feat/b · !42')
  assert.equal(V.tsSourceText(null), 'files only (no TypeScript found)')
  assert.equal(
    V.tsSourceText({ version: '5.9.3', source: 'main checkout', from: '/x/webshop-api' }),
    'TS 5.9.3 from main checkout webshop-api'
  )
})

test('lists: the selected entry is marked for eyes and screen readers, distinct from hover', () => {
  const main = read('src/view/main.js')
  assert.match(main, /setAttribute\('aria-selected', 'true'\)/)
  assert.match(main, /setAttribute\('aria-current', 'true'\)/)
  assert.match(main, /markListSelection\(true\)/, 'a map selection scrolls the entry into view')
  const css = read('src/view/panel.css')
  const sel = /ol\.order li\.sel[^{]*\{([^}]*)\}/.exec(css.slice(css.lastIndexOf('selected entry in the lists')))?.[1] ?? ''
  assert.match(sel, /border-left-color: var\(--sel-blue\)/)
  assert.match(sel, /background: var\(--sel-tint\)/)
  assert.match(sel, /font-weight: 600/)
  assert.match(css, /ol\.order li:hover[^{]*\{[^}]*background: var\(--grp\)/, 'hover is grey, selection blue')
  assert.match(css, /:root\[data-mode='dark'\] \{ --sel-blue:/)
})

test('editor tab page: the panel page plus only the surface marker (Orca gives the sidebar an orca.document too)', () => {
  const panel = read('src/panel.html')
  const tab = read('src/tab.html')
  assert.equal(tab.replace('\n<meta name="spyhop-surface" content="tab" />', ''), panel, 'src/tab.html must stay a copy of src/panel.html')
  assert.ok(!panel.includes('spyhop-surface'), 'the sidebar page has no tab marker')
  const main = read('src/view/main.js')
  assert.match(main, /tabPage && orcaApi\.document \? 'tab' : 'panel'/, 'orca.document alone does not make a tab')
  assert.match(main, /Promise\.race\(\[\s*orcaApi\.document\.get\(\)/, 'a missing document never stalls the page')
  const m = JSON.parse(read('orca-plugin.json'))
  assert.ok((m.contributes.customEditors ?? []).length > 0)
  for (const e of m.contributes.customEditors ?? []) assert.equal(e.entry, 'src/tab.html')
})

test('panel: a failed or timed-out workspace list / load shows the real error, a hint and Retry (not "0 workspaces")', async () => {
  const V = await import('../src/view/logic.js')
  assert.match(
    V.channelHint({ code: 'timeout', message: 'x' }),
    /reopen the panel, or run `orca plugin dev load <plugin folder> --json` and approve/
  )
  assert.match(V.channelHint({ code: 'x', message: 'local.spyhop needs approval before it can run' }), /approve/)
  assert.equal(V.channelHint({ code: 'mr_not_found', message: 'MR !9 was not found' }), '', 'review errors keep their own hint')
  const main = read('src/view/main.js')
  assert.match(main, /wsError = \{ code: err\?\.code \?\? 'failed', message: `Could not read the workspace list: /)
  assert.match(main, /if \(wsError\) showError\(wsError, retryStart\)/, 'no "Pick a workspace" when the list failed')
  assert.match(main, /id="retryBtn">Retry</)
  assert.match(main, /'Workspace list unavailable \(see the message\)'/)
})
