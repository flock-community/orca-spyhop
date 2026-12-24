// @ts-check
// Spyhop panel: talks to the plugin worker through Orca's frame API (global `orca`), draws the
// zoomable map and the detail drawer. All model-to-HTML logic lives in ./logic.js.
import * as V from './logic.js'
import * as R from './review.js'
import * as Z from './resize.js'
import * as T from './tags.js'
import { createFlow } from './flow.js'

/** @type {any} */
let orcaApi = null
const $ = (/** @type {string} */ s) => /** @type {HTMLElement} */ (document.querySelector(s))
const SVGNS = 'http://www.w3.org/2000/svg'
/** @param {string} tag @param {Record<string, any>} attrs @param {Element} [parent] */
const el = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(SVGNS, tag)
  for (const k in attrs) e.setAttribute(k, String(attrs[k]))
  if (parent) parent.appendChild(e)
  return e
}

// ---------- state ----------
const S = {
  /** @type {string|null} */ workspaceId: null,
  /** @type {string|null} */ workspaceName: null,
  mode: 'auto',
  /** @type {number|null} */ mr: null,
  /** @type {string|null} */ key: null,
  /** @type {any} */ load: null,
  /** @type {ReturnType<typeof V.prepare>|null} */ m: null,
  filt: V.defaultFilters(),
  /** @type {Set<string>} */ collapsed: new Set(),
  /** @type {any} */ layout: null,
  /** @type {string|null} */ selected: null,
  /** @type {{fileId:string, sym?:string}|null} */ detail: null,
  seq: 0,
  theme: 'auto',
  /** @type {any[]} */ workspaces: [],
  /** @type {string|null} */ focusedId: null,
  /** @type {string|null|undefined} */ lastFocusRaw: undefined,
  mrsKnown: false,
  /** @type {string[]} */ mrFailed: [],
  pinned: false,
  /** The MR head the timer saw when it differs from the loaded one. @type {string|null} */ newHead: null,
  // ----- review comments -----
  /** @type {{drafts:any[], discussions:any[], refs:any, draftsError:string|null, events?:string[]}|null} */ review: null,
  /** @type {string|null} */ reviewError: null,
  /** @type {Map<string,{open:number,resolved:number}>} */ counts: new Map(),
  /** The open comment box. @type {any} */ cm: null,
  /** Lines picked for a comment. @type {{fileId:string, a:{h:number,i:number}, b:{h:number,i:number}}|null} */ lineSel: null,
  showResolved: false,
  // ----- diff view -----
  /** @type {'unified'|'split'} */ view: 'unified',
  wide: false,
  // ----- risk -----
  /** @type {any} */ risk: null,
  /** @type {Map<string, any>} */ riskMap: new Map(),
  /** @type {any} */ riskRunning: null,
  /** @type {any} */ riskError: null,
  /** @type {any} */ riskPlan: null,
  onlyRisk: false,
  // ----- sticky selection -----
  /** @type {string|null} */ hover: null,
  /** @type {any[]} */ edges: [],
  // ----- change kinds -----
  /** Hunks opened with "show anyway": `fileId:h`. @type {Set<string>} */ showHunks: new Set()
}

// ---------- storage: the plugin's own (orca.storage); sandboxed frames block the browser's ----------
async function storeGet(/** @type {string} */ key, /** @type {any} */ fallback) {
  try {
    const v = await orcaApi?.storage?.get(key)
    return v ?? fallback
  } catch {
    return fallback
  }
}
async function storeSet(/** @type {string} */ key, /** @type {any} */ value) {
  // a tab or pop-out shares the panel's settings and filters, but not its workspace choice / pin
  if (SURFACE !== 'panel' && ['pinned', 'pickedWorkspace', 'sourceByWorkspace'].includes(key)) return
  try {
    await orcaApi?.storage?.set(key, value)
  } catch {
    // storage is a convenience; ignore refusals
  }
}

// ---------- theme ----------
const THEMES = ['auto', 'light', 'dark']
function orcaMode() {
  const c = document.documentElement.classList
  if (c.contains('dark')) return 'dark'
  if (c.contains('light')) return 'light'
  return null
}
function applyTheme() {
  const om = orcaMode()
  const sys = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  const mode = S.theme === 'auto' ? (om ?? sys) : S.theme
  const root = document.documentElement
  root.dataset.mode = mode
  // Orca's tokens describe its current mode; use them unless the person forced the other one.
  if (om && (S.theme === 'auto' || S.theme === om)) root.dataset.tokens = 'orca'
  else delete root.dataset.tokens
  const btn = $('#themeBtn')
  btn.title =
    S.theme === 'auto'
      ? `Theme: follows Orca (${mode}). Click for light.`
      : `Theme: ${S.theme}. Click for ${S.theme === 'light' ? 'dark' : 'follow Orca'}.`
  btn.textContent = S.theme === 'auto' ? '◐' : S.theme === 'light' ? '☀' : '☾'
}
$('#themeBtn').onclick = () => {
  S.theme = THEMES[(THEMES.indexOf(S.theme) + 1) % THEMES.length]
  applyTheme()
  void storeSet('theme', S.theme)
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme)

// ---------- header and states ----------
function setState(/** @type {string} */ html) {
  $('#state').innerHTML = html
}
function busy(/** @type {string} */ text, /** @type {string} */ detail = '') {
  setState(`<div class="box"><span class="spinner"></span>${V.esc(text)}${detail ? `<div class="hint">${V.esc(detail)}</div>` : ''}</div>`)
}
/** @param {{code:string,message:string,hint?:string}} err @param {(() => void)|null} [retry] */
function showError(err, retry = null) {
  const hint = err.hint ?? V.channelHint(err)
  setState(
    `<div class="box err"><b>${V.esc(err.message)}</b>${hint ? `<div>${V.esc(hint)}</div>` : ''}<div class="hint">${V.esc(err.code)}</div>${retry ? '<div class="retry-row"><button class="small primary" id="retryBtn">Retry</button></div>' : ''}</div>`
  )
  if (retry) $('#retryBtn').onclick = retry
}
/** GitLab or GitHub for what is shown (or the picked workspace before it loads). */
function provider() {
  return (
    S.m?.data.mr?.provider ??
    S.load?.remote?.provider ??
    S.workspaces.find((/** @type {any} */ w) => w.id === S.workspaceId)?.provider ??
    null
  )
}
const W = () => V.hostWords(provider())
function headerHeight() {
  document.documentElement.style.setProperty('--header-h', `${$('#top').offsetHeight}px`)
}
function syncSourceControls() {
  ;/** @type {HTMLSelectElement} */ ($('#mode')).value = S.mode
  const num = /** @type {HTMLInputElement} */ ($('#mrNum'))
  num.hidden = S.mode !== 'mr'
  if (S.mode === 'mr' && S.mr) num.value = String(S.mr)
}
function renderWhere() {
  const l = S.load
  if (!l) {
    $('#where').innerHTML = S.workspaceName ? `Workspace <b>${V.esc(S.workspaceName)}</b>` : ''
    return
  }
  const ws = l.workspace
  const target =
    l.target.mode === 'mr'
      ? `${W().short} ${V.reqRef(provider(), l.target.mr)}`
      : `branch vs ${V.esc(l.target.baseRef ?? 'default branch')}`
  $('#where').innerHTML =
    `<span><b>${V.esc(ws?.name ?? '')}</b> · <code>${V.esc(l.repo.branch ?? '(detached)')}</code> · ${target} · base <code title="${V.esc(l.target.base)}">${V.shortSha(l.target.base)}</code> head <code title="${V.esc(l.target.head)}">${V.shortSha(l.target.head)}</code></span><span class="hint" title="${V.esc(l.typescript?.path ?? 'No TypeScript compiler found')}">${V.tsSourceText(l.typescript)} · ${V.fetchText(l.fetch)}${l.cached ? 'cached' : `built in ${(l.ms / 1000).toFixed(1)} s`}</span>`
}
function renderNotes() {
  const l = S.load
  const notes = l?.notes ?? []
  const alts = l?.alternatives ?? []
  $('#notes').innerHTML =
    notes.map((/** @type {string} */ n) => `<div class="note">${V.esc(n)}</div>`).join('') +
    V.checkoutNoteHtml(l?.checkout ?? null, W().short) +
    (S.newHead
      ? `<div class="note new-head">New commits on the ${W().short} (head ${V.shortSha(l?.target.head)} → ${V.shortSha(S.newHead)}). <button class="small primary" id="newHeadRefresh">Refresh</button></div>`
      : '') +
    (alts.length
      ? `<div class="note alt">Other open ${W().short}s for this branch: ${alts.map((/** @type {any} */ a) => `<a data-mr="${a.iid}" title="${V.esc(a.title)}">${V.reqRef(provider(), a.iid)} → ${V.esc(a.target)}</a>`).join('')}</div>`
      : '')
  document.getElementById('updateCheckout')?.addEventListener('click', () => void doUpdateCheckout())
  document.getElementById('newHeadRefresh')?.addEventListener('click', () => {
    S.newHead = null
    void load()
  })
  $('#notes')
    .querySelectorAll('[data-mr]')
    .forEach((a) => {
      ;/** @type {HTMLElement} */ (a).onclick = () => {
        S.mode = 'mr'
        S.mr = Number(/** @type {HTMLElement} */ (a).dataset.mr)
        syncSourceControls()
        void rememberSource()
        void load()
      }
    })
}
function renderTitle() {
  const d = S.m?.data
  if (!d) {
    $('#title').textContent = 'Spyhop'
    $('#totals').innerHTML = ''
    return
  }
  if (d.mr) {
    $('#title').innerHTML =
      `<a id="mrLink" title="Open the ${W().request} on ${W().host} in the browser">${V.reqRef(provider(), d.mr.iid)}</a> ${V.esc(d.mr.title)}`
    $('#title').title = `${d.mr.title}\n${d.mr.source} → ${d.mr.target}${d.mr.author ? ` · @${d.mr.author}` : ''}`
    $('#mrLink').onclick = () => {
      const url = d.mr.url
      if (orcaApi?.shell?.openExternal) void orcaApi.shell.openExternal(url).catch(() => {})
    }
  } else {
    $('#title').textContent = `${S.load?.repo.branch ?? 'HEAD'} vs ${S.load?.target.baseRef ?? 'default branch'}`
  }
  $('#totals').innerHTML = V.totalsHtml(d)
}

// ---------- loading ----------
async function rememberSource() {
  if (!S.workspaceId) return
  const map = (await storeGet('sourceByWorkspace', {})) || {}
  if (S.mode === 'auto') delete map[S.workspaceId]
  else map[S.workspaceId] = { mode: S.mode, mr: S.mr }
  await storeSet('sourceByWorkspace', map)
}
async function restoreSource() {
  const map = (await storeGet('sourceByWorkspace', {})) || {}
  const saved = S.workspaceId ? map[S.workspaceId] : null
  S.mode = saved?.mode ?? 'auto'
  S.mr = saved?.mr ?? null
  syncSourceControls()
}

/** @param {{force?: boolean}} [opts] */
async function load(opts = {}) {
  if (!orcaApi) return
  if (!S.workspaceId) {
    if (wsError) showError(wsError, retryStart)
    else showError({ code: 'no_workspace', message: 'Pick a workspace to review.', hint: 'Use the workspace picker at the top.' })
    return
  }
  const my = ++S.seq
  busy(
    S.mode === 'mr'
      ? `Loading ${W().short} ${V.reqRef(provider(), S.mr)}…`
      : provider()
        ? `Finding the ${W().request}…`
        : 'Finding the merge or pull request…'
  )
  $('#refreshBtn').setAttribute('disabled', '')
  try {
    const input = { workspaceId: S.workspaceId, mode: S.mode, mr: S.mode === 'mr' ? S.mr : null, force: !!opts.force }
    const res = await orcaApi.plugin.request('mr.load', input, { timeoutMs: 120000 })
    if (my !== S.seq) return
    if (!res?.ok) {
      S.load = null
      renderWhere()
      renderNotes()
      if (res?.workspace)
        $('#where').innerHTML = `Workspace <b>${V.esc(res.workspace.name)}</b> <span class="hint">${V.esc(res.workspace.path)}</span>`
      showError(res?.error ?? { code: 'failed', message: 'The worker gave no answer.' }, () => void load(opts))
      clearMap()
      return
    }
    S.load = res
    S.newHead = null
    void startHeadTimer()
    renderWhere()
    renderNotes()
    if (res.key === S.key && S.m && !opts.force) {
      setState('')
      headerHeight()
      return // same head SHA: keep zoom, filters and the open drawer
    }
    busy('Receiving the model…', `${Math.round(res.size / 1024)} KB in ${res.chunks} part${res.chunks > 1 ? 's' : ''}`)
    let text = ''
    for (let i = 0; i < res.chunks; i++) {
      const part = await orcaApi.plugin.request('mr.chunk', { key: res.key, index: i }, { timeoutMs: 60000 })
      if (my !== S.seq) return
      if (part?.error) throw Object.assign(new Error(part.error.message), { code: part.error.code })
      text += part.data
    }
    showModel(JSON.parse(text), res.key)
  } catch (e) {
    if (my !== S.seq) return
    const err = /** @type {any} */ (e)
    showError(
      {
        code: err?.code ?? 'failed',
        message: err?.message ?? String(e),
        hint:
          err?.code === 'timeout'
            ? 'Building the model took longer than two minutes. If this keeps happening, the plugin may have been changed or need approval: reopen the panel, or run orca plugin dev load <plugin folder> --json and approve.'
            : undefined
      },
      () => void load(opts)
    )
  } finally {
    if (my === S.seq) $('#refreshBtn').removeAttribute('disabled')
    headerHeight()
  }
}

function clearMap() {
  S.m = null
  S.key = null
  renderTitle()
  $('#gBoxes').textContent = ''
  $('#gEdges').textContent = ''
  $('#gNodes').textContent = ''
  $('#order').innerHTML = ''
  $('#symList').innerHTML = ''
  closeDetail()
}

/** @param {any} data @param {string} key */
function showModel(data, key) {
  S.m = V.prepare(data)
  S.key = key
  S.collapsed.clear()
  S.selected = null
  closeDetail()
  setState(data.files.length ? '' : '<div class="box"><b>No changes.</b>The diff between base and head is empty.</div>')
  renderTitle()
  renderStatusFilters()
  S.showHunks.clear()
  renderTagFilters()
  $('#stats').innerHTML = V.statsHtml(S.m)
  $('#layoutRules').innerHTML = V.layoutRulesHtml(data)
  $('#orderHint').textContent = V.orderHint(data)
  $('#unclassified').innerHTML = V.unclassifiedHtml(data)
  $('#unresolved').innerHTML = V.unresolvedHtml(data)
  S.review = null
  S.reviewError = null
  S.counts = new Map()
  S.cm = null
  S.lineSel = null
  S.risk = null
  S.riskMap = new Map()
  S.riskRunning = null
  S.riskError = null
  updateRiskFilter()
  $('#legend').innerHTML = V.legendHtml(false)
  renderLists()
  render()
  renderReview()
  renderRisk(null)
  requestAnimationFrame(fit)
  void loadReview()
  void loadRisk()
  flow?.reset()
}

// ---------- side lists ----------
function renderStatusFilters() {
  if (!S.m) return
  const files = S.m.files
  const state = S.filt.st.size === V.STATUSES.length ? 'all' : S.filt.st.size === 0 ? 'none' : 'mixed'
  $('#statusFilters').innerHTML =
    T.bulkHtml(state, 'status') +
    V.STATUSES.map(
      (s) =>
        `<label class="chk"><input type="checkbox" data-st="${s}" ${S.filt.st.has(s) ? 'checked' : ''} /> <span class="st-${s}">■</span> ${s} (${files.filter((/** @type {any} */ f) => f.status === s).length})</label>`
    ).join('')
  const changed = () => {
    void storeSet('statusFilter', [...S.filt.st])
    renderStatusFilters()
    renderLists()
    render()
    drawDetail()
  }
  $('#statusFilters')
    .querySelectorAll('[data-st]')
    .forEach((c) => {
      const box = /** @type {HTMLInputElement} */ (c)
      box.onchange = () => {
        const st = /** @type {string} */ (box.dataset.st)
        box.checked ? S.filt.st.add(st) : S.filt.st.delete(st)
        changed()
      }
    })
  $('#statusFilters')
    .querySelectorAll('[data-bulk]')
    .forEach((b) => {
      ;/** @type {HTMLElement} */ (b).onclick = () => {
        S.filt.st = new Set(/** @type {HTMLElement} */ (b).dataset.bulk === 'all' ? V.STATUSES : [])
        changed()
      }
    })
}
function renderTagFilters() {
  if (!S.m) return
  $('#tagFilters').innerHTML = T.tagFilterHtml(T.tagCounts(S.m.files.map((/** @type {any} */ f) => f.tagsEff)), {
    only: S.filt.tagOnly,
    hide: S.filt.tagHide
  })
  $('#tagFilters')
    .querySelectorAll('[data-tagmode]')
    .forEach((b) => {
      ;/** @type {HTMLElement} */ (b).onclick = () => {
        const id = /** @type {string} */ (/** @type {HTMLElement} */ (b).dataset.tagid)
        const mode = /** @type {HTMLElement} */ (b).dataset.tagmode
        S.filt.tagOnly.delete(id)
        S.filt.tagHide.delete(id)
        if (mode === 'only') S.filt.tagOnly.add(id)
        if (mode === 'hide') S.filt.tagHide.add(id)
        tagFilterChanged()
      }
    })
  $('#tagFilters')
    .querySelectorAll('[data-bulk]')
    .forEach((b) => {
      ;/** @type {HTMLElement} */ (b).onclick = () => {
        S.filt.tagOnly.clear()
        S.filt.tagHide.clear()
        if (/** @type {HTMLElement} */ (b).dataset.bulk === 'none') for (const t of T.FILTER_IDS) S.filt.tagHide.add(t)
        tagFilterChanged()
      }
    })
}
/** One place for the map, the lists and the diff folding to follow a tag filter change. */
function tagFilterChanged() {
  void storeSet('tagFilter', { only: [...S.filt.tagOnly], hide: [...S.filt.tagHide] })
  renderTagFilters()
  renderLists()
  render()
  drawDetail()
}
/** Recomputes the tags with the AI's logic reasons of the current risk result. */
function refreshTags() {
  if (!S.m) return
  for (const f of S.m.files) f.tagsEff = T.effectiveTags(f, S.riskMap.get(f.path))
  renderTagFilters()
}
function renderLists() {
  if (!S.m) return
  $('#order').innerHTML = V.orderHtml(S.m, S.filt)
  $('#symList').innerHTML = V.symbolListHtml(S.m, S.filt)
  markListSelection(false)
}
/** The selected file in every list: highlighted, aria-selected / aria-current, and scrolled into view. */
function markListSelection(/** @type {boolean} */ scroll) {
  const rows = [
    ...document.querySelectorAll('#order li[data-id]'),
    ...document.querySelectorAll('#symList tr[data-file]'),
    ...document.querySelectorAll('#riskList li[data-id]'),
    ...document.querySelectorAll('#draftList [data-goto-file], #threadList [data-goto-file]')
  ]
  /** @type {HTMLElement|null} */
  let first = null
  for (const r of rows) {
    const el = /** @type {HTMLElement} */ (r)
    const id = el.dataset.id ?? el.dataset.file ?? el.dataset.gotoFile
    const on = !!S.selected && id === S.selected
    const target = el.matches('[data-goto-file]') ? /** @type {HTMLElement} */ (el.closest('.draft-row, .thread-ref') ?? el) : el
    target.classList.toggle('sel', on)
    if (on) {
      target.setAttribute('aria-selected', 'true')
      target.setAttribute('aria-current', 'true')
    } else {
      target.removeAttribute('aria-selected')
      target.removeAttribute('aria-current')
    }
    if (on && !first && target.offsetParent) first = target
  }
  if (scroll && first) first.scrollIntoView({ block: 'nearest' })
}
$('#order').onclick = (e) => {
  const li = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('li[data-id]'))
  if (li?.dataset.id) {
    select(li.dataset.id)
    openFile(li.dataset.id)
    focusNode(li.dataset.id)
  }
}
$('#symList').onclick = (e) => {
  const tr = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('tr[data-sym]'))
  if (tr?.dataset.file && tr.dataset.sym) {
    select(tr.dataset.file)
    openSymbol(tr.dataset.file, tr.dataset.sym)
    focusNode(tr.dataset.file)
  }
}
document.querySelectorAll('.tab').forEach((t) => {
  ;/** @type {HTMLElement} */ (t).onclick = () => {
    const tab = /** @type {HTMLElement} */ (t).dataset.tab
    document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('sel', x === t))
    document
      .querySelectorAll('.tabpage')
      .forEach((p) => /** @type {HTMLElement} */ ((p).hidden = /** @type {HTMLElement} */ (p).dataset.page !== tab))
  }
})
for (const k of /** @type {const} */ (['hideTests', 'hideStories', 'hideI18n', 'showExt', 'showSyms'])) {
  $('#' + k).onchange = (e) => {
    S.filt[k] = /** @type {HTMLInputElement} */ (e.target).checked
    renderLists()
    render()
  }
}
$('#q').oninput = (e) => {
  S.filt.q = /** @type {HTMLInputElement} */ (e.target).value.trim().toLowerCase()
  renderLists()
  render()
}
function setSide(/** @type {boolean} */ open) {
  const before = svg.getBoundingClientRect().left
  $('#app').classList.toggle('side-closed', !open)
  headerHeight()
  applyWidths()
  // the map area moved: shift the drawing back so it stays where it was on screen
  const delta = svg.getBoundingClientRect().left - before
  if (delta) {
    tx = Z.keepView(tx, delta)
    apply()
  }
}
$('#sideBtn').onclick = () => setSide($('#app').classList.contains('side-closed'))

// ---------- map ----------
const svg = /** @type {SVGSVGElement} */ (/** @type {unknown} */ ($('#graph')))
const vp = $('#vp')
const gB = $('#gBoxes')
const gE = $('#gEdges')
const gN = $('#gNodes')
/** " · API 2 · LOGIC 5" for the visible files of a column. */
function groupTags(/** @type {string} */ cat) {
  if (!S.m) return ''
  const files = S.m.files.filter((/** @type {any} */ f) => f.category === cat && V.visible(f, S.filt))
  const c = T.tagCounts(files.map((/** @type {any} */ f) => f.tagsEff))
  return ['api', 'logic', 'formatting']
    .filter((t) => c[t])
    .map((t) => ` · ${T.TAG_LABEL[t]} ${c[t]}`)
    .join('')
}
function render() {
  if (!S.m) return
  const m = S.m
  S.layout = V.computeLayout(m, S.filt, S.collapsed)
  gB.textContent = ''
  gE.textContent = ''
  gN.textContent = ''
  for (const b of S.layout.boxes) {
    const g = el('g', {}, gB)
    el(
      'rect',
      {
        x: b.x,
        y: b.y,
        width: b.w,
        height: b.h,
        rx: b.kind === 'g' ? 10 : 6,
        class: b.collapsed ? 'collapsed-box' : b.kind === 'g' ? 'g-box' : 'p-box'
      },
      g
    )
    const t = el('text', { x: b.x + 10, y: b.y + (b.kind === 'g' ? 20 : 15), class: b.kind === 'g' ? 'g-title' : 'p-title' }, g)
    const caret = b.collapsed ? '▸ ' : '▾ '
    t.textContent =
      b.kind === 'g'
        ? `${caret}${b.label} · ${b.count} file${b.count > 1 ? 's' : ''}${b.cat !== 'unchanged' ? ` · +${b.add} −${b.del}${groupTags(b.cat)}` : ''}`
        : `${caret}${V.trunc(b.label, 46)} (${b.count})`
    el('title', {}, t).textContent = 'Click to collapse / expand'
    t.addEventListener('click', (e) => {
      e.stopPropagation()
      if (moved) return
      S.collapsed.has(b.id) ? S.collapsed.delete(b.id) : S.collapsed.add(b.id)
      render()
    })
    if (b.collapsed && b.kind === 'g')
      el('text', { x: b.x + 10, y: b.y + 40, class: 'n-sub' }, g).textContent = 'collapsed — click the title to expand'
  }
  const maxLines = Math.max(...m.files.map((/** @type {any} */ f) => f.add + f.del), 1)
  for (const n of m.all) {
    const r = S.layout.pos.get(n.id)
    if (!r) continue
    const fr = n.status !== 'unchanged' ? S.riskMap.get(n.path) : null
    const risk = fr && fr.risk !== 'low' ? fr.risk : null
    const g = el(
      'g',
      {
        class: `node ${n.status === 'unchanged' ? 'unchanged' : ''} ${S.selected === n.id ? 'sel' : ''} ${V.matches(n, S.filt) ? 'match' : ''} ${risk ? `risk-${risk}` : ''}`,
        'data-id': n.id
      },
      gN
    )
    el('rect', { x: r.x, y: r.y, width: r.w, height: r.h, rx: 5, class: 'n-rect' }, g)
    el('rect', { x: r.x, y: r.y, width: 5, height: r.h, rx: 2, fill: `var(--${V.STATUS_VAR[n.status]})` }, g)
    if (n.order) el('text', { x: r.x + 12, y: r.y + 15, class: 'n-num' }, g).textContent = `#${n.order}`
    el('text', { x: r.x + (n.order ? 40 : 12), y: r.y + 15, class: 'n-label' }, g).textContent = V.trunc(
      V.baseName(n.path),
      n.order ? 36 : 40
    )
    const dir = n.path.split('/').slice(0, -1).join('/')
    // room for the change-kind pills on the right of the second line
    const pillIds = n.tagsEff
      ? ['api', 'logic', 'deps', 'config', 'comments', 'formatting', 'generated', 'rename', 'tests'].filter((t) =>
          T.tagSet(n.tagsEff).has(t)
        )
      : []
    const pillW =
      pillIds.slice(0, 3).reduce((w, t) => w + T.TAG_LABEL[t].length * 5.6 + 11, 0) +
      (pillIds.length > 3 ? 14 : 0) +
      (S.counts.get(n.id) ? 34 : 0)
    const subMax = Math.max(12, Math.floor((r.w - 24 - pillW) / 5.4))
    el('text', { x: r.x + 12, y: r.y + 28, class: 'n-sub' }, g).textContent =
      n.status === 'renamed'
        ? V.trunc(`from ${n.oldPath}`, subMax)
        : V.trunc(n.status === 'unchanged' && n.names?.length ? 'uses: ' + n.names.join(', ') : '…' + dir.slice(-(subMax - 1)), subMax)
    const cc = S.counts.get(n.id)
    el('title', {}, g).textContent =
      `${n.path}\n${n.status}${n.status !== 'unchanged' ? ` · +${n.add} −${n.del}` : ''}${n.test ? ' · test' : ''}\nproject: ${n.project}${cc ? `\nthreads: ${cc.open} open, ${cc.resolved} resolved` : ''}${fr ? `\n\n${fr.risk.toUpperCase()} risk:\n${(fr.findings ?? []).map((/** @type {any} */ x) => `• ${x.title}: ${x.risk}`).join('\n')}` : ''}`
    if (risk) {
      const bw = risk === 'high' ? 38 : 34
      const bg = el('g', { class: `risk-badge risk-${risk}` }, g)
      el('rect', { x: r.x + r.w - bw - 4, y: r.y - 8, width: bw, height: 14, rx: 7 }, bg)
      el('text', { x: r.x + r.w - 4 - bw / 2, y: r.y + 2.5, 'text-anchor': 'middle' }, bg).textContent = risk === 'high' ? 'HIGH' : 'MED'
    }
    // change kinds: small chips on the second line, right-aligned
    let right = r.x + r.w - 8
    if (n.tagsEff) {
      const ids = ['api', 'logic', 'deps', 'config', 'comments', 'formatting', 'generated', 'rename', 'tests'].filter((t) =>
        T.tagSet(n.tagsEff).has(t)
      )
      const shown = ids.slice(0, 3)
      if (ids.length > 3) {
        const more = el('text', { x: right, y: r.y + 28, 'text-anchor': 'end', class: 'n-sub' }, g)
        more.textContent = `+${ids.length - 3}`
        right -= 14
      }
      for (const id of shown.reverse()) {
        const label = T.TAG_LABEL[id]
        const w = label.length * 5.6 + 8
        const pg = el('g', { class: `tpill t-${id}` }, g)
        el('rect', { x: right - w, y: r.y + 20, width: w, height: 11, rx: 5.5 }, pg)
        el('text', { x: right - w / 2, y: r.y + 28.5, 'text-anchor': 'middle' }, pg).textContent = label
        right -= w + 3
      }
      if (ids.length) el('title', {}, g).textContent += `\nchange kinds: ${ids.map((t) => T.TAG_NAME[t]).join(', ')}`
    }
    if (cc) {
      const t = el('text', { x: right, y: r.y + 28, 'text-anchor': 'end', class: 'n-cm' }, g)
      if (cc.open) el('tspan', { class: 'cm-open' }, t).textContent = `💬${cc.open}`
      if (cc.open && cc.resolved) t.appendChild(document.createTextNode(' '))
      if (cc.resolved) el('tspan', { class: 'cm-res' }, t).textContent = `✓${cc.resolved}`
    }
    if (n.status !== 'unchanged') {
      const a = el('text', { x: r.x + r.w - 8, y: r.y + 15, 'text-anchor': 'end' }, g)
      el('tspan', { class: 'n-add' }, a).textContent = `+${n.add}`
      a.appendChild(document.createTextNode(' '))
      el('tspan', { class: 'n-del' }, a).textContent = `−${n.del}`
      const bw = Math.max(2, (70 * Math.log1p(n.add + n.del)) / Math.log1p(maxLines))
      const addW = bw * (n.add / Math.max(1, n.add + n.del))
      el('rect', { x: r.x + r.w - 8 - bw, y: r.y + V.L.NODE_H - 5, width: addW, height: 3, fill: 'var(--add)' }, g)
      el('rect', { x: r.x + r.w - 8 - bw + addW, y: r.y + V.L.NODE_H - 5, width: bw - addW, height: 3, fill: 'var(--del)' }, g)
    }
    if (S.filt.showSyms) {
      V.changedSyms(n).forEach((/** @type {any} */ s, /** @type {number} */ i) => {
        const sy = r.y + V.L.NODE_H + i * V.L.SYM_H
        const sg = el('g', { class: 'sym' }, g)
        el(
          'rect',
          { x: r.x + 10, y: sy, width: r.w - 18, height: V.L.SYM_H - 2, rx: 3, class: `bg-${s.status}`, stroke: 'transparent' },
          sg
        )
        const tx = el('text', { x: r.x + 14, y: sy + 11 }, sg)
        const mc = (s.members || []).filter((/** @type {any} */ x) => x.status !== 'unchanged').length
        el(
          'tspan',
          {
            class: `st-${s.status}`,
            'font-weight': 600,
            fill: `var(--${V.STATUS_VAR[s.status === 'removed' ? 'deleted' : s.status] ?? 'chg'})`
          },
          tx
        ).textContent = V.STATUS_SIGN[s.status] ?? ''
        tx.appendChild(document.createTextNode(' '))
        el('tspan', { fill: 'var(--muted)' }, tx).textContent = s.kind
        tx.appendChild(document.createTextNode(` ${V.trunc(s.name, Math.max(8, 40 - s.kind.length))}`))
        if (s.meta?.movedTo || s.meta?.movedFrom) el('tspan', { fill: 'var(--ren)' }, tx).textContent = ' (moved)'
        if (mc && s.status === 'changed') el('tspan', { fill: 'var(--muted)' }, tx).textContent = ` (${mc} member${mc > 1 ? 's' : ''})`
        el('title', {}, sg).textContent = `${s.status} ${s.kind} ${s.name}`
        sg.addEventListener('click', (e) => {
          e.stopPropagation()
          if (!moved) {
            select(n.id)
            openSymbol(n.id, s.name)
          }
        })
      })
    }
    g.addEventListener('click', (e) => {
      e.stopPropagation()
      if (moved) return
      select(n.id)
      openFile(n.id)
    })
    g.addEventListener('mouseenter', () => hover(n.id))
    g.addEventListener('mouseleave', () => hover(null))
  }
  S.edges = V.edgePaths(m, S.layout, S.filt)
  S.edges.forEach((e, k) => {
    const p = el(
      'path',
      { d: e.d, class: `edge ${e.kind} ${e.faded ? 'faded' : ''}`, 'marker-end': 'url(#arr)', 'data-ends': e.ends.join(' '), 'data-k': k },
      gE
    )
    el('title', {}, p).textContent = e.title
  })
  applyFocus()
}

// ---------- sticky selection: the selected node (or a hovered one) with its edges and neighbours ----------
/** Highlights the hovered node, else the selected one; everything else is dimmed. */
function applyFocus() {
  if (!S.layout) return
  const f = R.focusSet(S.layout, S.edges, S.hover ?? S.selected)
  svg.classList.toggle('focusing', !!f.active)
  gN.querySelectorAll('g.node').forEach((g) => {
    const id = /** @type {string} */ (/** @type {HTMLElement} */ (/** @type {unknown} */ (g)).dataset.id)
    g.classList.toggle('focus', f.nodes.has(id))
    g.classList.toggle('sel', id === S.selected)
  })
  gE.querySelectorAll('path').forEach((p) => {
    const hit = f.edgeIdx.has(Number(/** @type {HTMLElement} */ (/** @type {unknown} */ (p)).dataset.k))
    p.classList.toggle('hi', hit)
    p.setAttribute('marker-end', hit ? 'url(#arrHi)' : 'url(#arr)')
  })
  let bi = 0
  for (const b of S.layout.boxes) {
    const g = gB.children[bi++]
    if (g) g.classList.toggle('focus-box', f.boxes.has(b.id))
  }
  renderSelNote()
}
function hover(/** @type {string|null} */ id) {
  S.hover = id
  applyFocus()
}
/** @param {Parameters<typeof R.nextSelection>[1]} ev */
function selectionEvent(ev) {
  const next = R.nextSelection(S.selected, ev)
  if (next === S.selected) return
  S.selected = next
  applyFocus()
  renderLists()
  markListSelection(true)
}
const select = (/** @type {string} */ id) => selectionEvent({ type: 'node', id })
function renderSelNote() {
  const n = S.selected ? S.m?.byId.get(S.selected) : null
  const shown = S.detail?.fileId
  $('#pSel').innerHTML = n
    ? `Selected in the map: <b>${V.esc(V.baseName(n.path))}</b>${S.detail?.sym && shown === n.id ? ` · symbol <code>${V.esc(S.detail.sym)}</code>` : ''}${shown && shown !== n.id ? ' <span class="hint">(this drawer shows another file)</span>' : ''}${!S.layout?.pos.has(n.id) ? ' <span class="hint">(inside a collapsed group, which is highlighted)</span>' : ''}`
    : shown
      ? '<span class="hint">Nothing selected in the map (click a node to select it).</span>'
      : ''
}
$('#legend').innerHTML = V.legendHtml()

// ---------- zoom / pan ----------
let k = 1
let tx = 20
let ty = 50
let moved = false
const apply = () => vp.setAttribute('transform', `translate(${tx},${ty}) scale(${k})`)
const clampK = (/** @type {number} */ v) => Math.min(4, Math.max(0.05, v))
function zoomAt(/** @type {number} */ mx, /** @type {number} */ my, /** @type {number} */ f) {
  const nk = clampK(k * f)
  tx = mx - (mx - tx) * (nk / k)
  ty = my - (my - ty) * (nk / k)
  k = nk
  apply()
}
svg.addEventListener(
  'wheel',
  (e) => {
    e.preventDefault()
    const r = svg.getBoundingClientRect()
    zoomAt(e.clientX - r.left, e.clientY - r.top, Math.exp(-e.deltaY * (e.ctrlKey ? 0.01 : 0.0015)))
  },
  { passive: false }
)
/** @type {{x:number,y:number,tx:number,ty:number,id:number}|null} */
let drag = null
svg.addEventListener('pointerdown', (e) => {
  if (e.button !== 0) return
  drag = { x: e.clientX, y: e.clientY, tx, ty, id: e.pointerId }
  moved = false
})
window.addEventListener('pointermove', (e) => {
  if (!drag || e.pointerId !== drag.id) return
  const dx = e.clientX - drag.x
  const dy = e.clientY - drag.y
  if (!moved && Math.hypot(dx, dy) > 4) {
    moved = true
    svg.classList.add('dragging')
    try {
      svg.setPointerCapture(drag.id)
    } catch {
      // not capturable; window listeners still track it
    }
  }
  if (moved) {
    tx = drag.tx + dx
    ty = drag.ty + dy
    apply()
  }
})
const endDrag = () => {
  drag = null
  svg.classList.remove('dragging')
  setTimeout(() => (moved = false), 0)
}
svg.addEventListener('click', (e) => {
  const t = /** @type {Element} */ (e.target)
  if (t.closest('.node') || t.closest('.g-title') || t.closest('.p-title')) return
  selectionEvent({ type: 'background', moved })
})
window.addEventListener('pointerup', endDrag)
window.addEventListener('pointercancel', endDrag)
const zoomBy = (/** @type {number} */ f) => {
  const r = svg.getBoundingClientRect()
  zoomAt(r.width / 2, r.height / 2, f)
}
$('#zin').onclick = () => zoomBy(1.25)
$('#zout').onclick = () => zoomBy(0.8)
function fit() {
  const bb = /** @type {SVGGraphicsElement} */ (/** @type {unknown} */ (vp)).getBBox()
  const r = svg.getBoundingClientRect()
  if (!bb.width || !r.width) return
  const top = 44
  const bottom = $('#legend').offsetHeight + 16
  k = clampK(Math.min(1.2, Math.min((r.width - 24) / bb.width, (r.height - top - bottom) / bb.height)))
  tx = 12 - bb.x * k + Math.max(0, (r.width - 24 - bb.width * k) / 2)
  ty = top - bb.y * k
  apply()
}
$('#fit').onclick = fit
$('#expandAll').onclick = () => {
  S.collapsed.clear()
  render()
}
$('#collapseAll').onclick = () => {
  for (const b of S.layout?.boxes ?? []) if (b.kind === 'g') S.collapsed.add(b.id)
  render()
}
function focusNode(/** @type {string} */ id) {
  const n = S.m?.byId.get(id)
  if (n) {
    S.collapsed.delete(`g:${n.category}`)
    S.collapsed.delete(`p:${n.category}:${n.project}`)
    render()
  }
  const r = S.layout?.pos.get(id)
  if (!r) return
  const sr = svg.getBoundingClientRect()
  const panel = $('#panel')
  const panelW = panel.classList.contains('open') && panel.offsetWidth < sr.width * 0.9 ? panel.offsetWidth : 0
  k = Math.max(k, 0.8)
  tx = (sr.width - panelW) / 2 - (r.x + r.w / 2) * k
  ty = sr.height / 2 - (r.y + 17) * k
  apply()
}

// ---------- resizable lists and drawer ----------
/** Stored widths (px) per panel: { side?, drawer? }. */
let widths = /** @type {Record<string, number>} */ ({})
const appEl = $('#app')
const mainEl = $('#main')
const narrow = () => matchMedia('(max-width: 760px)').matches
const totalOf = (/** @type {Z.PanelId} */ id) => (id === 'side' ? appEl.clientWidth : mainEl.clientWidth || appEl.clientWidth)
const widthOf = (/** @type {Z.PanelId} */ id) => Z.effectiveWidth(id, widths[id], totalOf(id))
/** Puts the widths on the page (re-clamped to the current window) and the handles' aria values. */
function applyWidths() {
  const side = widthOf('side')
  appEl.style.setProperty('--side-w', `${side}px`)
  const drawer = Z.effectiveWidth('drawer', widths.drawer, mainEl.clientWidth || appEl.clientWidth - side)
  $('#panel').style.setProperty('--panel-w', `${drawer}px`)
  for (const [id, h, w] of /** @type {[Z.PanelId, string, number][]} */ ([
    ['side', '#sideHandle', side],
    ['drawer', '#panelHandle', drawer]
  ])) {
    const lim = Z.limits(id, totalOf(id))
    const el = $(h)
    el.setAttribute('aria-valuenow', String(w))
    el.setAttribute('aria-valuemin', String(lim.min))
    el.setAttribute('aria-valuemax', String(lim.max))
    el.title = `${id === 'side' ? 'Lists' : 'Diff panel'}: ${w}px. Drag, or arrow keys; double-click resets.`
  }
  updateOccupy()
}
/** The toolbar stops where the open drawer starts, so its buttons are never under it. */
function updateOccupy() {
  const open = $('#panel').classList.contains('open')
  mainEl.style.setProperty('--drawer-occupy', open && !narrow() ? `${$('#panel').offsetWidth}px` : '0px')
}
/** Sets a panel's width (null: back to the default), keeps the map still, stores it. */
function setWidth(/** @type {Z.PanelId} */ id, /** @type {number|null} */ w, save = true) {
  const before = svg.getBoundingClientRect().left
  if (w == null) delete widths[id]
  else widths[id] = Z.clampWidth(id, w, totalOf(id))
  applyWidths()
  const delta = svg.getBoundingClientRect().left - before
  if (delta) {
    tx = Z.keepView(tx, delta)
    apply()
  }
  if (save) void storeSet('panelWidths', Z.storeWidth(widths, id, w == null ? null : widths[id]))
}
function wireHandle(/** @type {Z.PanelId} */ id, /** @type {HTMLElement} */ h) {
  /** @type {{x:number, w:number, pid:number}|null} */
  let d = null
  h.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return
    e.preventDefault()
    e.stopPropagation()
    if (id === 'drawer' && S.wide) return
    d = { x: e.clientX, w: id === 'side' ? widthOf('side') : $('#panel').offsetWidth, pid: e.pointerId }
    h.setPointerCapture(e.pointerId)
    h.classList.add('dragging')
    document.body.classList.add('resizing')
  })
  h.addEventListener('pointermove', (e) => {
    if (!d || e.pointerId !== d.pid) return
    setWidth(id, Z.dragWidth(id, d.w, d.x, e.clientX, totalOf(id)), false)
  })
  const end = (/** @type {PointerEvent} */ e) => {
    if (!d || e.pointerId !== d.pid) return
    d = null
    h.classList.remove('dragging')
    document.body.classList.remove('resizing')
    void storeSet('panelWidths', Z.storeWidth(widths, id, widths[id] ?? null))
  }
  h.addEventListener('pointerup', end)
  h.addEventListener('pointercancel', end)
  h.addEventListener('click', (e) => e.stopPropagation())
  h.addEventListener('dblclick', (e) => {
    e.stopPropagation()
    setWidth(id, null)
  })
  h.addEventListener('keydown', (e) => {
    const cur = id === 'side' ? widthOf('side') : $('#panel').offsetWidth
    const next = Z.keyWidth(id, cur, e, totalOf(id))
    if (next === null) return
    e.preventDefault()
    e.stopPropagation()
    setWidth(id, next === 'reset' ? null : next)
  })
}
wireHandle('side', $('#sideHandle'))
wireHandle('drawer', $('#panelHandle'))
window.addEventListener('resize', () => applyWidths())

// ---------- detail drawer ----------
const panel = $('#panel')
function closeDetail() {
  panel.classList.remove('open')
  setTimeout(updateOccupy, 0)
  panel.setAttribute('aria-hidden', 'true')
  S.detail = null
}
$('#pClose').onclick = () => closeDetail()
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return
  if (!$('#modal').hidden) return void $('#modalCancel').click()
  const t = /** @type {HTMLElement} */ (e.target)
  if (t?.matches?.('textarea, input')) return // Escape in the comment box keeps the text
  if (panel.classList.contains('open')) closeDetail()
  selectionEvent({ type: 'escape' })
})
function openDrawer() {
  panel.classList.add('open')
  setTimeout(updateOccupy, 0)
  panel.setAttribute('aria-hidden', 'false')
  $('#pMsg').textContent = ''
  if (matchMedia('(max-width: 760px)').matches) setSide(false)
}
function setOpenButton(/** @type {any} */ f, /** @type {number|null} */ line) {
  const b = /** @type {HTMLButtonElement} */ ($('#pOpen'))
  const can = f.status !== 'deleted'
  b.disabled = !can
  b.title = can ? `Open ${f.path}${line ? ` at line ${line}` : ''} in Orca's editor` : `The file is deleted in this ${W().short}`
  b.textContent = line ? `Open in editor · L${line}` : 'Open in editor'
  b.onclick = () => void openInEditor(f, line)
}
async function openInEditor(/** @type {any} */ f, /** @type {number|null} */ line) {
  const msg = $('#pMsg')
  msg.classList.remove('err')
  msg.textContent = 'Opening…'
  try {
    const res = await orcaApi.plugin.request(
      'mr.openFile',
      { workspaceId: S.load?.workspace?.id ?? S.workspaceId, path: f.path, line: line ?? null, head: S.load?.target?.head ?? null },
      { timeoutMs: 20000 }
    )
    msg.textContent = res?.opened
      ? (res.message ?? `Opened ${f.path}.`)
      : `Could not open the file: ${res?.message ?? 'no answer'}${res?.code ? ` (${res.code})` : ''}`
    msg.classList.toggle('err', !res?.opened)
  } catch (e) {
    const err = /** @type {any} */ (e)
    msg.textContent = `Could not open the file: ${err?.message ?? e}${err?.code ? ` (${err.code})` : ''}`
    msg.classList.add('err')
  }
}
function openFile(/** @type {string} */ id) {
  if (!S.m) return
  const f = S.m.byId.get(id)
  if (!f) return
  if (S.detail?.fileId !== id) S.lineSel = null
  S.detail = { fileId: id }
  drawDetail(true)
  openDrawer()
}
function openSymbol(/** @type {string} */ fid, /** @type {string} */ name) {
  if (!S.m) return
  const f = S.m.byId.get(fid)
  const s = f?.symbols.find((/** @type {any} */ x) => x.name === name)
  if (!f || !s) return
  if (S.detail?.fileId !== fid) S.lineSel = null
  S.detail = { fileId: fid, sym: name }
  drawDetail(true)
  openDrawer()
}

// ---------- the drawer's diff with threads, drafts, risk markers and the comment box ----------
const hk = (/** @type {number} */ h, /** @type {number} */ i) => `${h}:${i}`
/** The keys of the picked line range (same hunk). */
function selKeys(/** @type {string} */ fileId) {
  const sel = S.lineSel
  /** @type {Set<string>} */
  const out = new Set()
  if (!sel || sel.fileId !== fileId) return out
  const lo = Math.min(sel.a.i, sel.b.i)
  const hi = Math.max(sel.a.i, sel.b.i)
  for (let i = lo; i <= hi; i++) out.add(hk(sel.a.h, i))
  return out
}
function cmHtml(/** @type {string} */ place) {
  const c = S.cm
  return c && c.place === place
    ? R.composerHtml({
        label: c.label,
        text: c.text,
        editing: !!c.draftId,
        reply: c.kind === 'reply' && !c.draftId,
        error: c.error,
        warning: c.warning,
        busy: c.busy
      })
    : ''
}
const threadVisible = (/** @type {any} */ t) => S.showResolved || !t.resolved || S.cm?.discussionId === t.id
function threadsHtml(/** @type {any[]} */ list, /** @type {string} */ place) {
  return list
    .filter(threadVisible)
    .map(
      (t) =>
        R.threadHtml(t, { drafts: S.review?.drafts ?? [] }) + (S.cm?.kind === 'reply' && S.cm.discussionId === t.id ? cmHtml(place) : '')
    )
    .join('')
}
function diffOpts(/** @type {any} */ f) {
  const head = S.m?.data.refs.head
  const place = S.review
    ? R.placeOnFile(
        f,
        S.review.discussions,
        S.review.drafts.filter((d) => !d.replyTo),
        head
      )
    : null
  const fr = S.riskMap.get(f.path)
  // each finding once: its box after the last line of its range, a bar over all its lines
  const placed = /** @type {any[]} */ (R.placeFindings(f, fr))
  /** @type {Map<string, string>} */
  const markCls = new Map()
  for (const p of [...placed].reverse()) for (const key of p.keys) markCls.set(key, `risk-mark risk-${p.finding.severity}`)
  /** @type {Map<string, any[]>} */
  const boxesAt = new Map()
  for (const p of placed) if (p.anchor) boxesAt.set(hk(p.anchor.h, p.anchor.i), [...(boxesAt.get(hk(p.anchor.h, p.anchor.i)) ?? []), p])
  const sel = selKeys(f.id)
  const cmKey = S.cm?.kind === 'line' && S.cm.fileId === f.id && S.cm.place === 'drawer' ? hk(S.cm.b.h, S.cm.b.i) : null
  const te = f.tagsEff ?? T.effectiveTags(f, fr)
  const lt = T.lineTags(te)
  const folded = T.collapsedHunks(te, S.filt.tagHide)
  const resolvedHidden = place
    ? [...place.at.values()].reduce((n, x) => n + x.threads.filter((t) => !threadVisible(t)).length, 0) +
      place.fileThreads.filter((t) => !threadVisible(t)).length
    : 0
  let top = ''
  if (fr) {
    // an overview with links; the full boxes sit on their lines (or here, when not on a line of this diff)
    top += `<div class="risk-box risk-${fr.risk}"><div><span class="risk-pill risk-${fr.risk}">${fr.risk} risk</span> <span class="hint">AI analysis (${V.esc(S.risk?.model ?? '')}), may be wrong</span></div>${
      placed.length
        ? `<ul class="fd-index">${placed.map((p) => `<li><span class="risk-pill risk-${p.finding.severity}">${p.finding.severity[0].toUpperCase()}</span> ${p.anchor ? `<a data-goto-line="${p.anchor.h}:${p.anchor.i}">${V.esc(p.finding.title)}</a>` : V.esc(p.finding.title)} <span class="hint">${R.linesLabel(p.range ?? (p.finding.runs[0] ? { start: p.finding.runs[0][0], end: p.finding.runs[0][1] } : null), p.side)}${p.anchor ? '' : p.finding.runs.length ? ' (not in this diff)' : ''}</span></li>`).join('')}</ul>${placed
            .filter((p) => !p.anchor)
            .map((p) => R.findingHtml(p))
            .join('')}`
        : '<div class="hint">No findings for this file.</div>'
    }</div>`
  }
  if (place) {
    const ft = threadsHtml(place.fileThreads, 'drawer')
    const fd = place.fileDrafts.map(R.draftHtml).join('')
    if (ft || fd) top += `<div class="file-threads"><div class="hint">On this file (not on a line of this diff)</div>${ft}${fd}</div>`
  }
  if (S.cm?.kind === 'file' && S.cm.fileId === f.id) top += cmHtml('drawer')
  if (resolvedHidden)
    top += `<div class="hint">${resolvedHidden} resolved thread${resolvedHidden > 1 ? 's' : ''} hidden · <a data-show-resolved>show</a></div>`
  if (S.reviewError && S.m?.data.mr) top += `<div class="hint">Threads not loaded: ${V.esc(S.reviewError)}</div>`
  if (te.fileTags.length)
    top += `<div class="file-tags">${T.chipsHtml(te.fileTags)} <span class="hint">${V.esc(T.whyText(te.fileTags))}</span></div>`
  return {
    view: S.view,
    top,
    chip: (/** @type {number} */ h, /** @type {number} */ i) => {
      const x = lt.get(hk(h, i))
      return x?.first
        ? `<span class="tchips" data-why="${V.esc(T.whyText(x.tags))}">${T.chipsHtml(x.tags.filter((t) => !te.fileTags.includes(t)).length ? x.tags.filter((t) => !te.fileTags.includes(t)) : x.tags)}</span>`
        : ''
    },
    gut: (/** @type {number} */ h, /** @type {number} */ i) => {
      const x = lt.get(hk(h, i))
      return x ? `tg tg-${x.primary}${x.first ? ' tg-first' : ''}` : ''
    },
    collapse: (/** @type {number} */ h) => {
      const tags = folded.get(h)
      if (!tags || S.showHunks.has(`${f.id}:${h}`)) return null
      const n = f.hunks[h].lines.filter((/** @type {any[]} */ l) => l[0] === '+' || l[0] === '-').length
      return `${tags.map((t) => T.chipHtml(t, [{ tag: t, why: 'hidden by the change-kind filter', source: 'rule' }])).join('')} <span class="hint">${n} changed line${n === 1 ? '' : 's'} hidden (${tags.map((t) => T.TAG_NAME[t]).join(', ')} only)</span> <a data-show-hunk="${h}">show anyway</a>`
    },
    cls: (/** @type {number} */ h, /** @type {number} */ i) => {
      const k = hk(h, i)
      return [markCls.get(k) ?? '', sel.has(k) ? 'lsel' : ''].filter(Boolean).join(' ')
    },
    after: (/** @type {number} */ h, /** @type {number} */ i) => {
      const k = hk(h, i)
      let x = ''
      const at = place?.at.get(k)
      if (at)
        x += threadsHtml(at.threads, 'drawer') + at.drafts.map((d) => (S.cm?.draftId === d.id ? cmHtml('drawer') : R.draftHtml(d))).join('')
      if (cmKey === k && !S.cm.draftId) x += cmHtml('drawer')
      // findings on the side their lines are on (split view: not across both sides)
      const fb = boxesAt.get(k) ?? []
      const left = fb
        .filter((p) => p.side === 'old')
        .map(R.findingHtml)
        .join('')
      const right = fb
        .filter((p) => p.side !== 'old')
        .map(R.findingHtml)
        .join('')
      return left || right ? { full: x, left, right } : x
    }
  }
}
/** Re-draws the open file or symbol drawer (after a change in drafts, threads, risk or the view). */
function drawDetail(/** @type {boolean} */ fresh = false) {
  if (!S.m || !S.detail) return
  const f = S.m.byId.get(S.detail.fileId)
  if (!f) return
  const scroll = $('#pBody').scrollTop
  const s = S.detail.sym ? f.symbols.find((/** @type {any} */ x) => x.name === S.detail?.sym) : null
  $('#pTitle').innerHTML = V.fileHeadHtml(S.m, f)
  setOpenButton(
    f,
    f.status === 'unchanged' ? null : s ? (s.status === 'removed' ? V.changedLine(f) : V.changedLine(f, s)) : V.changedLine(f)
  )
  const o = diffOpts(f)
  $('#pBody').innerHTML = s ? V.symbolBodyHtml(f, s, o) : V.fileBodyHtml(S.m, f, o)
  $('#pBody').scrollTop = fresh ? 0 : scroll
  ;/** @type {HTMLButtonElement} */ ($('#pComment')).disabled = !S.m.data.mr || f.status === 'unchanged'
  $('#pComment').title = S.m.data.mr
    ? 'Comment on the whole file (a draft until you submit the review)'
    : 'Comments need a merge or pull request (not the branch comparison)'
  renderSelNote()
  wireDetail(f, s)
}
function wireDetail(/** @type {any} */ f, /** @type {any} */ s) {
  const body = $('#pBody')
  body.querySelectorAll('[data-open]').forEach((a) => {
    ;/** @type {HTMLElement} */ (a).onclick = () => {
      const id = /** @type {string} */ (/** @type {HTMLElement} */ (a).dataset.open)
      openFile(id)
      focusNode(id)
    }
  })
  body.querySelectorAll('tr[data-sym]').forEach((tr) => {
    ;/** @type {HTMLElement} */ (tr).onclick = () => openSymbol(f.id, /** @type {string} */ (/** @type {HTMLElement} */ (tr).dataset.sym))
  })
  if (s) {
    body.querySelectorAll('[data-mh],[data-mb]').forEach((d) => {
      ;/** @type {HTMLElement} */ (d).onclick = () => {
        const p = (/** @type {string|undefined} */ v) => (v ? v.split(',').map(Number) : null)
        const de = /** @type {HTMLElement} */ (d)
        $('#symDiff').innerHTML =
          `<div class="crumbs"><a id="backSym">← whole symbol</a></div>` +
          V.diffTable(f, V.rangeKeep(p(de.dataset.mh), p(de.dataset.mb)), diffOpts(f))
        $('#backSym').onclick = () => openSymbol(f.id, s.name)
        wireLines(f)
      }
    })
  }
  body.querySelectorAll('[data-show-resolved]').forEach((a) => {
    ;/** @type {HTMLElement} */ (a).onclick = () => {
      S.showResolved = true
      ;/** @type {HTMLInputElement} */ ($('#showResolved')).checked = true
      drawDetail()
      renderReview()
    }
  })
  body.querySelectorAll('[data-risk-comment]').forEach((b) => {
    ;/** @type {HTMLElement} */ (b).onclick = () => riskComment(f, Number(/** @type {HTMLElement} */ (b).dataset.riskComment))
  })
  body.querySelectorAll('[data-goto-line]').forEach((b) => {
    ;/** @type {HTMLElement} */ (b).onclick = () => {
      const [h, i] = String(/** @type {HTMLElement} */ (b).dataset.gotoLine)
        .split(':')
        .map(Number)
      scrollToLine({ h, i })
    }
  })
  body.querySelectorAll('[data-show-hunk]').forEach((a) => {
    ;/** @type {HTMLElement} */ (a).onclick = () => {
      S.showHunks.add(`${f.id}:${/** @type {HTMLElement} */ (a).dataset.showHunk}`)
      drawDetail()
    }
  })
  body.querySelectorAll('.tchips').forEach((c) => {
    ;/** @type {HTMLElement} */ (c).onclick = (e) => {
      e.stopPropagation()
      $('#pMsg').classList.remove('err')
      $('#pMsg').textContent = /** @type {HTMLElement} */ (c).dataset.why ?? ''
    }
  })
  wireLines(f)
  wireThreads(body, 'drawer', f)
  wireComposer(body)
}
function scrollToLine(/** @type {{h:number,i:number}} */ at) {
  const tr = /** @type {HTMLElement|null} */ (
    $('#pBody').querySelector(
      `tr[data-h="${at.h}"][data-i="${at.i}"], tr[data-h="${at.h}"][data-l="${at.i}"], tr[data-h="${at.h}"][data-r="${at.i}"]`
    )
  )
  tr?.scrollIntoView({ block: 'center' })
  tr?.classList.add('flash')
  setTimeout(() => tr?.classList.remove('flash'), 1200)
}
/** Line numbers pick lines for a comment; Shift extends within the hunk. */
function wireLines(/** @type {any} */ f) {
  $('#pBody')
    .querySelectorAll('table.diff td.ln')
    .forEach((td) => {
      const cell = /** @type {HTMLElement} */ (td)
      const tr = /** @type {HTMLElement} */ (cell.parentElement)
      if (!tr.dataset.h || cell.classList.contains('fill')) return
      const h = Number(tr.dataset.h)
      const i = Number(cell.dataset.side === 'l' ? tr.dataset.l : cell.dataset.side === 'r' ? tr.dataset.r : tr.dataset.i)
      if (!Number.isInteger(i)) return
      cell.onclick = (e) => pickLine(f, { h, i }, e.shiftKey)
    })
}
function pickLine(/** @type {any} */ f, /** @type {{h:number,i:number}} */ at, /** @type {boolean} */ extend) {
  if (!S.m?.data.mr) {
    $('#pMsg').textContent = 'Comments need a merge or pull request: this view compares a branch.'
    return
  }
  const line = f.hunks[at.h].lines[at.i]
  if (line[0] === '\\') return
  const prev = S.lineSel
  if (extend && prev && prev.fileId === f.id && prev.a.h === at.h) S.lineSel = { fileId: f.id, a: prev.a, b: at }
  else S.lineSel = { fileId: f.id, a: at, b: at }
  const sel = /** @type {{fileId:string, a:{h:number,i:number}, b:{h:number,i:number}}} */ (S.lineSel)
  const [a, b] = sel.a.i <= sel.b.i ? [sel.a, sel.b] : [sel.b, sel.a]
  const text = S.cm && S.cm.kind === 'line' && S.cm.fileId === f.id ? S.cm.text : (S.cm?.prefill ?? '')
  S.cm = { kind: 'line', place: 'drawer', fileId: f.id, a, b, label: `Comment on ${lineLabel(f, a, b)}`, text }
  drawDetail()
  focusComposer()
}
function lineLabel(/** @type {any} */ f, /** @type {{h:number,i:number}} */ a, /** @type {{h:number,i:number}} */ b) {
  const one = (/** @type {{h:number,i:number}} */ x) => {
    const l = f.hunks[x.h].lines[x.i]
    return l[0] === '-' ? `old ${l[1]}` : `${l[2]}`
  }
  return `${V.baseName(f.path)} line${a.i === b.i ? '' : 's'} ${one(a)}${a.i === b.i ? '' : `–${one(b)}`}`
}
function riskComment(/** @type {any} */ f, /** @type {number} */ k) {
  const p = R.placeFindings(f, S.riskMap.get(f.path))[k]
  if (!p || !S.m?.data.mr) return
  const x = p.finding
  const prefill = [`**${x.title}**`, x.risk, x.check ? `Please check: ${x.check}` : ''].filter(Boolean).join('\n\n')
  // the whole range (one hunk) as one comment (GitLab line_range, GitHub start_line..line)
  const r = p.commentRange
  const at = r ? r.b : null
  if (S.detail?.fileId !== f.id) openFile(f.id)
  if (r) {
    S.lineSel = { fileId: f.id, a: r.a, b: r.b }
    S.cm = {
      kind: 'line',
      place: 'drawer',
      fileId: f.id,
      a: r.a,
      b: r.b,
      label: `Comment on ${lineLabel(f, r.a, r.b)} (from the risk analysis)`,
      text: prefill
    }
  } else
    S.cm = {
      kind: 'file',
      place: 'drawer',
      fileId: f.id,
      label: `Comment on ${V.baseName(f.path)} (whole file, from the risk analysis)`,
      text: prefill
    }
  drawDetail()
  if (at) scrollToLine(at)
  focusComposer()
}
/** "Make comment" on a changed function in the Flow tab: its changed lines in one hunk, as a draft. */
function flowComment(/** @type {string} */ filePath, /** @type {{h:number,a:number,b:number}} */ cm, /** @type {string} */ what) {
  const f = S.m?.files.find((/** @type {any} */ x) => x.path === filePath)
  if (!f || !S.m?.data.mr || !f.hunks?.[cm.h]) return
  const a = { h: cm.h, i: cm.a }
  const b = { h: cm.h, i: cm.b }
  if (S.detail?.fileId !== f.id) openFile(f.id)
  else openDrawer()
  S.lineSel = { fileId: f.id, a, b }
  S.cm = { kind: 'line', place: 'drawer', fileId: f.id, a, b, label: `Comment on ${lineLabel(f, a, b)} (${what}, from Flow)`, text: '' }
  drawDetail()
  scrollToLine(b)
  focusComposer()
}
function focusComposer() {
  const ta = /** @type {HTMLTextAreaElement|null} */ (document.querySelector('[data-composer] textarea'))
  if (!ta) return
  ta.focus()
  ta.setSelectionRange(ta.value.length, ta.value.length)
  ta.scrollIntoView({ block: 'nearest' })
}
$('#pComment').onclick = () => {
  const f = S.detail ? S.m?.byId.get(S.detail.fileId) : null
  if (!f || !S.m?.data.mr) return
  S.cm = {
    kind: 'file',
    place: 'drawer',
    fileId: f.id,
    label: `Comment on ${V.baseName(f.path)} (whole file)`,
    text: S.cm?.kind === 'file' && S.cm.fileId === f.id ? S.cm.text : ''
  }
  drawDetail()
  focusComposer()
}

// ---------- diff view: unified / side by side, wide ----------
function applyView() {
  $('#vUnified').setAttribute('aria-pressed', String(S.view === 'unified'))
  $('#vSplit').setAttribute('aria-pressed', String(S.view === 'split'))
  $('#pWide').setAttribute('aria-pressed', String(S.wide))
  $('#pWide').title = S.wide ? 'Back to the normal width' : 'Widen the diff panel to the full width'
  panel.classList.toggle('wide', S.wide)
  updateOccupy()
}
function setView(/** @type {'unified'|'split'} */ v) {
  S.view = v
  if (v === 'split' && !S.wide && panel.offsetWidth < 900) S.wide = true // side by side needs the room
  applyView()
  void storeSet('diffView', { view: S.view, wide: S.wide })
  drawDetail()
}
$('#vUnified').onclick = () => setView('unified')
$('#vSplit').onclick = () => setView('split')
$('#pWide').onclick = () => {
  S.wide = !S.wide
  applyView()
  void storeSet('diffView', { view: S.view, wide: S.wide })
}

// ---------- modal confirmation ----------
/** @returns {Promise<boolean>} */
function confirmModal(/** @type {string} */ html, /** @type {string} */ ok, danger = false) {
  return new Promise((resolve) => {
    $('#modalBody').innerHTML = html
    const okBtn = /** @type {HTMLButtonElement} */ ($('#modalOk'))
    okBtn.textContent = ok
    okBtn.classList.toggle('danger', danger)
    $('#modal').hidden = false
    okBtn.focus()
    const done = (/** @type {boolean} */ v) => {
      $('#modal').hidden = true
      okBtn.onclick = null
      $('#modalCancel').onclick = null
      resolve(v)
    }
    okBtn.onclick = () => done(true)
    $('#modalCancel').onclick = () => done(false)
  })
}

// ---------- review: drafts and threads from GitLab or GitHub ----------
const mrRef = () => ({ workspaceId: S.load?.workspace?.id ?? S.workspaceId, mr: S.m?.data.mr?.iid })
async function loadReview() {
  if (!S.m?.data.mr) {
    S.review = null
    S.counts = new Map()
    renderReview()
    return
  }
  const key = S.key
  try {
    const res = await orcaApi.plugin.request('mr.review.state', mrRef(), { timeoutMs: 60000 })
    if (key !== S.key) return
    if (!res?.ok) throw Object.assign(new Error(res?.error?.message ?? 'no answer'), { code: res?.error?.code })
    S.review = {
      drafts: res.drafts,
      discussions: res.discussions,
      refs: res.refs,
      draftsError: res.draftsError,
      events: res.events ?? ['COMMENT']
    }
    S.reviewError = null
  } catch (e) {
    if (key !== S.key) return
    S.reviewError = String(/** @type {Error} */ (e).message ?? e)
  }
  S.counts = S.review ? R.threadCounts(S.m.files, S.review.discussions) : new Map()
  renderReview()
  render()
  drawDetail()
}
function reviewMsg(/** @type {string} */ text, /** @type {'ok'|'err'|''} */ kind = '') {
  $('#reviewMsg').innerHTML = text
    ? `<div class="note ${kind === 'err' ? 'err-note' : kind === 'ok' ? 'ok-note' : ''}">${V.esc(text)}</div>`
    : ''
}
function draftWhere(/** @type {any} */ d) {
  if (d.replyTo) return 'Reply to a thread'
  const p = d.position
  if (!p) return d.id < 0 && provider() === 'github' ? 'General comment (review summary)' : 'General comment'
  const file = p.new_path ?? p.old_path
  if (p.position_type === 'file') return `${file} (whole file)`
  return `${file}:${p.new_line ?? `${p.old_line} (old)`}`
}
function renderReview() {
  const r = S.review
  const n = r?.drafts.length ?? 0
  const has = !!S.m?.data.mr
  $('#draftCount').textContent = !has
    ? 'Comments need a merge or pull request.'
    : S.reviewError
      ? ''
      : `${n} draft${n === 1 ? '' : 's'} pending`
  $('#reviewHint').innerHTML =
    provider() === 'github'
      ? 'Comments go into your <b>pending review</b> on GitHub: only you see them until you submit the review (GitHub keeps one pending review per person and PR, also the one you started on github.com). Click a line number in a diff to comment on it (Shift-click: a range).'
      : 'Comments are saved as GitLab <b>draft notes</b>: only you see them until you submit the review. Click a line number in a diff to comment on it (Shift-click: a range).'
  $('#submitReview').title = `Publish all your draft comments on ${W().host} (asks first)`
  $('#reviewRefresh').title = `Reload drafts and threads from ${W().host}`
  ;/** @type {HTMLButtonElement} */ ($('#submitReview')).disabled = !n
  $('#submitReview').textContent = n ? `Submit review (${n})` : 'Submit review'
  $('#reviewBtn').textContent = n ? `💬 Review (${n})` : '💬 Review'
  $('#reviewTab').textContent = n ? `Review (${n})` : 'Review'
  if (!has) {
    $('#draftList').innerHTML = ''
    $('#threadList').innerHTML = ''
    return
  }
  if (S.reviewError) {
    $('#draftList').innerHTML = `<div class="note err-note">${V.esc(S.reviewError)}</div>`
    $('#threadList').innerHTML = ''
    return
  }
  if (!r) {
    $('#draftList').innerHTML = '<p class="hint">Loading…</p>'
    return
  }
  const byPath = new Map((S.m?.files ?? []).map((/** @type {any} */ f) => [f.path, f]))
  $('#draftList').innerHTML =
    (r.draftsError ? `<div class="note err-note">${V.esc(r.draftsError)}</div>` : '') +
    (n
      ? r.drafts
          .map((d) => {
            const f = d.position ? (byPath.get(d.position.new_path) ?? byPath.get(d.position.old_path)) : null
            return `<div class="draft-row"><div class="hint">${f ? `<a data-goto-file="${V.esc(f.id)}">${V.esc(draftWhere(d))}</a>` : V.esc(draftWhere(d))}</div>${S.cm?.draftId === d.id && S.cm.place === 'tab' ? cmHtml('tab') : R.draftHtml(d)}</div>`
          })
          .join('')
      : '<p class="hint">No drafts. Click a line number in a file diff to start one.</p>')
  $('#generalBox').innerHTML =
    S.cm?.kind === 'general'
      ? cmHtml('tab')
      : `<button id="generalBtn" ${has ? '' : 'disabled'}>${provider() === 'github' ? 'Write a general comment (review summary)…' : `Write a comment on the ${W().short}…`}</button>`
  const gb = document.getElementById('generalBtn')
  if (gb)
    gb.onclick = () => {
      S.cm = { kind: 'general', place: 'tab', label: `General comment on the ${W().short}`, text: '' }
      renderReview()
      focusComposer()
    }
  const threads = r.discussions.filter(threadVisible)
  const general = threads.filter((t) => !t.position)
  const onFiles = threads.filter((t) => t.position)
  const resolved = r.discussions.filter((t) => t.resolved).length
  const open = r.discussions.filter((t) => t.resolvable && !t.resolved).length
  let h = `<div class="hint">${open} open, ${resolved} resolved${!S.showResolved && resolved ? ' (resolved hidden)' : ''}</div>`
  if (general.length) h += `<h3 class="sub">On the ${W().short}</h3>${threadsHtml(general, 'tab')}`
  if (onFiles.length) {
    h += '<h3 class="sub">On files</h3>'
    for (const t of onFiles) {
      const p = t.position
      const f = byPath.get(p.new_path) ?? byPath.get(p.old_path)
      h += `<div class="thread-ref">${f ? `<a data-goto-file="${V.esc(f.id)}" data-goto-thread="${V.esc(t.id)}">${V.esc(p.new_path ?? p.old_path)}:${p.new_line ?? p.old_line ?? ''}</a>` : `<code>${V.esc(p.new_path ?? p.old_path)}</code> <span class="hint">(not in this diff)</span>`} ${t.resolved ? '<span class="badge ok">resolved</span>' : t.resolvable ? '<span class="badge warn">open</span>' : ''} <span class="hint">${V.esc(t.notes[0].author ?? '')}: ${V.esc(V.trunc(t.notes[0].body.replace(/\s+/g, ' '), 90))}</span></div>`
    }
  }
  if (!threads.length) h += '<p class="hint">No threads.</p>'
  $('#threadList').innerHTML = h
  markListSelection(false)
  const page = /** @type {HTMLElement} */ ($('[data-page="review"]'))
  page.querySelectorAll('[data-goto-file]').forEach((a) => {
    ;/** @type {HTMLElement} */ (a).onclick = () => {
      const id = /** @type {string} */ (/** @type {HTMLElement} */ (a).dataset.gotoFile)
      select(id)
      openFile(id)
      focusNode(id)
      const tid = /** @type {HTMLElement} */ (a).dataset.gotoThread
      if (tid)
        requestAnimationFrame(() =>
          $('#pBody')
            .querySelector(`[data-thread="${CSS.escape(tid)}"]`)
            ?.scrollIntoView({ block: 'center' })
        )
    }
  })
  wireThreads(page, 'tab', null)
  wireComposer(page)
}
/** Reply / resolve on threads and edit / delete on drafts, in the drawer or the Review tab. */
function wireThreads(/** @type {Element} */ root, /** @type {string} */ place, /** @type {any} */ f) {
  root.querySelectorAll('[data-reply]').forEach((b) => {
    ;/** @type {HTMLElement} */ (b).onclick = () => {
      S.cm = { kind: 'reply', place, discussionId: /** @type {HTMLElement} */ (b).dataset.reply, label: 'Reply (draft)', text: '' }
      redrawComments()
      focusComposer()
    }
  })
  root.querySelectorAll('[data-resolve]').forEach((b) => {
    ;/** @type {HTMLElement} */ (b).onclick = () =>
      void resolveThread(
        /** @type {string} */ (/** @type {HTMLElement} */ (b).dataset.resolve),
        /** @type {HTMLElement} */ (b).dataset.to === '1'
      )
  })
  root.querySelectorAll('[data-edit-draft]').forEach((b) => {
    ;/** @type {HTMLElement} */ (b).onclick = () => {
      const id = Number(/** @type {HTMLElement} */ (b).dataset.editDraft)
      const d = S.review?.drafts.find((x) => x.id === id)
      if (!d) return
      S.cm = {
        kind: 'edit',
        place,
        draftId: id,
        discussionId: d.replyTo ?? undefined,
        fileId: f?.id,
        label: `Edit draft · ${draftWhere(d)}`,
        text: d.note
      }
      if (d.position && place === 'drawer' && f) {
        const at = R.placeOnFile(f, [], [d], S.m?.data.refs.head ?? '')
        if (!at.at.size) S.cm.place = 'tab' // a file-level draft: edit it in the Review tab
      }
      redrawComments()
      focusComposer()
    }
  })
  root.querySelectorAll('[data-del-draft]').forEach((b) => {
    ;/** @type {HTMLElement} */ (b).onclick = () => void deleteDraft(Number(/** @type {HTMLElement} */ (b).dataset.delDraft))
  })
  root.querySelectorAll('.md a[data-href]').forEach((a) => {
    ;/** @type {HTMLElement} */ (a).onclick = () => {
      const url = /** @type {HTMLElement} */ (a).dataset.href
      if (url && orcaApi?.shell?.openExternal) void orcaApi.shell.openExternal(url).catch(() => {})
    }
  })
}
function redrawComments() {
  drawDetail()
  renderReview()
}
function wireComposer(/** @type {Element} */ root) {
  const box = root.querySelector('[data-composer]')
  if (!box || !S.cm) return
  const ta = /** @type {HTMLTextAreaElement} */ (box.querySelector('[data-cm-text]'))
  const prev = /** @type {HTMLElement} */ (box.querySelector('[data-cm-preview]'))
  ta.oninput = () => {
    if (S.cm) S.cm.text = ta.value
  }
  ta.onkeydown = (e) => {
    if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') /** @type {HTMLElement} */ (box.querySelector('[data-cm-save]')).click()
  }
  box.querySelectorAll('[data-cm-tab]').forEach((t) => {
    ;/** @type {HTMLElement} */ (t).onclick = () => {
      const pv = /** @type {HTMLElement} */ (t).dataset.cmTab === 'preview'
      box.querySelectorAll('[data-cm-tab]').forEach((x) => x.classList.toggle('sel', x === t))
      prev.innerHTML = pv ? R.md(ta.value) || '<p class="hint">Nothing to preview.</p>' : ''
      prev.hidden = !pv
      ta.hidden = pv
    }
  })
  ;/** @type {HTMLElement} */ (box.querySelector('[data-cm-cancel]')).onclick = () => {
    S.cm = null
    S.lineSel = null
    redrawComments()
  }
  ;/** @type {HTMLElement} */ (box.querySelector('[data-cm-save]')).onclick = () =>
    void saveComment(/** @type {HTMLInputElement|null} */ (box.querySelector('[data-cm-resolve]'))?.checked ?? false)
}
async function saveComment(/** @type {boolean} */ resolve) {
  const c = S.cm
  if (!c || c.busy) return
  if (!c.text?.trim()) {
    c.error = 'Write a comment first.'
    redrawComments()
    return
  }
  c.busy = true
  c.error = ''
  redrawComments()
  /** @type {any} */
  const input = { ...mrRef(), key: S.key, note: c.text, kind: c.kind === 'edit' ? 'general' : c.kind }
  if (c.draftId) input.draftId = c.draftId
  if (c.kind === 'line') Object.assign(input, { fileId: c.fileId, start: c.a, end: c.b })
  if (c.kind === 'file') input.fileId = c.fileId
  if (c.kind === 'reply') Object.assign(input, { discussionId: c.discussionId, resolve })
  try {
    const res = await orcaApi.plugin.request('mr.draft.save', input, { timeoutMs: 60000 })
    if (!res?.ok) {
      c.busy = false
      c.error = `${res?.error?.message ?? 'Not saved.'}${res?.error?.hint ? ` ${res.error.hint}` : ''}`
      redrawComments()
      return
    }
    S.cm = null
    S.lineSel = null
    reviewMsg(
      res.warning ? `Draft saved. ${res.warning}` : 'Draft saved (only you see it until you submit the review).',
      res.warning ? '' : 'ok'
    )
    if (res.warning) $('#pMsg').textContent = res.warning
    await loadReview()
  } catch (e) {
    c.busy = false
    c.error = String(/** @type {Error} */ (e).message ?? e)
    redrawComments()
  }
}
async function deleteDraft(/** @type {number} */ id) {
  const d = S.review?.drafts.find((x) => x.id === id)
  if (!d) return
  if (!(await confirmModal(`<b>Delete this draft?</b><div class="md quote">${R.md(d.note)}</div>`, 'Delete draft', true))) return
  const res = await orcaApi.plugin
    .request('mr.draft.delete', { ...mrRef(), id }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ e) => ({ ok: false, error: { message: e.message } }))
  reviewMsg(res?.ok ? 'Draft deleted.' : `Could not delete: ${res?.error?.message}`, res?.ok ? 'ok' : 'err')
  await loadReview()
}
async function resolveThread(/** @type {string} */ id, /** @type {boolean} */ resolved) {
  const t = S.review?.discussions.find((x) => x.id === id)
  const first = t?.notes[0]
  const ok = await confirmModal(
    `<b>${resolved ? 'Resolve' : 'Reopen'} this thread on ${W().host} now?</b><p>This is not part of your draft review: it changes the thread for everyone at once.</p>${first ? `<div class="quote"><b>${V.esc(first.authorName ?? first.author ?? '')}</b>: ${V.esc(V.trunc(first.body, 300))}</div>` : ''}`,
    resolved ? 'Resolve thread' : 'Reopen thread'
  )
  if (!ok) return
  const res = await orcaApi.plugin
    .request('mr.discussion.resolve', { ...mrRef(), discussionId: id, resolved }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ e) => ({ ok: false, error: { message: e.message } }))
  const msg = res?.ok ? `Thread ${resolved ? 'resolved' : 'reopened'}.` : `Could not change the thread: ${res?.error?.message}`
  reviewMsg(msg, res?.ok ? 'ok' : 'err')
  $('#pMsg').textContent = msg
  await loadReview()
}
async function submitReview() {
  if (!S.m?.data.mr) return
  const pre = await orcaApi.plugin
    .request('mr.review.preview', { ...mrRef(), key: S.key }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ e) => ({ ok: false, error: { message: e.message } }))
  if (!pre?.ok) return reviewMsg(`Could not read your drafts: ${pre?.error?.message}`, 'err')
  if (!pre.items.length) return reviewMsg('No drafts to publish.')
  const w = W()
  const html = `<b>Publish ${pre.items.length} comment${pre.items.length > 1 ? 's' : ''} on ${w.short} ${V.reqRef(provider(), S.m.data.mr.iid)}?</b><p class="hint">Everyone on the ${w.short} will see ${pre.items.length > 1 ? 'them' : 'it'} and get notified. This is exactly what will be posted:</p>${pre.warnings.map((/** @type {string} */ x) => `<div class="note">${V.esc(x)}</div>`).join('')}<ol class="publish-list">${pre.items
    .map(
      (/** @type {any} */ i) =>
        `<li><div class="hint">${V.esc(i.where)}${i.outdated ? ' · <b>outdated position</b>' : ''}${i.resolve ? ' · resolves the thread' : ''}</div><div class="md quote">${R.md(i.note)}</div></li>`
    )
    .join('')}</ol>${R.submitEventHtml(pre.events ?? ['COMMENT'])}`
  if (!(await confirmModal(html, `Publish ${pre.items.length} comment${pre.items.length > 1 ? 's' : ''}`))) return
  const event = /** @type {HTMLInputElement|null} */ ($('#modalBody').querySelector('[name="reviewEvent"]:checked'))?.value ?? 'COMMENT'
  $('#submitReview').setAttribute('disabled', '')
  const res = await orcaApi.plugin
    .request(
      'mr.review.publish',
      { ...mrRef(), key: S.key, ids: pre.items.map((/** @type {any} */ i) => i.id), event },
      { timeoutMs: 120000 }
    )
    .catch((/** @type {any} */ e) => ({ ok: false, error: { message: e.message } }))
  const as = event === 'APPROVE' ? ' and approved' : event === 'REQUEST_CHANGES' ? ', requesting changes' : ''
  reviewMsg(
    res?.ok
      ? `Published ${res.published} comment${res.published > 1 ? 's' : ''} on ${w.host}${as}.${(res.warnings ?? []).length ? ` ${res.warnings.join(' ')}` : ''}`
      : `Not published: ${res?.error?.message}`,
    res?.ok ? ((res.warnings ?? []).length ? 'err' : 'ok') : 'err'
  )
  await loadReview()
}
$('#submitReview').onclick = () => void submitReview()
$('#reviewRefresh').onclick = () => void loadReview()
$('#showResolved').onchange = (e) => {
  S.showResolved = /** @type {HTMLInputElement} */ (e.target).checked
  redrawComments()
}
function showTab(/** @type {string} */ tab) {
  setSide(true)
  document.querySelectorAll('.tab').forEach((x) => x.classList.toggle('sel', /** @type {HTMLElement} */ (x).dataset.tab === tab))
  document
    .querySelectorAll('.tabpage')
    .forEach((p) => /** @type {HTMLElement} */ ((p).hidden = /** @type {HTMLElement} */ (p).dataset.page !== tab))
}
$('#reviewBtn').onclick = () => showTab('review')
$('#riskBtn').onclick = () => showTab('risks')

// ---------- AI risk analysis (only on request) ----------
function applyRisk(/** @type {any} */ result) {
  S.risk = result
  S.riskMap = R.riskByPath(result)
  refreshTags()
  updateRiskFilter()
  $('#legend').innerHTML = V.legendHtml(!!result)
}
function updateRiskFilter() {
  S.filt.riskOnly = S.onlyRisk && S.risk ? new Set([...S.riskMap.values()].filter((r) => r.risk !== 'low').map((r) => r.path)) : null
}
async function loadRisk() {
  if (!S.key) return
  const key = S.key
  const res = await orcaApi.plugin
    .request('mr.risk.get', { key, workspaceId: S.load?.workspace?.id }, { timeoutMs: 30000 })
    .catch(() => null)
  if (key !== S.key || !res?.ok) return
  S.riskPlan = res.plan
  S.riskRunning = res.running
  S.riskError = res.error
  applyRisk(res.result)
  renderRisk(res)
  render()
  drawDetail()
}
function renderRisk(/** @type {any} */ info) {
  const r = S.risk
  const run = S.riskRunning
  ;/** @type {HTMLButtonElement} */ ($('#riskRun')).disabled = !S.m || !!run
  $('#riskRun').textContent = r ? 'Re-run' : 'Analyse risks'
  $('#riskCancel').hidden = !run
  const model = info?.model ?? r?.model ?? ''
  let st = ''
  if (run) st = `<div class="note"><span class="spinner"></span>${V.esc(run.stage)}${run.total ? ` (${run.done}/${run.total})` : ''}</div>`
  else if (S.riskError && S.riskError.code !== 'cancelled')
    st = `<div class="note err-note">${V.esc(S.riskError.message)}${S.riskError.hint ? `<div>${V.esc(S.riskError.hint)}</div>` : ''}</div>`
  else if (S.riskError?.code === 'cancelled') st = '<div class="note">Cancelled.</div>'
  if (r)
    st += `<div class="hint">Ran ${V.esc(new Date(r.ranAt).toLocaleString())} · ${V.esc(r.model)}${r.effort ? ` · effort ${V.esc(r.effort)}` : ''} · ${(r.ms / 1000).toFixed(0)} s · ${r.chunks} part${r.chunks > 1 ? 's' : ''}${r.costUsd != null ? ` · ~$${r.costUsd.toFixed(2)}` : ''} · head <code>${V.shortSha(r.head)}</code></div>`
  else if (!run)
    st += `<div class="hint">Not run for this head. Would send ${info?.plan ? `${info.plan.files} files (${Math.round(info.plan.chars / 1000)}k characters, ${info.plan.chunks} part${info.plan.chunks > 1 ? 's' : ''})` : 'the diff'} to ${V.esc(model)}.</div>`
  if (r && (r.version ?? 1) < 3)
    st +=
      '<div class="note">This analysis is in the older format (one text per reason). Re-run for findings with Risk / Why / Check and line ranges.</div>'
  $('#riskStatus').innerHTML = st
  $('#riskSummary').innerHTML = r?.summary ? `<div class="risk-summary">${R.md(r.summary)}</div>` : ''
  $('#riskList').innerHTML = S.m && r ? R.riskListHtml(S.m, r) : ''
  markListSelection(false)
  $('#risksTab').textContent = r ? `Risks (${r.files.filter((/** @type {any} */ x) => x.risk === 'high').length}▲)` : 'Risks'
  $('#riskList')
    .querySelectorAll('li[data-id]')
    .forEach((li) => {
      const id = /** @type {HTMLElement} */ (li).dataset.id
      if (!id) return
      ;/** @type {HTMLElement} */ (li).onclick = (e) => {
        e.stopPropagation()
        select(id)
        openFile(id)
        focusNode(id)
      }
    })
}
async function runRisk() {
  if (!S.key || !S.m) return
  const info = await orcaApi.plugin
    .request('mr.risk.get', { key: S.key, workspaceId: S.load?.workspace?.id }, { timeoutMs: 30000 })
    .catch(() => null)
  const plan = info?.plan
  const html = `<b>Send this ${W().short} to Claude for a risk analysis?</b><p>The ${W().short} title and description and the diff of <b>${plan?.files ?? '?'} files</b> (${plan ? Math.round(plan.chars / 1000) : '?'}k characters, ${plan?.chunks ?? '?'} call${plan?.chunks > 1 ? 's' : ''}), with their columns, changed symbols and imports, go to <b>Claude (Anthropic)</b>, model <code>${V.esc(info?.model ?? '')}</code>, through your local Claude Code login (<code>claude -p</code>, no tools). Nothing is posted to ${W().host}.</p>${
    plan?.skipped?.length
      ? `<details><summary>${plan.skipped.length} file${plan.skipped.length > 1 ? 's' : ''} not sent</summary><ul>${plan.skipped.map((/** @type {any} */ x) => `<li><code>${V.esc(x.path)}</code> <span class="hint">${V.esc(x.why)}</span></li>`).join('')}</ul></details>`
      : ''
  }`
  if (!(await confirmModal(html, 'Send to Claude'))) return
  S.riskError = null
  S.riskRunning = { stage: 'Starting', done: 0, total: plan?.chunks ?? 0 }
  renderRisk(info)
  const res = await orcaApi.plugin
    .request('mr.risk.run', { key: S.key, workspaceId: S.load?.workspace?.id, force: true }, { timeoutMs: 30000 })
    .catch((/** @type {any} */ e) => ({ ok: false, error: { code: e.code ?? 'failed', message: e.message } }))
  if (!res?.ok) {
    S.riskRunning = null
    S.riskError = res?.error
    renderRisk(info)
  }
}
$('#riskRun').onclick = () => void runRisk()
$('#riskCancel').onclick = () => {
  if (!S.key) return
  $('#riskCancel').setAttribute('disabled', '')
  void orcaApi.plugin
    .request('mr.risk.cancel', { key: S.key }, { timeoutMs: 30000 })
    .finally(() => $('#riskCancel').removeAttribute('disabled'))
}
$('#onlyRisk').onchange = (e) => {
  S.onlyRisk = /** @type {HTMLInputElement} */ (e.target).checked
  updateRiskFilter()
  renderLists()
  render()
}
function onRiskProgress(/** @type {any} */ p) {
  if (p?.key !== S.key) return
  if (p.state === 'running') {
    S.riskRunning = { stage: p.stage, done: p.done, total: p.total }
    renderRisk(null)
  } else {
    S.riskRunning = null
    if (p.error) S.riskError = p.error
    void loadRisk()
  }
}

// ---------- source controls ----------
$('#mode').onchange = (e) => {
  S.mode = /** @type {HTMLSelectElement} */ (e.target).value
  syncSourceControls()
  headerHeight()
  if (S.mode === 'mr') {
    ;/** @type {HTMLInputElement} */ ($('#mrNum')).focus()
    if (!S.mr) return
  }
  void rememberSource()
  void load()
}
function submitMr() {
  const raw = /** @type {HTMLInputElement} */ ($('#mrNum')).value.trim().replace(/^[!#]/, '')
  if (S.mode !== 'mr') {
    void load()
    return
  }
  const n = Number(raw)
  if (!Number.isInteger(n) || n <= 0) {
    showError({ code: 'bad_mr', message: `Type a${provider() === 'github' ? ' PR' : 'n MR'} number, such as 42.` })
    return
  }
  S.mr = n
  void rememberSource()
  void load()
}
$('#loadBtn').onclick = submitMr
$('#mrNum').onkeydown = (e) => {
  if (e.key === 'Enter') submitMr()
}
$('#refreshBtn').onclick = (e) => {
  void refreshWorkspaces(true, true)
  void load({ force: e.altKey })
}

// ---------- workspace picker ----------
/** Ask the worker for the Git workspaces (and, with `withMrs`, their branches' open MRs). */
/** Why the workspace list could not be read (not "0 workspaces"). @type {{code:string,message:string}|null} */
let wsError = null
async function refreshWorkspaces(/** @type {boolean} */ withMrs, refresh = false) {
  try {
    const res = await orcaApi.plugin.request('mr.workspaces', { withMrs, refresh }, { timeoutMs: withMrs ? 60000 : 20000 })
    if (!res || !Array.isArray(res.workspaces))
      throw Object.assign(new Error('The plugin worker gave no workspace list.'), { code: 'bad_answer' })
    S.workspaces = res.workspaces
    if (res.focusedId) S.focusedId = res.focusedId
    S.mrsKnown = res.mrsKnown
    S.mrFailed = res.mrFailed ?? []
    wsError = null
  } catch (e) {
    const err = /** @type {any} */ (e)
    if (withMrs && S.workspaces.length)
      S.mrFailed = [String(err?.message ?? e)] // the list is there; only the MR lookup failed
    else {
      wsError = { code: err?.code ?? 'failed', message: `Could not read the workspace list: ${err?.message ?? e}` }
      if (!S.load) showError(wsError, retryStart)
    }
  }
  renderPicker()
}
/** Retry after a failed start: the workspace list again, then the review. */
async function retryStart() {
  busy('Retrying…')
  await refreshWorkspaces(false, true)
  if (wsError) return
  await refreshWorkspaces(true, true)
  if (S.workspaceId) void load({})
  else {
    const id = V.chooseWorkspace(S.workspaces, {
      picked: SURFACE === 'panel' ? await storeGet('pickedWorkspace', null) : FIXED ? { id: FIXED.workspaceId } : null,
      focusedId: S.focusedId
    })
    if (id) void selectWorkspace(id, false)
    else setState('')
  }
}
function currentWs() {
  return S.workspaces.find((/** @type {any} */ w) => w.id === S.workspaceId) ?? null
}
function renderPicker() {
  const w = currentWs()
  $('#wsLabel').textContent = w
    ? V.workspaceLabel(w)
    : S.workspaces.length
      ? 'Pick a workspace'
      : wsError
        ? 'Workspace list unavailable (see the message)'
        : 'Finding workspaces…'
  $('#wsBtn').title = w ? `${w.path}\nClick to pick another workspace` : 'Pick the workspace to review'
  if (!$('#wsMenu').hidden) renderMenu()
}
function renderMenu() {
  $('#wsList').innerHTML = V.workspaceMenuHtml(S.workspaces, /** @type {HTMLInputElement} */ ($('#wsQ')).value, S.workspaceId, S.focusedId)
  const n = S.workspaces.length
  $('#wsFoot').textContent = wsError
    ? `${wsError.message} ${V.channelHint(wsError)}`
    : `${n} Git workspace${n === 1 ? '' : 's'}${S.mrsKnown ? '' : ' · looking up MRs and PRs…'}${S.mrFailed.length ? ` · MR / PR lookup failed: ${S.mrFailed.join(', ')}` : ''}`
}
function setMenu(/** @type {boolean} */ open) {
  $('#wsMenu').hidden = !open
  $('#wsBtn').setAttribute('aria-expanded', String(open))
  if (open) {
    renderMenu()
    const q = /** @type {HTMLInputElement} */ ($('#wsQ'))
    q.focus()
    q.select()
  }
}
$('#wsBtn').onclick = () => setMenu($('#wsMenu').hidden === true)
$('#wsQ').oninput = renderMenu
$('#wsQ').onkeydown = (e) => {
  if (e.key === 'Escape') setMenu(false)
  if (e.key === 'Enter') /** @type {HTMLElement|null} */ ($('#wsList').querySelector('[data-ws]'))?.click()
}
$('#wsList').onclick = (e) => {
  const b = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (e.target).closest('[data-ws]'))
  if (!b?.dataset.ws) return
  setMenu(false)
  void selectWorkspace(b.dataset.ws, true)
}
$('#wsRefresh').onclick = () => void refreshWorkspaces(true, true)
document.addEventListener('mousedown', (e) => {
  const t = /** @type {HTMLElement} */ (e.target)
  if (!$('#wsMenu').hidden && !t.closest('#wsMenu') && !t.closest('#wsBtn')) setMenu(false)
})
function renderPin() {
  const b = $('#pinBtn')
  b.setAttribute('aria-pressed', String(S.pinned))
  b.title = S.pinned
    ? 'Pinned: stays on this workspace. Click to follow the focused Git workspace again.'
    : 'Following the focused workspace (Git workspaces only; bot chats and plain folders are ignored). Click to pin this one.'
}
$('#pinBtn').onclick = () => {
  S.pinned = !S.pinned
  renderPin()
  void storeSet('pinned', S.pinned)
  if (!S.pinned && S.focusedId && S.focusedId !== S.workspaceId) void selectWorkspace(S.focusedId, false)
}
/** Shows a workspace; `save` remembers it as the picked one (the default next time). */
async function selectWorkspace(/** @type {string} */ id, /** @type {boolean} */ save) {
  const w = S.workspaces.find((/** @type {any} */ x) => x.id === id)
  if (!w) return
  if (save && SURFACE === 'panel') void storeSet('pickedWorkspace', { id: w.id, path: w.path })
  const changed = id !== S.workspaceId
  S.workspaceId = id
  S.workspaceName = w.name
  renderPicker()
  if (!changed && S.load) return
  S.load = null
  renderWhere()
  await restoreSource()
  // an editor tab / popped-out window shows the MR it was opened for
  if (FIXED && FIXED.workspaceId === id && FIXED.mode !== 'auto') {
    S.mode = FIXED.mode
    S.mr = FIXED.mr
    syncSourceControls()
  }
  await load()
}
/** Focus moved in Orca. Follow it only when unpinned and the new workspace is a Git workspace. */
async function onFocus(/** @type {string|null} */ rawId) {
  if (rawId === S.lastFocusRaw) return // terminals opened or renamed in the same workspace
  const first = S.lastFocusRaw === undefined
  S.lastFocusRaw = rawId
  if (!rawId) return
  const match = (/** @type {any[]} */ list) =>
    list.find((w) => w.id === rawId || rawId.endsWith(`::${w.path}`) || w.id.endsWith(`::${rawId}`))
  let w = match(S.workspaces)
  if (!w && !first && S.workspaces.length) {
    await refreshWorkspaces(S.mrsKnown, true) // maybe a workspace created since the list was read
    w = match(S.workspaces)
  }
  if (!w) return // a bot chat, a plain folder or another host: never switch to it
  S.focusedId = w.id
  renderPicker()
  if (first || S.pinned || w.id === S.workspaceId) return // the opening default is chooseWorkspace's
  void selectWorkspace(w.id, false)
}

// ---------- checkout behind the request's head; new commits on it ----------
async function doUpdateCheckout() {
  const c = S.load?.checkout
  if (!c?.canUpdate || !S.m?.data.mr) return
  const ok = await confirmModal(
    `<b>Update your checkout?</b><p>Runs <code>git merge --ff-only</code> on <code>${V.esc(S.load.repo.branch)}</code> in ${V.esc(S.load.repo.root)}: ${c.behind} commit${c.behind > 1 ? 's' : ''} to the ${W().short} head <code>${V.shortSha(S.load.target.head)}</code>. Only a fast-forward: nothing of yours is changed or lost, and it stops if anything is in the way.</p>`,
    'Fast-forward'
  )
  if (!ok) return
  const res = await orcaApi.plugin
    .request('mr.updateCheckout', { workspaceId: S.load?.workspace?.id ?? S.workspaceId, mr: S.m.data.mr.iid }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ e) => ({ ok: false, error: { message: e.message } }))
  const msg = res?.ok ? res.message : `Not updated: ${res?.error?.message}`
  $('#notes').insertAdjacentHTML('afterbegin', `<div class="note ${res?.ok && res.updated ? 'ok-note' : 'err-note'}">${V.esc(msg)}</div>`)
  if (res?.ok && res.updated) void load()
}
let headTimer = /** @type {any} */ (null)
let lastHeadCheck = 0
async function headCheckMinutes() {
  try {
    const v = await orcaApi?.settings?.get('headCheckMinutes')
    return typeof v === 'number' && v >= 0 ? v : 2
  } catch {
    return 2
  }
}
/** Asks GitLab / GitHub for the request's head; a moved head shows a note, the panel never reloads by itself. */
async function checkHead() {
  if (document.visibilityState === 'hidden' || !S.load || S.load.target.mode !== 'mr' || !S.m?.data.mr) return
  lastHeadCheck = Date.now()
  const key = S.key
  const res = await orcaApi.plugin
    .request('mr.headCheck', { workspaceId: S.load.workspace?.id ?? S.workspaceId, mr: S.m.data.mr.iid }, { timeoutMs: 30000 })
    .catch(() => null)
  if (!res?.ok || key !== S.key) return
  const moved = res.head !== S.load.target.head ? res.head : null
  if (moved !== S.newHead) {
    S.newHead = moved
    renderNotes()
    headerHeight()
  }
}
async function startHeadTimer() {
  if (headTimer) clearInterval(headTimer)
  const min = await headCheckMinutes()
  headTimer = min > 0 ? setInterval(() => void checkHead(), min * 60_000) : null
}
document.addEventListener('visibilitychange', async () => {
  const min = await headCheckMinutes()
  if (document.visibilityState === 'visible' && min > 0 && Date.now() - lastHeadCheck > min * 60_000) void checkHead()
})

// ---------- other surfaces: editor tab, pop-out window ----------
/** @type {'panel'|'tab'|'popout'} */
let SURFACE = 'panel'
/** The workspace / MR an editor tab or pop-out shows. @type {{workspaceId:string, mode:string, mr:number|null}|null} */
let FIXED = null
async function renderSurfaceButtons() {
  const info = await orcaApi.plugin.request('mr.surfaces', null, { timeoutMs: 10000 }).catch(() => null)
  $('#popBtn').hidden = SURFACE === 'popout' || !info?.popout
  $('#tabBtn').hidden = SURFACE === 'tab' || !info?.editorTab
  flowInfo = {
    enabled: info?.flow !== false,
    docs: typeof info?.flowDocs === 'string' ? info.flowDocs : null,
    collapseAbove: Number(info?.flowCollapseAbove) || 250
  }
  $('#vFlow').hidden = !flowInfo.enabled
  if (!flowInfo.enabled && mainView === 'flow') setMainView('map', false)
  else if (flowInfo.enabled && mainView !== (await storeGet('mainView', 'map')))
    setMainView((await storeGet('mainView', 'map')) === 'flow' ? 'flow' : 'map', false)
}

// ---------- the main view: the map, or Flow (alpha) ----------
let mainView = 'map'
/** @type {{enabled: boolean, docs: string|null, collapseAbove: number}} */
let flowInfo = { enabled: true, docs: null, collapseAbove: 250 }
/** @type {ReturnType<typeof createFlow>|null} */
let flow = null
function setMainView(/** @type {string} */ v, save = true) {
  mainView = v === 'flow' && flowInfo.enabled ? 'flow' : 'map'
  $('#vMap').setAttribute('aria-pressed', String(mainView === 'map'))
  $('#vFlow').setAttribute('aria-pressed', String(mainView === 'flow'))
  $('#flow').hidden = mainView !== 'flow'
  $('#main').classList.toggle('flow-on', mainView === 'flow')
  if (mainView === 'flow') {
    if (!flow)
      flow = createFlow({
        request: (name, input, opts) => orcaApi.plugin.request(name, input, opts),
        on: (event, fn) => {
          try {
            orcaApi.plugin.on(event, fn)
          } catch {
            // no events: the tab asks again when shown
          }
        },
        storeGet,
        storeSet,
        modelKey: () => S.key,
        load: () => S.load,
        canComment: () => !!S.m?.data.mr,
        comment: flowComment,
        openExternal: (url) => {
          if (orcaApi?.shell?.openExternal) void orcaApi.shell.openExternal(url).catch(() => {})
        },
        docsUrl: () => flowInfo.docs,
        collapseAbove: () => flowInfo.collapseAbove
      })
    flow.show()
  } else flow?.hide()
  if (save) void storeSet('mainView', mainView)
}
$('#vMap').onclick = () => setMainView('map')
$('#vFlow').onclick = () => setMainView('flow')
/** The Orca theme as it is now, for the browser window (which has no Orca tokens). */
function captureTheme() {
  const cs = getComputedStyle(document.documentElement)
  /** @type {Record<string, string>} */
  const tokens = {}
  for (const n of V.ORCA_TOKENS) {
    const v = cs.getPropertyValue(n).trim()
    if (v) tokens[n] = v
  }
  return { mode: document.documentElement.dataset.mode === 'dark' ? 'dark' : 'light', tokens }
}
function popMsg(/** @type {string} */ html) {
  $('#popMsg').innerHTML = html
  $('#popMsg').hidden = !html
  headerHeight()
}
$('#popBtn').onclick = async () => {
  popMsg('<span class="spinner"></span>Opening a browser window…')
  const res = await orcaApi.plugin
    .request(
      'mr.popout.open',
      {
        workspaceId: S.load?.workspace?.id ?? S.workspaceId,
        mode: S.mode,
        mr: S.mode === 'mr' ? S.mr : (S.m?.data.mr?.iid ?? null),
        theme: captureTheme()
      },
      { timeoutMs: 20000 }
    )
    .catch((/** @type {any} */ e) => ({ ok: false, error: { message: e.message } }))
  if (!res?.ok) return popMsg(`Could not pop out: ${V.esc(res?.error?.message ?? 'no answer')} <a id="popClose">close</a>`)
  popMsg(
    `${res.opened ? 'Opened in your browser.' : 'Open this link in your browser:'} The window is served by the plugin on 127.0.0.1 only, with a one-time token; it stops with the plugin. <input id="popUrl" readonly value="${V.esc(res.url)}" aria-label="Pop-out link" /> <button class="small" id="popCopy">Copy link</button> <a id="popClose">close</a>`
  )
  const input = /** @type {HTMLInputElement} */ ($('#popUrl'))
  $('#popCopy').onclick = async () => {
    input.select()
    try {
      await navigator.clipboard.writeText(input.value)
      $('#popCopy').textContent = 'Copied'
    } catch {
      $('#popCopy').textContent = 'Press Cmd+C'
    }
  }
  wirePopClose()
}
function wirePopClose() {
  document.getElementById('popClose')?.addEventListener('click', () => popMsg(''))
}
$('#tabBtn').onclick = async () => {
  popMsg('<span class="spinner"></span>Opening an editor tab…')
  const res = await orcaApi.plugin
    .request(
      'mr.openTab',
      {
        workspaceId: S.load?.workspace?.id ?? S.workspaceId,
        mode: S.mode,
        mr: S.mode === 'mr' ? S.mr : (S.m?.data.mr?.iid ?? null),
        baseRef: S.load?.target?.baseRef ?? null
      },
      { timeoutMs: 20000 }
    )
    .catch((/** @type {any} */ e) => ({ ok: false, error: { message: e.message } }))
  popMsg(
    res?.ok
      ? res.opened
        ? ''
        : `${V.esc(res.message ?? 'Could not open the tab.')} <a id="popClose">close</a>`
      : `Could not open a tab: ${V.esc(res?.error?.message ?? 'no answer')} <a id="popClose">close</a>`
  )
  wirePopClose()
}

// ---------- start ----------
async function waitForOrca() {
  for (let i = 0; i < 40; i++) {
    const o = /** @type {any} */ (globalThis).orca
    if (o?.plugin) return o
    await new Promise((r) => setTimeout(r, 50))
  }
  return null
}
async function start() {
  applyTheme()
  headerHeight()
  window.addEventListener('resize', headerHeight)
  if (matchMedia('(min-width: 761px)').matches) setSide(true)
  orcaApi = await waitForOrca()
  if (!orcaApi) {
    showError({ code: 'no_host', message: 'This page must run inside Orca as the Spyhop panel.' })
    return
  }
  S.theme = THEMES.includes(await storeGet('theme', 'auto')) ? await storeGet('theme', 'auto') : 'auto'
  applyTheme()
  try {
    orcaApi.on('theme', applyTheme)
  } catch {
    // older hosts: the class on <html> still changes
  }
  try {
    orcaApi.plugin.on('mr.progress', (/** @type {any} */ p) => {
      if ($('#state').querySelector('.spinner')) busy(p.stage + '…', p.detail ?? '')
    })
    orcaApi.plugin.on('mr.risk.progress', onRiskProgress)
  } catch {
    // progress is optional
  }
  const sf = await storeGet('statusFilter', null)
  if (Array.isArray(sf)) S.filt.st = new Set(sf.filter((x) => V.STATUSES.includes(x)))
  const tf = (await storeGet('tagFilter', null)) || {}
  for (const t of Array.isArray(tf.only) ? tf.only : []) S.filt.tagOnly.add(t)
  for (const t of Array.isArray(tf.hide) ? tf.hide : []) S.filt.tagHide.add(t)
  widths = (await storeGet('panelWidths', {})) || {}
  applyWidths()
  const dv = await storeGet('diffView', null)
  if (dv?.view === 'split' || dv?.view === 'unified') S.view = dv.view
  S.wide = dv?.wide === true
  applyView()
  S.pinned = (await storeGet('pinned', false)) === true
  // where this page runs: the sidebar panel, an editor tab (a .spyhop pointer) or a pop-out window
  // Orca gives every frame of a plugin with a custom editor an `orca.document`, the sidebar panel too
  // (where it never answers), so the editor tab is told apart by its own entry page (src/tab.html).
  const tabPage = document.querySelector('meta[name="spyhop-surface"]')?.getAttribute('content') === 'tab'
  SURFACE = orcaApi.surface === 'popout' ? 'popout' : tabPage && orcaApi.document ? 'tab' : 'panel'
  if (SURFACE === 'popout') FIXED = V.pointerFrom(/** @type {any} */ (globalThis).__spyhopBoot)
  if (SURFACE === 'tab') {
    try {
      const doc = await Promise.race([
        orcaApi.document.get(),
        new Promise((_r, rej) => setTimeout(() => rej(new Error('no document')), 10000))
      ])
      FIXED = V.pointerFrom(doc?.content?.kind === 'text' ? doc.content.text : null)
    } catch {
      FIXED = null
    }
    if (!FIXED) showError({ code: 'bad_pointer', message: 'This .spyhop file does not say which workspace and MR to show.' })
  }
  if (SURFACE !== 'panel') {
    S.pinned = true // stays on its MR; never written back, so the sidebar keeps its own choice
    $('#pinBtn').hidden = true
    document.documentElement.dataset.surface = SURFACE
  }
  renderPin()
  void renderSurfaceButtons()
  const picked = SURFACE === 'panel' ? await storeGet('pickedWorkspace', null) : FIXED ? { id: FIXED.workspaceId } : null
  try {
    // Fires once with the current context as we subscribe, then on every focus or terminal change.
    orcaApi.on('workspace.changed', (/** @type {any} */ payload) => void onFocus(payload?.context?.workspaceId ?? null))
  } catch {
    // no workspace events: the picker still works
  }
  // Git workspaces first (fast), then their open MRs / PRs (one glab or gh list per project).
  await refreshWorkspaces(false)
  const early = V.findWorkspace(S.workspaces, picked)
  if (early) void selectWorkspace(early.id, false)
  else if (S.workspaces.length) busy('Looking for workspaces with an open merge or pull request…')
  await refreshWorkspaces(true)
  if (!S.workspaceId) {
    const id = V.chooseWorkspace(S.workspaces, { picked, focusedId: S.focusedId })
    if (id) void selectWorkspace(id, false)
    else if (wsError) showError(wsError, retryStart)
    else
      showError(
        {
          code: 'no_workspaces',
          message: 'No Git workspace found in Orca.',
          hint: 'The panel reviews workspaces whose folder is a Git repository on this machine.'
        },
        retryStart
      )
  }
}
void start()

// For the headless harness and debugging.
;/** @type {any} */ (globalThis).__spyhop = {
  S,
  checkHead,
  doUpdateCheckout,
  openFile,
  openSymbol,
  fit,
  load,
  selectWorkspace,
  onFocus,
  select,
  pickLine,
  setView,
  loadReview,
  loadRisk,
  drawDetail,
  state: () => ({ k, tx, ty }),
  setMainView,
  flow: () => flow?.debug() ?? null
}
