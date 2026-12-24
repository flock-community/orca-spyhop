// The panel's view logic (src/view/logic.js) on the fixture model, and static checks of the panel
// page: it loads only its own files, never uses localStorage / sessionStorage, and makes no requests.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import * as viewLogic from '../src/view/logic.js'
import { makeRun } from '../src/core/exec.ts'
import { loadTypescript, makeModel, resolveRepo, resolveTarget } from '../src/core/load.ts'
import { findTypescriptDir, makeFixtureRepo } from './fixture.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const noMatch = (text: string, pattern: RegExp, message?: string) => assert.ok(!pattern.test(text), message ?? `unexpected ${pattern}`)
const read = (relativePath: string) => fs.readFileSync(path.join(root, relativePath), 'utf8')
/** The panel's own scripts and styles (src/view). */
const viewFiles = () =>
  fs
    .readdirSync(path.join(root, 'src/view'))
    .filter((name) => /\.(js|css)$/.test(name))
    .sort()
    .map((name) => `src/view/${name}`)
/** All panel scripts as one text, for checks that do not depend on which module holds the code. */
const readView = () =>
  viewFiles()
    .filter((name) => name.endsWith('.js'))
    .map(read)
    .join('\n')

function fixtureModel() {
  const fixtureRepo = makeFixtureRepo()
  try {
    const run = makeRun()
    const repo = resolveRepo(fixtureRepo.root, run)
    const target = resolveTarget({ mode: 'branch' }, repo, null, run)
    return JSON.parse(JSON.stringify(makeModel(repo.root, target, loadTypescript(repo.root).ts, run)))
  } finally {
    fixtureRepo.dispose()
  }
}

test('layout, filters, collapse and edges on the fixture model', () => {
  if (!findTypescriptDir()) {
    console.log('SKIP: no TypeScript found; set SPYHOP_TYPESCRIPT')
    return
  }
  const model = viewLogic.prepare(fixtureModel())
  const filt = viewLogic.defaultFilters()
  const all = viewLogic.computeLayout(model, filt, new Set())
  // every changed file and every imported unchanged file gets a node
  assert.equal(all.positions.size, model.all.length)
  const groups = all.boxes.filter((box: any) => box.kind === 'g').map((box: any) => box.cat)
  assert.deepEqual(groups, ['models', 'store', 'ui', 'translations', 'e2e'])
  // columns go left to right in COLS order
  const groupX = (cat: string) => all.boxes.find((box: any) => box.id === `g:${cat}`).x
  assert.ok(groupX('models') < groupX('store') && groupX('store') < groupX('ui'))

  // filters
  const noTests = { ...viewLogic.defaultFilters(), hideTests: true }
  assert.equal(viewLogic.computeLayout(model, noTests, new Set()).positions.size, all.positions.size - 2)
  const onlyAdded = { ...viewLogic.defaultFilters(), statuses: new Set(['added']) }
  assert.ok([...viewLogic.computeLayout(model, onlyAdded, new Set()).positions.keys()].every((id) => model.byId.get(id).status === 'added'))
  const noI18n = { ...viewLogic.defaultFilters(), hideI18n: true }
  assert.ok(
    ![...viewLogic.computeLayout(model, noI18n, new Set()).positions.keys()].some((id) => model.byId.get(id).category === 'translations')
  )

  // collapse a group: its nodes disappear but stay anchored for edges
  const collapsed = viewLogic.computeLayout(model, filt, new Set(['g:models']))
  const item = model.files.find((file: any) => file.path.endsWith('models/src/lib/item.ts'))
  assert.equal(collapsed.positions.has(item.id), false)
  assert.equal(collapsed.anchors.get(item.id)?.id, 'g:models')
  const edges = viewLogic.edgePaths(model, collapsed, filt)
  assert.ok(
    edges.some((edge: any) => edge.ends.includes(item.id)),
    'edges reach the collapsed group'
  )
  assert.ok(viewLogic.edgePaths(model, all, filt).every((edge: any) => /^M[\d.-]+,[\d.-]+ C/.test(edge.d)))

  // search highlights by path or symbol name
  assert.equal(viewLogic.matches(item, { ...filt, query: 'item' }), true)
  assert.equal(viewLogic.matches(item, { ...filt, query: 'zzz' }), false)
})

test('drawer HTML: symbols, member diffs, escaping and the changed line to open', () => {
  if (!findTypescriptDir()) return
  const model = viewLogic.prepare(fixtureModel())
  const item = model.files.find((file: any) => file.path.endsWith('models/src/lib/item.ts'))
  const body = viewLogic.fileBodyHtml(model, item)
  assert.match(body, /Symbols \(1 changed, 1 unchanged\)/)
  assert.match(body, /data-sym="Item"/)
  assert.match(body, /<h3>Diff<\/h3><table class="diff">/)
  assert.match(body, /Used by \(3\)/)
  // the first added line is where "Open in editor" goes; for a symbol, its first added line
  assert.equal(viewLogic.changedLine(item), 3)
  const iface = item.symbols.find((symbol: any) => symbol.name === 'Item')
  assert.equal(viewLogic.changedLine(item, iface), 3)
  const symbolHtml = viewLogic.symbolBodyHtml(item, iface)
  assert.match(symbolHtml, /data-mh="4,4"/) // the added price field links to its own lines
  const priceOnly = viewLogic.diffTable(item, viewLogic.keepInRanges([4, 4], null))
  assert.match(priceOnly, /price/)
  noMatch(priceOnly, /name: string/)

  // HTML in code is escaped, never injected
  const evil = { lang: 'ts', hunks: [{ header: '@@ -1 +1 @@', lines: [['+', null, 1, '<img src=x onerror=alert(1)>']] }] }
  noMatch(viewLogic.diffTable(evil, null), /<img/)
  assert.equal(viewLogic.escapeHtml('<a href="x">&\''), '&lt;a href=&quot;x&quot;&gt;&amp;&#39;')

  // lists: review order, symbol list search, totals badge
  const order = viewLogic.orderHtml(model, viewLogic.defaultFilters())
  const ids = [...order.matchAll(/data-id="(f\d+)"/g)].map((match) => match[1])
  assert.deepEqual(
    ids,
    [...model.files].sort((left: any, right: any) => left.order - right.order).map((file: any) => file.id)
  )
  const syms = viewLogic.symbolListHtml(model, { ...viewLogic.defaultFilters(), query: 'select' })
  assert.match(syms, /selectItems/)
  noMatch(syms, /ItemCardComponent/)
  assert.match(viewLogic.totalsHtml(model.data), /✓ matches git diff --stat/)
  assert.match(viewLogic.statsHtml(model), /Models \/ types/)
})

test('panel page: own files only, plugin storage only, no network', () => {
  const html = read('src/panel.html')
  const refs = [...html.matchAll(/(?:src|href)="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(
    refs.filter((ref) => !ref.startsWith('./') && ref !== 'data:,'),
    []
  )
  for (const ref of refs.filter((candidate) => candidate.startsWith('./'))) assert.ok(fs.existsSync(path.join(root, 'src', ref)), ref)
  for (const filePath of viewFiles()) {
    const src = read(filePath)
    noMatch(src, /\blocalStorage\b|\bsessionStorage\b|indexedDB|document\.cookie/, `${filePath}: sandboxed frames block browser storage`)
    noMatch(src, /\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|https?:\/\/(?!www\.w3\.org)/, `${filePath}: no network`)
  }
  // the worker talks to GitLab only through `glab api` (no HTTP client of its own)
  for (const filePath of [
    'src/worker.ts',
    'src/handlers/context.ts',
    'src/handlers/review.ts',
    'src/handlers/risk.ts',
    'src/handlers/editor.ts',
    'src/handlers/flow.ts',
    'src/core/load.ts',
    'src/core/exec.ts',
    'src/core/model.ts',
    'src/core/gitlab.ts',
    'src/core/risk.ts',
    'src/core/open.ts'
  ]) {
    const src = read(filePath)
    noMatch(src, /from 'node:(https?|net|tls|dgram)'|\bfetch\(|XMLHttpRequest/, `${filePath}: no network of its own`)
  }
  noMatch(read('src/core/load.ts'), /'(-X|--method)'|'(POST|PUT|PATCH|DELETE)'/, 'glab api is only used for GETs')
  // GitLab writes exist only in core/gitlab.ts, behind its endpoint allowlist; the rest only reads
  for (const filePath of [
    'src/worker.ts',
    'src/handlers/context.ts',
    'src/handlers/review.ts',
    'src/handlers/risk.ts',
    'src/handlers/editor.ts',
    'src/handlers/flow.ts',
    'src/core/workspaces.ts',
    'src/core/risk.ts',
    'src/core/open.ts'
  ])
    noMatch(read(filePath), /'-X'|'--method'|\.send\('(POST|PUT|DELETE)'/, `${filePath}: no direct glab writes`)
  assert.match(read('src/core/gitlab.ts'), /WRITE_ENDPOINT\.test\(endpoint\)/)
  // the risk analysis runs claude without tools
  assert.match(read('src/core/risk.ts'), /'--tools',\s*''/)
})

test('workspace picker: default choice, grouping, search, labels', () => {
  const workspaceRow = (id: string, project: string, lastActivityAt: number, requestNumber: number | null, path = `/w/${id}`) => ({
    id,
    name: `ws ${id}`,
    project,
    path,
    branch: `feat/${id}`,
    lastActivityAt,
    mr: requestNumber ? { iid: requestNumber, title: `MR ${requestNumber}`, target: 'master' } : null
  })
  const list = [
    workspaceRow('a', 'Webshop', 30, null),
    workspaceRow('b', 'Webshop', 20, 42),
    workspaceRow('c', 'webshop-api', 25, 108),
    workspaceRow('d', 'dashboard', 40, null)
  ]
  // last picked wins (by id, or by folder when the id changed)
  assert.equal(viewLogic.chooseWorkspace(list, { picked: { id: 'b', path: '/w/b' }, focusedId: 'a' }), 'b')
  assert.equal(viewLogic.chooseWorkspace(list, { picked: { id: 'old-id', path: '/w/d' }, focusedId: null }), 'd')
  // else the most recently active one with an open MR (not merely the most recent)
  assert.equal(viewLogic.chooseWorkspace(list, { picked: null, focusedId: 'a' }), 'c')
  // else the focused one, else the most recent
  const noMr = list.map((workspace) => ({ ...workspace, mr: null }))
  assert.equal(viewLogic.chooseWorkspace(noMr, { picked: { id: 'gone' }, focusedId: 'a' }), 'a')
  assert.equal(viewLogic.chooseWorkspace(noMr, { picked: null, focusedId: 'bot' }), 'd')
  assert.equal(viewLogic.chooseWorkspace([], { picked: null, focusedId: null }), null)

  const html = viewLogic.workspaceMenuHtml(list, '', 'b', 'a')
  const projects = [...html.matchAll(/class="ws-proj">([^<]+)</g)].map((match) => match[1].trim())
  assert.deepEqual(projects, ['dashboard', 'Webshop', 'webshop-api'])
  const order = [...html.matchAll(/data-ws="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(order, ['d', 'a', 'b', 'c'], 'newest activity first within a project')
  assert.match(html, /data-ws="b"[^>]*>.*?!42/)
  assert.match(html, /class="ws-item sel" data-ws="b"/)
  assert.match(html, /data-ws="a".*?focused/)
  const search = (text: string) =>
    [...viewLogic.workspaceMenuHtml(list, text, null, null).matchAll(/data-ws="([^"]+)"/g)].map((match) => match[1])
  assert.deepEqual(search('!108'), ['c'])
  assert.deepEqual(search('api'), ['c'])
  assert.deepEqual(search('feat/b'), ['b'])
  assert.deepEqual(search('zzz'), [])
  assert.match(viewLogic.workspaceMenuHtml([], '', null, null), /No Git workspaces/)
  assert.equal(viewLogic.workspaceLabel(list[1]), 'ws b · feat/b · !42')
  assert.equal(viewLogic.tsSourceText(null), 'files only (no TypeScript found)')
  assert.equal(
    viewLogic.tsSourceText({ version: '5.9.3', source: 'main checkout', from: '/x/webshop-api' }),
    'TS 5.9.3 from main checkout webshop-api'
  )
})

test('lists: the selected entry is marked for eyes and screen readers, distinct from hover', () => {
  const main = readView()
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
  const main = readView()
  assert.match(main, /tabPage && host\.orca\.document \? 'tab' : 'panel'/, 'orca.document alone does not make a tab')
  assert.match(main, /Promise\.race\(\[\s*host\.orca\.document\.get\(\)/, 'a missing document never stalls the page')
  const manifest = JSON.parse(read('orca-plugin.json'))
  assert.ok((manifest.contributes.customEditors ?? []).length > 0)
  for (const editor of manifest.contributes.customEditors ?? []) assert.equal(editor.entry, 'src/tab.html')
})

test('panel: a failed or timed-out workspace list / load shows the real error, a hint and Retry (not "0 workspaces")', async () => {
  const viewModule = await import('../src/view/logic.js')
  assert.match(
    viewModule.channelHint({ code: 'timeout', message: 'x' }),
    /reopen the panel, or run `orca plugin dev load <plugin folder> --json` and approve/
  )
  assert.match(viewModule.channelHint({ code: 'x', message: 'local.spyhop needs approval before it can run' }), /approve/)
  assert.equal(viewModule.channelHint({ code: 'mr_not_found', message: 'MR !9 was not found' }), '', 'review errors keep their own hint')
  const main = readView()
  assert.match(main, /workspaceList\.error = \{ code: err\?\.code \?\? 'failed', message: `Could not read the workspace list: /)
  assert.match(
    main,
    /if \(workspaceList\.error\) showError\(workspaceList\.error, retryStart\)/,
    'no "Pick a workspace" when the list failed'
  )
  assert.match(main, /id="retryBtn">Retry</)
  assert.match(main, /'Workspace list unavailable \(see the message\)'/)
})
