// @ts-check
// Spyhop panel: talks to the plugin worker through Orca's frame API (global `orca`), draws the
// zoomable map and the detail drawer. All model-to-HTML logic lives in ./logic.js.
import * as viewLogic from './logic.js'
import * as reviewView from './review.js'
import * as resize from './resize.js'
import * as tagView from './tags.js'
import { createFlow } from './flow.js'

/** Orca's frame API and which surface this page is. */
export const host = {
  /** Orca's frame API (global `orca`, or the pop-out's shim). @type {any} */
  orca: null,
  /** @type {'panel'|'tab'|'popout'} */
  surface: 'panel',
  /** The workspace / MR an editor tab or pop-out shows. @type {{workspaceId:string, mode:string, mr:number|null}|null} */
  fixed: null
}
const getElement = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (document.querySelector(selector))
const SVGNS = 'http://www.w3.org/2000/svg'
/** @param {string} tag @param {Record<string, any>} attrs @param {Element} [parent] */
const svgElement = (tag, attrs = {}, parent) => {
  const element = document.createElementNS(SVGNS, tag)
  for (const name in attrs) element.setAttribute(name, String(attrs[name]))
  if (parent) parent.appendChild(element)
  return element
}

// ---------- state ----------
const state = {
  /** @type {string|null} */ workspaceId: null,
  /** @type {string|null} */ workspaceName: null,
  mode: 'auto',
  /** @type {number|null} */ mr: null,
  /** @type {string|null} */ key: null,
  /** @type {any} */ load: null,
  /** @type {ReturnType<typeof viewLogic.prepare>|null} */ m: null,
  filt: viewLogic.defaultFilters(),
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
    const value = await host.orca?.storage?.get(key)
    return value ?? fallback
  } catch {
    return fallback
  }
}
async function storeSet(/** @type {string} */ key, /** @type {any} */ value) {
  // a tab or pop-out shares the panel's settings and filters, but not its workspace choice / pin
  if (host.surface !== 'panel' && ['pinned', 'pickedWorkspace', 'sourceByWorkspace'].includes(key)) return
  try {
    await host.orca?.storage?.set(key, value)
  } catch {
    // storage is a convenience; ignore refusals
  }
}

// ---------- theme ----------
const THEMES = ['auto', 'light', 'dark']
function orcaMode() {
  const classes = document.documentElement.classList
  if (classes.contains('dark')) return 'dark'
  if (classes.contains('light')) return 'light'
  return null
}
function applyTheme() {
  const orcaTheme = orcaMode()
  const sys = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  const mode = state.theme === 'auto' ? (orcaTheme ?? sys) : state.theme
  const root = document.documentElement
  root.dataset.mode = mode
  // Orca's tokens describe its current mode; use them unless the person forced the other one.
  if (orcaTheme && (state.theme === 'auto' || state.theme === orcaTheme)) root.dataset.tokens = 'orca'
  else delete root.dataset.tokens
  const btn = getElement('#themeBtn')
  btn.title =
    state.theme === 'auto'
      ? `Theme: follows Orca (${mode}). Click for light.`
      : `Theme: ${state.theme}. Click for ${state.theme === 'light' ? 'dark' : 'follow Orca'}.`
  btn.textContent = state.theme === 'auto' ? '◐' : state.theme === 'light' ? '☀' : '☾'
}
getElement('#themeBtn').onclick = () => {
  state.theme = THEMES[(THEMES.indexOf(state.theme) + 1) % THEMES.length]
  applyTheme()
  void storeSet('theme', state.theme)
}
matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme)

// ---------- header and states ----------
function setState(/** @type {string} */ html) {
  getElement('#state').innerHTML = html
}
function busy(/** @type {string} */ text, /** @type {string} */ detail = '') {
  setState(
    `<div class="box"><span class="spinner"></span>${viewLogic.escapeHtml(text)}${detail ? `<div class="hint">${viewLogic.escapeHtml(detail)}</div>` : ''}</div>`
  )
}
/** @param {{code:string,message:string,hint?:string}} err @param {(() => void)|null} [retry] */
function showError(err, retry = null) {
  const hint = err.hint ?? viewLogic.channelHint(err)
  setState(
    `<div class="box err"><b>${viewLogic.escapeHtml(err.message)}</b>${hint ? `<div>${viewLogic.escapeHtml(hint)}</div>` : ''}<div class="hint">${viewLogic.escapeHtml(err.code)}</div>${retry ? '<div class="retry-row"><button class="small primary" id="retryBtn">Retry</button></div>' : ''}</div>`
  )
  if (retry) getElement('#retryBtn').onclick = retry
}
/** GitLab or GitHub for what is shown (or the picked workspace before it loads). */
function provider() {
  return (
    state.m?.data.mr?.provider ??
    state.load?.remote?.provider ??
    state.workspaces.find((/** @type {any} */ workspace) => workspace.id === state.workspaceId)?.provider ??
    null
  )
}
const requestWords = () => viewLogic.hostWords(provider())
function headerHeight() {
  document.documentElement.style.setProperty('--header-h', `${getElement('#top').offsetHeight}px`)
}
function syncSourceControls() {
  ;/** @type {HTMLSelectElement} */ (getElement('#mode')).value = state.mode
  const numberInput = /** @type {HTMLInputElement} */ (getElement('#mrNum'))
  numberInput.hidden = state.mode !== 'mr'
  if (state.mode === 'mr' && state.mr) numberInput.value = String(state.mr)
}
function renderWhere() {
  const loaded = state.load
  if (!loaded) {
    getElement('#where').innerHTML = state.workspaceName ? `Workspace <b>${viewLogic.escapeHtml(state.workspaceName)}</b>` : ''
    return
  }
  const workspace = loaded.workspace
  const target =
    loaded.target.mode === 'mr'
      ? `${requestWords().short} ${viewLogic.requestRef(provider(), loaded.target.mr)}`
      : `branch vs ${viewLogic.escapeHtml(loaded.target.baseRef ?? 'default branch')}`
  getElement('#where').innerHTML =
    `<span><b>${viewLogic.escapeHtml(workspace?.name ?? '')}</b> · <code>${viewLogic.escapeHtml(loaded.repo.branch ?? '(detached)')}</code> · ${target} · base <code title="${viewLogic.escapeHtml(loaded.target.base)}">${viewLogic.shortSha(loaded.target.base)}</code> head <code title="${viewLogic.escapeHtml(loaded.target.head)}">${viewLogic.shortSha(loaded.target.head)}</code></span><span class="hint" title="${viewLogic.escapeHtml(loaded.typescript?.path ?? 'No TypeScript compiler found')}">${viewLogic.tsSourceText(loaded.typescript)} · ${viewLogic.fetchText(loaded.fetch)}${loaded.cached ? 'cached' : `built in ${(loaded.ms / 1000).toFixed(1)} s`}</span>`
}
function renderNotes() {
  const loaded = state.load
  const notes = loaded?.notes ?? []
  const alts = loaded?.alternatives ?? []
  getElement('#notes').innerHTML =
    notes.map((/** @type {string} */ note) => `<div class="note">${viewLogic.escapeHtml(note)}</div>`).join('') +
    viewLogic.checkoutNoteHtml(loaded?.checkout ?? null, requestWords().short) +
    (state.newHead
      ? `<div class="note new-head">New commits on the ${requestWords().short} (head ${viewLogic.shortSha(loaded?.target.head)} → ${viewLogic.shortSha(state.newHead)}). <button class="small primary" id="newHeadRefresh">Refresh</button></div>`
      : '') +
    (alts.length
      ? `<div class="note alt">Other open ${requestWords().short}s for this branch: ${alts.map((/** @type {any} */ alternative) => `<a data-mr="${alternative.iid}" title="${viewLogic.escapeHtml(alternative.title)}">${viewLogic.requestRef(provider(), alternative.iid)} → ${viewLogic.escapeHtml(alternative.target)}</a>`).join('')}</div>`
      : '')
  document.getElementById('updateCheckout')?.addEventListener('click', () => void doUpdateCheckout())
  document.getElementById('newHeadRefresh')?.addEventListener('click', () => {
    state.newHead = null
    void load()
  })
  getElement('#notes')
    .querySelectorAll('[data-mr]')
    .forEach((link) => {
      ;/** @type {HTMLElement} */ (link).onclick = () => {
        state.mode = 'mr'
        state.mr = Number(/** @type {HTMLElement} */ (link).dataset.mr)
        syncSourceControls()
        void rememberSource()
        void load()
      }
    })
}
function renderTitle() {
  const data = state.m?.data
  if (!data) {
    getElement('#title').textContent = 'Spyhop'
    getElement('#totals').innerHTML = ''
    return
  }
  if (data.mr) {
    getElement('#title').innerHTML =
      `<a id="mrLink" title="Open the ${requestWords().request} on ${requestWords().host} in the browser">${viewLogic.requestRef(provider(), data.mr.iid)}</a> ${viewLogic.escapeHtml(data.mr.title)}`
    getElement('#title').title = `${data.mr.title}\n${data.mr.source} → ${data.mr.target}${data.mr.author ? ` · @${data.mr.author}` : ''}`
    getElement('#mrLink').onclick = () => {
      const url = data.mr.url
      if (host.orca?.shell?.openExternal) void host.orca.shell.openExternal(url).catch(() => {})
    }
  } else {
    getElement('#title').textContent = `${state.load?.repo.branch ?? 'HEAD'} vs ${state.load?.target.baseRef ?? 'default branch'}`
  }
  getElement('#totals').innerHTML = viewLogic.totalsHtml(data)
}

// ---------- loading ----------
async function rememberSource() {
  if (!state.workspaceId) return
  const map = (await storeGet('sourceByWorkspace', {})) || {}
  if (state.mode === 'auto') delete map[state.workspaceId]
  else map[state.workspaceId] = { mode: state.mode, mr: state.mr }
  await storeSet('sourceByWorkspace', map)
}
async function restoreSource() {
  const map = (await storeGet('sourceByWorkspace', {})) || {}
  const saved = state.workspaceId ? map[state.workspaceId] : null
  state.mode = saved?.mode ?? 'auto'
  state.mr = saved?.mr ?? null
  syncSourceControls()
}

/** @param {{force?: boolean}} [options] */
async function load(options = {}) {
  if (!host.orca) return
  if (!state.workspaceId) {
    if (workspaceList.error) showError(workspaceList.error, retryStart)
    else showError({ code: 'no_workspace', message: 'Pick a workspace to review.', hint: 'Use the workspace picker at the top.' })
    return
  }
  const loadSeq = ++state.seq
  busy(
    state.mode === 'mr'
      ? `Loading ${requestWords().short} ${viewLogic.requestRef(provider(), state.mr)}…`
      : provider()
        ? `Finding the ${requestWords().request}…`
        : 'Finding the merge or pull request…'
  )
  getElement('#refreshBtn').setAttribute('disabled', '')
  try {
    const input = { workspaceId: state.workspaceId, mode: state.mode, mr: state.mode === 'mr' ? state.mr : null, force: !!options.force }
    const answer = await host.orca.plugin.request('mr.load', input, { timeoutMs: 120000 })
    if (loadSeq !== state.seq) return
    if (!answer?.ok) {
      state.load = null
      renderWhere()
      renderNotes()
      if (answer?.workspace)
        getElement('#where').innerHTML =
          `Workspace <b>${viewLogic.escapeHtml(answer.workspace.name)}</b> <span class="hint">${viewLogic.escapeHtml(answer.workspace.path)}</span>`
      showError(answer?.error ?? { code: 'failed', message: 'The worker gave no answer.' }, () => void load(options))
      clearMap()
      return
    }
    state.load = answer
    state.newHead = null
    void startHeadTimer()
    renderWhere()
    renderNotes()
    if (answer.key === state.key && state.m && !options.force) {
      setState('')
      headerHeight()
      return // same head SHA: keep zoom, filters and the open drawer
    }
    busy('Receiving the model…', `${Math.round(answer.size / 1024)} KB in ${answer.chunks} part${answer.chunks > 1 ? 's' : ''}`)
    let text = ''
    for (let i = 0; i < answer.chunks; i++) {
      const part = await host.orca.plugin.request('mr.chunk', { key: answer.key, index: i }, { timeoutMs: 60000 })
      if (loadSeq !== state.seq) return
      if (part?.error) throw Object.assign(new Error(part.error.message), { code: part.error.code })
      text += part.data
    }
    showModel(JSON.parse(text), answer.key)
  } catch (error) {
    if (loadSeq !== state.seq) return
    const err = /** @type {any} */ (error)
    showError(
      {
        code: err?.code ?? 'failed',
        message: err?.message ?? String(error),
        hint:
          err?.code === 'timeout'
            ? 'Building the model took longer than two minutes. If this keeps happening, the plugin may have been changed or need approval: reopen the panel, or run orca plugin dev load <plugin folder> --json and approve.'
            : undefined
      },
      () => void load(options)
    )
  } finally {
    if (loadSeq === state.seq) getElement('#refreshBtn').removeAttribute('disabled')
    headerHeight()
  }
}

function clearMap() {
  state.m = null
  state.key = null
  renderTitle()
  getElement('#gBoxes').textContent = ''
  getElement('#gEdges').textContent = ''
  getElement('#gNodes').textContent = ''
  getElement('#order').innerHTML = ''
  getElement('#symList').innerHTML = ''
  closeDetail()
}

/** @param {any} data @param {string} key */
function showModel(data, key) {
  state.m = viewLogic.prepare(data)
  state.key = key
  state.collapsed.clear()
  state.selected = null
  closeDetail()
  setState(data.files.length ? '' : '<div class="box"><b>No changes.</b>The diff between base and head is empty.</div>')
  renderTitle()
  renderStatusFilters()
  state.showHunks.clear()
  renderTagFilters()
  getElement('#stats').innerHTML = viewLogic.statsHtml(state.m)
  getElement('#layoutRules').innerHTML = viewLogic.layoutRulesHtml(data)
  getElement('#orderHint').textContent = viewLogic.orderHint(data)
  getElement('#unclassified').innerHTML = viewLogic.unclassifiedHtml(data)
  getElement('#unresolved').innerHTML = viewLogic.unresolvedHtml(data)
  state.review = null
  state.reviewError = null
  state.counts = new Map()
  state.cm = null
  state.lineSel = null
  state.risk = null
  state.riskMap = new Map()
  state.riskRunning = null
  state.riskError = null
  updateRiskFilter()
  getElement('#legend').innerHTML = viewLogic.legendHtml(false)
  renderLists()
  render()
  renderReview()
  renderRisk(null)
  requestAnimationFrame(fit)
  void loadReview()
  void loadRisk()
  mainViewState.flow?.reset()
}

// ---------- side lists ----------
function renderStatusFilters() {
  if (!state.m) return
  const files = state.m.files
  const bulkState = state.filt.st.size === viewLogic.STATUSES.length ? 'all' : state.filt.st.size === 0 ? 'none' : 'mixed'
  getElement('#statusFilters').innerHTML =
    tagView.bulkHtml(bulkState, 'status') +
    viewLogic.STATUSES.map(
      (status) =>
        `<label class="chk"><input type="checkbox" data-st="${status}" ${state.filt.st.has(status) ? 'checked' : ''} /> <span class="st-${status}">■</span> ${status} (${files.filter((/** @type {any} */ file) => file.status === status).length})</label>`
    ).join('')
  const changed = () => {
    void storeSet('statusFilter', [...state.filt.st])
    renderStatusFilters()
    renderLists()
    render()
    drawDetail()
  }
  getElement('#statusFilters')
    .querySelectorAll('[data-st]')
    .forEach((checkbox) => {
      const box = /** @type {HTMLInputElement} */ (checkbox)
      box.onchange = () => {
        const status = /** @type {string} */ (box.dataset.st)
        box.checked ? state.filt.st.add(status) : state.filt.st.delete(status)
        changed()
      }
    })
  getElement('#statusFilters')
    .querySelectorAll('[data-bulk]')
    .forEach((button) => {
      ;/** @type {HTMLElement} */ (button).onclick = () => {
        state.filt.st = new Set(/** @type {HTMLElement} */ (button).dataset.bulk === 'all' ? viewLogic.STATUSES : [])
        changed()
      }
    })
}
function renderTagFilters() {
  if (!state.m) return
  getElement('#tagFilters').innerHTML = tagView.tagFilterHtml(
    tagView.tagCounts(state.m.files.map((/** @type {any} */ file) => file.tagsEff)),
    {
      only: state.filt.tagOnly,
      hide: state.filt.tagHide
    }
  )
  getElement('#tagFilters')
    .querySelectorAll('[data-tagmode]')
    .forEach((button) => {
      ;/** @type {HTMLElement} */ (button).onclick = () => {
        const id = /** @type {string} */ (/** @type {HTMLElement} */ (button).dataset.tagid)
        const mode = /** @type {HTMLElement} */ (button).dataset.tagmode
        state.filt.tagOnly.delete(id)
        state.filt.tagHide.delete(id)
        if (mode === 'only') state.filt.tagOnly.add(id)
        if (mode === 'hide') state.filt.tagHide.add(id)
        tagFilterChanged()
      }
    })
  getElement('#tagFilters')
    .querySelectorAll('[data-bulk]')
    .forEach((button) => {
      ;/** @type {HTMLElement} */ (button).onclick = () => {
        state.filt.tagOnly.clear()
        state.filt.tagHide.clear()
        if (/** @type {HTMLElement} */ (button).dataset.bulk === 'none')
          for (const tagId of tagView.FILTER_IDS) state.filt.tagHide.add(tagId)
        tagFilterChanged()
      }
    })
}
/** One place for the map, the lists and the diff folding to follow a tag filter change. */
function tagFilterChanged() {
  void storeSet('tagFilter', { only: [...state.filt.tagOnly], hide: [...state.filt.tagHide] })
  renderTagFilters()
  renderLists()
  render()
  drawDetail()
}
/** Recomputes the tags with the AI's logic reasons of the current risk result. */
function refreshTags() {
  if (!state.m) return
  for (const file of state.m.files) file.tagsEff = tagView.effectiveTags(file, state.riskMap.get(file.path))
  renderTagFilters()
}
function renderLists() {
  if (!state.m) return
  getElement('#order').innerHTML = viewLogic.orderHtml(state.m, state.filt)
  getElement('#symList').innerHTML = viewLogic.symbolListHtml(state.m, state.filt)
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
  for (const row of rows) {
    const element = /** @type {HTMLElement} */ (row)
    const id = element.dataset.id ?? element.dataset.file ?? element.dataset.gotoFile
    const on = !!state.selected && id === state.selected
    const target = element.matches('[data-goto-file]')
      ? /** @type {HTMLElement} */ (element.closest('.draft-row, .thread-ref') ?? element)
      : element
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
getElement('#order').onclick = (event) => {
  const item = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (event.target).closest('li[data-id]'))
  if (item?.dataset.id) {
    select(item.dataset.id)
    openFile(item.dataset.id)
    focusNode(item.dataset.id)
  }
}
getElement('#symList').onclick = (event) => {
  const row = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (event.target).closest('tr[data-sym]'))
  if (row?.dataset.file && row.dataset.sym) {
    select(row.dataset.file)
    openSymbol(row.dataset.file, row.dataset.sym)
    focusNode(row.dataset.file)
  }
}
document.querySelectorAll('.tab').forEach((tabButton) => {
  ;/** @type {HTMLElement} */ (tabButton).onclick = () => {
    const tab = /** @type {HTMLElement} */ (tabButton).dataset.tab
    document.querySelectorAll('.tab').forEach((other) => other.classList.toggle('sel', other === tabButton))
    document.querySelectorAll('.tabpage').forEach((page) => {
      const element = /** @type {HTMLElement} */ (page)
      element.hidden = element.dataset.page !== tab
    })
  }
})
for (const filterName of /** @type {const} */ (['hideTests', 'hideStories', 'hideI18n', 'showExt', 'showSyms'])) {
  getElement('#' + filterName).onchange = (event) => {
    state.filt[filterName] = /** @type {HTMLInputElement} */ (event.target).checked
    renderLists()
    render()
  }
}
getElement('#q').oninput = (event) => {
  state.filt.q = /** @type {HTMLInputElement} */ (event.target).value.trim().toLowerCase()
  renderLists()
  render()
}
function setSide(/** @type {boolean} */ open) {
  const before = svg.getBoundingClientRect().left
  getElement('#app').classList.toggle('side-closed', !open)
  headerHeight()
  applyWidths()
  // the map area moved: shift the drawing back so it stays where it was on screen
  const delta = svg.getBoundingClientRect().left - before
  if (delta) {
    mapView.panX = resize.keepView(mapView.panX, delta)
    apply()
  }
}
getElement('#sideBtn').onclick = () => setSide(getElement('#app').classList.contains('side-closed'))

// ---------- map ----------
const svg = /** @type {SVGSVGElement} */ (/** @type {unknown} */ (getElement('#graph')))
const viewportGroup = getElement('#vp')
const boxLayer = getElement('#gBoxes')
const edgeLayer = getElement('#gEdges')
const nodeLayer = getElement('#gNodes')
/** " · API 2 · LOGIC 5" for the visible files of a column. */
function groupTags(/** @type {string} */ cat) {
  if (!state.m) return ''
  const files = state.m.files.filter((/** @type {any} */ file) => file.category === cat && viewLogic.visible(file, state.filt))
  const counts = tagView.tagCounts(files.map((/** @type {any} */ file) => file.tagsEff))
  return ['api', 'logic', 'formatting']
    .filter((tagId) => counts[tagId])
    .map((tagId) => ` · ${tagView.TAG_LABEL[tagId]} ${counts[tagId]}`)
    .join('')
}
function render() {
  if (!state.m) return
  const model = state.m
  state.layout = viewLogic.computeLayout(model, state.filt, state.collapsed)
  boxLayer.textContent = ''
  edgeLayer.textContent = ''
  nodeLayer.textContent = ''
  for (const box of state.layout.boxes) {
    const group = svgElement('g', {}, boxLayer)
    svgElement(
      'rect',
      {
        x: box.x,
        y: box.y,
        width: box.w,
        height: box.h,
        rx: box.kind === 'g' ? 10 : 6,
        class: box.collapsed ? 'collapsed-box' : box.kind === 'g' ? 'g-box' : 'p-box'
      },
      group
    )
    const text = svgElement(
      'text',
      { x: box.x + 10, y: box.y + (box.kind === 'g' ? 20 : 15), class: box.kind === 'g' ? 'g-title' : 'p-title' },
      group
    )
    const caret = box.collapsed ? '▸ ' : '▾ '
    text.textContent =
      box.kind === 'g'
        ? `${caret}${box.label} · ${box.count} file${box.count > 1 ? 's' : ''}${box.cat !== 'unchanged' ? ` · +${box.add} −${box.del}${groupTags(box.cat)}` : ''}`
        : `${caret}${viewLogic.truncate(box.label, 46)} (${box.count})`
    svgElement('title', {}, text).textContent = 'Click to collapse / expand'
    text.addEventListener('click', (event) => {
      event.stopPropagation()
      if (moved) return
      state.collapsed.has(box.id) ? state.collapsed.delete(box.id) : state.collapsed.add(box.id)
      render()
    })
    if (box.collapsed && box.kind === 'g')
      svgElement('text', { x: box.x + 10, y: box.y + 40, class: 'n-sub' }, group).textContent = 'collapsed — click the title to expand'
  }
  const maxLines = Math.max(...model.files.map((/** @type {any} */ file) => file.add + file.del), 1)
  for (const node of model.all) {
    const rect = state.layout.pos.get(node.id)
    if (!rect) continue
    const fileRisk = node.status !== 'unchanged' ? state.riskMap.get(node.path) : null
    const risk = fileRisk && fileRisk.risk !== 'low' ? fileRisk.risk : null
    const group = svgElement(
      'g',
      {
        class: `node ${node.status === 'unchanged' ? 'unchanged' : ''} ${state.selected === node.id ? 'sel' : ''} ${viewLogic.matches(node, state.filt) ? 'match' : ''} ${risk ? `risk-${risk}` : ''}`,
        'data-id': node.id
      },
      nodeLayer
    )
    svgElement('rect', { x: rect.x, y: rect.y, width: rect.w, height: rect.h, rx: 5, class: 'n-rect' }, group)
    svgElement(
      'rect',
      { x: rect.x, y: rect.y, width: 5, height: rect.h, rx: 2, fill: `var(--${viewLogic.STATUS_VAR[node.status]})` },
      group
    )
    if (node.order) svgElement('text', { x: rect.x + 12, y: rect.y + 15, class: 'n-num' }, group).textContent = `#${node.order}`
    svgElement('text', { x: rect.x + (node.order ? 40 : 12), y: rect.y + 15, class: 'n-label' }, group).textContent = viewLogic.truncate(
      viewLogic.baseName(node.path),
      node.order ? 36 : 40
    )
    const dir = node.path.split('/').slice(0, -1).join('/')
    // room for the change-kind pills on the right of the second line
    const pillIds = node.tagsEff
      ? ['api', 'logic', 'deps', 'config', 'comments', 'formatting', 'generated', 'rename', 'tests'].filter((tagId) =>
          tagView.tagSet(node.tagsEff).has(tagId)
        )
      : []
    const pillW =
      pillIds.slice(0, 3).reduce((width, tagId) => width + tagView.TAG_LABEL[tagId].length * 5.6 + 11, 0) +
      (pillIds.length > 3 ? 14 : 0) +
      (state.counts.get(node.id) ? 34 : 0)
    const subMax = Math.max(12, Math.floor((rect.w - 24 - pillW) / 5.4))
    svgElement('text', { x: rect.x + 12, y: rect.y + 28, class: 'n-sub' }, group).textContent =
      node.status === 'renamed'
        ? viewLogic.truncate(`from ${node.oldPath}`, subMax)
        : viewLogic.truncate(
            node.status === 'unchanged' && node.names?.length ? 'uses: ' + node.names.join(', ') : '…' + dir.slice(-(subMax - 1)),
            subMax
          )
    const commentCounts = state.counts.get(node.id)
    svgElement('title', {}, group).textContent =
      `${node.path}\n${node.status}${node.status !== 'unchanged' ? ` · +${node.add} −${node.del}` : ''}${node.test ? ' · test' : ''}\nproject: ${node.project}${commentCounts ? `\nthreads: ${commentCounts.open} open, ${commentCounts.resolved} resolved` : ''}${fileRisk ? `\n\n${fileRisk.risk.toUpperCase()} risk:\n${(fileRisk.findings ?? []).map((/** @type {any} */ part) => `• ${part.title}: ${part.risk}`).join('\n')}` : ''}`
    if (risk) {
      const badgeWidth = risk === 'high' ? 38 : 34
      const badge = svgElement('g', { class: `risk-badge risk-${risk}` }, group)
      svgElement('rect', { x: rect.x + rect.w - badgeWidth - 4, y: rect.y - 8, width: badgeWidth, height: 14, rx: 7 }, badge)
      svgElement('text', { x: rect.x + rect.w - 4 - badgeWidth / 2, y: rect.y + 2.5, 'text-anchor': 'middle' }, badge).textContent =
        risk === 'high' ? 'HIGH' : 'MED'
    }
    // change kinds: small chips on the second line, right-aligned
    let right = rect.x + rect.w - 8
    if (node.tagsEff) {
      const ids = ['api', 'logic', 'deps', 'config', 'comments', 'formatting', 'generated', 'rename', 'tests'].filter((tagId) =>
        tagView.tagSet(node.tagsEff).has(tagId)
      )
      const shown = ids.slice(0, 3)
      if (ids.length > 3) {
        const more = svgElement('text', { x: right, y: rect.y + 28, 'text-anchor': 'end', class: 'n-sub' }, group)
        more.textContent = `+${ids.length - 3}`
        right -= 14
      }
      for (const id of shown.reverse()) {
        const label = tagView.TAG_LABEL[id]
        const width = label.length * 5.6 + 8
        const pill = svgElement('g', { class: `tpill t-${id}` }, group)
        svgElement('rect', { x: right - width, y: rect.y + 20, width: width, height: 11, rx: 5.5 }, pill)
        svgElement('text', { x: right - width / 2, y: rect.y + 28.5, 'text-anchor': 'middle' }, pill).textContent = label
        right -= width + 3
      }
      if (ids.length)
        svgElement('title', {}, group).textContent += `\nchange kinds: ${ids.map((tagId) => tagView.TAG_NAME[tagId]).join(', ')}`
    }
    if (commentCounts) {
      const text = svgElement('text', { x: right, y: rect.y + 28, 'text-anchor': 'end', class: 'n-cm' }, group)
      if (commentCounts.open) svgElement('tspan', { class: 'cm-open' }, text).textContent = `💬${commentCounts.open}`
      if (commentCounts.open && commentCounts.resolved) text.appendChild(document.createTextNode(' '))
      if (commentCounts.resolved) svgElement('tspan', { class: 'cm-res' }, text).textContent = `✓${commentCounts.resolved}`
    }
    if (node.status !== 'unchanged') {
      const arrow = svgElement('text', { x: rect.x + rect.w - 8, y: rect.y + 15, 'text-anchor': 'end' }, group)
      svgElement('tspan', { class: 'n-add' }, arrow).textContent = `+${node.add}`
      arrow.appendChild(document.createTextNode(' '))
      svgElement('tspan', { class: 'n-del' }, arrow).textContent = `−${node.del}`
      const barWidth = Math.max(2, (70 * Math.log1p(node.add + node.del)) / Math.log1p(maxLines))
      const addW = barWidth * (node.add / Math.max(1, node.add + node.del))
      svgElement(
        'rect',
        { x: rect.x + rect.w - 8 - barWidth, y: rect.y + viewLogic.LAYOUT.NODE_H - 5, width: addW, height: 3, fill: 'var(--add)' },
        group
      )
      svgElement(
        'rect',
        {
          x: rect.x + rect.w - 8 - barWidth + addW,
          y: rect.y + viewLogic.LAYOUT.NODE_H - 5,
          width: barWidth - addW,
          height: 3,
          fill: 'var(--del)'
        },
        group
      )
    }
    if (state.filt.showSyms) {
      viewLogic.changedSymbols(node).forEach((/** @type {any} */ symbol, /** @type {number} */ i) => {
        const symbolY = rect.y + viewLogic.LAYOUT.NODE_H + i * viewLogic.LAYOUT.SYM_H
        const symbolGroup = svgElement('g', { class: 'sym' }, group)
        svgElement(
          'rect',
          {
            x: rect.x + 10,
            y: symbolY,
            width: rect.w - 18,
            height: viewLogic.LAYOUT.SYM_H - 2,
            rx: 3,
            class: `bg-${symbol.status}`,
            stroke: 'transparent'
          },
          symbolGroup
        )
        const text = svgElement('text', { x: rect.x + 14, y: symbolY + 11 }, symbolGroup)
        const changedMembers = (symbol.members || []).filter((/** @type {any} */ member) => member.status !== 'unchanged').length
        svgElement(
          'tspan',
          {
            class: `st-${symbol.status}`,
            'font-weight': 600,
            fill: `var(--${viewLogic.STATUS_VAR[symbol.status === 'removed' ? 'deleted' : symbol.status] ?? 'chg'})`
          },
          text
        ).textContent = viewLogic.STATUS_SIGN[symbol.status] ?? ''
        text.appendChild(document.createTextNode(' '))
        svgElement('tspan', { fill: 'var(--muted)' }, text).textContent = symbol.kind
        text.appendChild(document.createTextNode(` ${viewLogic.truncate(symbol.name, Math.max(8, 40 - symbol.kind.length))}`))
        if (symbol.meta?.movedTo || symbol.meta?.movedFrom) svgElement('tspan', { fill: 'var(--ren)' }, text).textContent = ' (moved)'
        if (changedMembers && symbol.status === 'changed')
          svgElement('tspan', { fill: 'var(--muted)' }, text).textContent = ` (${changedMembers} member${changedMembers > 1 ? 's' : ''})`
        svgElement('title', {}, symbolGroup).textContent = `${symbol.status} ${symbol.kind} ${symbol.name}`
        symbolGroup.addEventListener('click', (event) => {
          event.stopPropagation()
          if (!moved) {
            select(node.id)
            openSymbol(node.id, symbol.name)
          }
        })
      })
    }
    group.addEventListener('click', (event) => {
      event.stopPropagation()
      if (moved) return
      select(node.id)
      openFile(node.id)
    })
    group.addEventListener('mouseenter', () => hover(node.id))
    group.addEventListener('mouseleave', () => hover(null))
  }
  state.edges = viewLogic.edgePaths(model, state.layout, state.filt)
  state.edges.forEach((edge, edgeIndex) => {
    const pathElement = svgElement(
      'path',
      {
        d: edge.d,
        class: `edge ${edge.kind} ${edge.faded ? 'faded' : ''}`,
        'marker-end': 'url(#arr)',
        'data-ends': edge.ends.join(' '),
        'data-k': edgeIndex
      },
      edgeLayer
    )
    svgElement('title', {}, pathElement).textContent = edge.title
  })
  applyFocus()
}

// ---------- sticky selection: the selected node (or a hovered one) with its edges and neighbours ----------
/** Highlights the hovered node, else the selected one; everything else is dimmed. */
function applyFocus() {
  if (!state.layout) return
  const focus = reviewView.focusSet(state.layout, state.edges, state.hover ?? state.selected)
  svg.classList.toggle('focusing', !!focus.active)
  nodeLayer.querySelectorAll('g.node').forEach((group) => {
    const id = /** @type {string} */ (/** @type {HTMLElement} */ (/** @type {unknown} */ (group)).dataset.id)
    group.classList.toggle('focus', focus.nodes.has(id))
    group.classList.toggle('sel', id === state.selected)
  })
  edgeLayer.querySelectorAll('path').forEach((pathElement) => {
    const hit = focus.edgeIdx.has(Number(/** @type {HTMLElement} */ (/** @type {unknown} */ (pathElement)).dataset.k))
    pathElement.classList.toggle('hi', hit)
    pathElement.setAttribute('marker-end', hit ? 'url(#arrHi)' : 'url(#arr)')
  })
  let boxIndex = 0
  for (const box of state.layout.boxes) {
    const group = boxLayer.children[boxIndex++]
    if (group) group.classList.toggle('focus-box', focus.boxes.has(box.id))
  }
  renderSelNote()
}
function hover(/** @type {string|null} */ id) {
  state.hover = id
  applyFocus()
}
/** @param {Parameters<typeof reviewView.nextSelection>[1]} event */
function selectionEvent(event) {
  const next = reviewView.nextSelection(state.selected, event)
  if (next === state.selected) return
  state.selected = next
  applyFocus()
  renderLists()
  markListSelection(true)
}
const select = (/** @type {string} */ id) => selectionEvent({ type: 'node', id })
function renderSelNote() {
  const node = state.selected ? state.m?.byId.get(state.selected) : null
  const shown = state.detail?.fileId
  getElement('#pSel').innerHTML = node
    ? `Selected in the map: <b>${viewLogic.escapeHtml(viewLogic.baseName(node.path))}</b>${state.detail?.sym && shown === node.id ? ` · symbol <code>${viewLogic.escapeHtml(state.detail.sym)}</code>` : ''}${shown && shown !== node.id ? ' <span class="hint">(this drawer shows another file)</span>' : ''}${!state.layout?.pos.has(node.id) ? ' <span class="hint">(inside a collapsed group, which is highlighted)</span>' : ''}`
    : shown
      ? '<span class="hint">Nothing selected in the map (click a node to select it).</span>'
      : ''
}
getElement('#legend').innerHTML = viewLogic.legendHtml()

// ---------- zoom / pan ----------
/** The map's transform: scale and translation (px). */
const mapView = { zoom: 1, panX: 20, panY: 50 }

let moved = false
const apply = () => viewportGroup.setAttribute('transform', `translate(${mapView.panX},${mapView.panY}) scale(${mapView.zoom})`)
const clampZoom = (/** @type {number} */ value) => Math.min(4, Math.max(0.05, value))
function zoomAt(/** @type {number} */ pointX, /** @type {number} */ pointY, /** @type {number} */ factor) {
  const nextZoom = clampZoom(mapView.zoom * factor)
  mapView.panX = pointX - (pointX - mapView.panX) * (nextZoom / mapView.zoom)
  mapView.panY = pointY - (pointY - mapView.panY) * (nextZoom / mapView.zoom)
  mapView.zoom = nextZoom
  apply()
}
svg.addEventListener(
  'wheel',
  (event) => {
    event.preventDefault()
    const rect = svg.getBoundingClientRect()
    zoomAt(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)))
  },
  { passive: false }
)
/** @type {{x:number,y:number,tx:number,ty:number,id:number}|null} */
let drag = null
svg.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  drag = { x: event.clientX, y: event.clientY, tx: mapView.panX, ty: mapView.panY, id: event.pointerId }
  moved = false
})
window.addEventListener('pointermove', (event) => {
  if (!drag || event.pointerId !== drag.id) return
  const dx = event.clientX - drag.x
  const dy = event.clientY - drag.y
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
    mapView.panX = drag.tx + dx
    mapView.panY = drag.ty + dy
    apply()
  }
})
const endDrag = () => {
  drag = null
  svg.classList.remove('dragging')
  setTimeout(() => (moved = false), 0)
}
svg.addEventListener('click', (event) => {
  const target = /** @type {Element} */ (event.target)
  if (target.closest('.node') || target.closest('.g-title') || target.closest('.p-title')) return
  selectionEvent({ type: 'background', moved })
})
window.addEventListener('pointerup', endDrag)
window.addEventListener('pointercancel', endDrag)
const zoomBy = (/** @type {number} */ factor) => {
  const rect = svg.getBoundingClientRect()
  zoomAt(rect.width / 2, rect.height / 2, factor)
}
getElement('#zin').onclick = () => zoomBy(1.25)
getElement('#zout').onclick = () => zoomBy(0.8)
function fit() {
  const bounds = /** @type {SVGGraphicsElement} */ (/** @type {unknown} */ (viewportGroup)).getBBox()
  const rect = svg.getBoundingClientRect()
  if (!bounds.width || !rect.width) return
  const top = 44
  const bottom = getElement('#legend').offsetHeight + 16
  mapView.zoom = clampZoom(Math.min(1.2, Math.min((rect.width - 24) / bounds.width, (rect.height - top - bottom) / bounds.height)))
  mapView.panX = 12 - bounds.x * mapView.zoom + Math.max(0, (rect.width - 24 - bounds.width * mapView.zoom) / 2)
  mapView.panY = top - bounds.y * mapView.zoom
  apply()
}
getElement('#fit').onclick = fit
getElement('#expandAll').onclick = () => {
  state.collapsed.clear()
  render()
}
getElement('#collapseAll').onclick = () => {
  for (const box of state.layout?.boxes ?? []) if (box.kind === 'g') state.collapsed.add(box.id)
  render()
}
function focusNode(/** @type {string} */ id) {
  const node = state.m?.byId.get(id)
  if (node) {
    state.collapsed.delete(`g:${node.category}`)
    state.collapsed.delete(`p:${node.category}:${node.project}`)
    render()
  }
  const rect = state.layout?.pos.get(id)
  if (!rect) return
  const svgRect = svg.getBoundingClientRect()
  const panel = getElement('#panel')
  const panelW = panel.classList.contains('open') && panel.offsetWidth < svgRect.width * 0.9 ? panel.offsetWidth : 0
  mapView.zoom = Math.max(mapView.zoom, 0.8)
  mapView.panX = (svgRect.width - panelW) / 2 - (rect.x + rect.w / 2) * mapView.zoom
  mapView.panY = svgRect.height / 2 - (rect.y + 17) * mapView.zoom
  apply()
}

// ---------- resizable lists and drawer ----------
/** Stored widths (px) per panel: { side?, drawer? }. */
const panelSizes = { widths: /** @type {Record<string, number>} */ ({}) }
const appEl = getElement('#app')
const mainEl = getElement('#main')
const narrow = () => matchMedia('(max-width: 760px)').matches
const totalOf = (/** @type {resize.PanelId} */ id) => (id === 'side' ? appEl.clientWidth : mainEl.clientWidth || appEl.clientWidth)
const widthOf = (/** @type {resize.PanelId} */ id) => resize.effectiveWidth(id, panelSizes.widths[id], totalOf(id))
/** Puts the widths on the page (re-clamped to the current window) and the handles' aria values. */
function applyWidths() {
  const side = widthOf('side')
  appEl.style.setProperty('--side-w', `${side}px`)
  const drawer = resize.effectiveWidth('drawer', panelSizes.widths.drawer, mainEl.clientWidth || appEl.clientWidth - side)
  getElement('#panel').style.setProperty('--panel-w', `${drawer}px`)
  for (const [id, handleSelector, defaultWidth] of /** @type {[resize.PanelId, string, number][]} */ ([
    ['side', '#sideHandle', side],
    ['drawer', '#panelHandle', drawer]
  ])) {
    const lim = resize.limits(id, totalOf(id))
    const handle = getElement(handleSelector)
    handle.setAttribute('aria-valuenow', String(defaultWidth))
    handle.setAttribute('aria-valuemin', String(lim.min))
    handle.setAttribute('aria-valuemax', String(lim.max))
    handle.title = `${id === 'side' ? 'Lists' : 'Diff panel'}: ${defaultWidth}px. Drag, or arrow keys; double-click resets.`
  }
  updateOccupy()
}
/** The toolbar stops where the open drawer starts, so its buttons are never under it. */
function updateOccupy() {
  const open = getElement('#panel').classList.contains('open')
  mainEl.style.setProperty('--drawer-occupy', open && !narrow() ? `${getElement('#panel').offsetWidth}px` : '0px')
}
/** Sets a panel's width (null: back to the default), keeps the map still, stores it. */
function setWidth(/** @type {resize.PanelId} */ id, /** @type {number|null} */ width, save = true) {
  const before = svg.getBoundingClientRect().left
  if (width == null) delete panelSizes.widths[id]
  else panelSizes.widths[id] = resize.clampWidth(id, width, totalOf(id))
  applyWidths()
  const delta = svg.getBoundingClientRect().left - before
  if (delta) {
    mapView.panX = resize.keepView(mapView.panX, delta)
    apply()
  }
  if (save) void storeSet('panelWidths', resize.storeWidth(panelSizes.widths, id, width == null ? null : panelSizes.widths[id]))
}
function wireHandle(/** @type {resize.PanelId} */ id, /** @type {HTMLElement} */ handle) {
  /** @type {{x:number, w:number, pid:number}|null} */
  let dragging = null
  handle.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    if (id === 'drawer' && state.wide) return
    dragging = { x: event.clientX, w: id === 'side' ? widthOf('side') : getElement('#panel').offsetWidth, pid: event.pointerId }
    handle.setPointerCapture(event.pointerId)
    handle.classList.add('dragging')
    document.body.classList.add('resizing')
  })
  handle.addEventListener('pointermove', (event) => {
    if (!dragging || event.pointerId !== dragging.pid) return
    setWidth(id, resize.dragWidth(id, dragging.w, dragging.x, event.clientX, totalOf(id)), false)
  })
  const end = (/** @type {PointerEvent} */ event) => {
    if (!dragging || event.pointerId !== dragging.pid) return
    dragging = null
    handle.classList.remove('dragging')
    document.body.classList.remove('resizing')
    void storeSet('panelWidths', resize.storeWidth(panelSizes.widths, id, panelSizes.widths[id] ?? null))
  }
  handle.addEventListener('pointerup', end)
  handle.addEventListener('pointercancel', end)
  handle.addEventListener('click', (event) => event.stopPropagation())
  handle.addEventListener('dblclick', (event) => {
    event.stopPropagation()
    setWidth(id, null)
  })
  handle.addEventListener('keydown', (event) => {
    const current = id === 'side' ? widthOf('side') : getElement('#panel').offsetWidth
    const next = resize.keyWidth(id, current, event, totalOf(id))
    if (next === null) return
    event.preventDefault()
    event.stopPropagation()
    setWidth(id, next === 'reset' ? null : next)
  })
}
wireHandle('side', getElement('#sideHandle'))
wireHandle('drawer', getElement('#panelHandle'))
window.addEventListener('resize', () => applyWidths())

// ---------- detail drawer ----------
const panel = getElement('#panel')
function closeDetail() {
  panel.classList.remove('open')
  setTimeout(updateOccupy, 0)
  panel.setAttribute('aria-hidden', 'true')
  state.detail = null
}
getElement('#pClose').onclick = () => closeDetail()
document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape') return
  if (!getElement('#modal').hidden) return void getElement('#modalCancel').click()
  const target = /** @type {HTMLElement} */ (event.target)
  if (target?.matches?.('textarea, input')) return // Escape in the comment box keeps the text
  if (panel.classList.contains('open')) closeDetail()
  selectionEvent({ type: 'escape' })
})
function openDrawer() {
  panel.classList.add('open')
  setTimeout(updateOccupy, 0)
  panel.setAttribute('aria-hidden', 'false')
  getElement('#pMsg').textContent = ''
  if (matchMedia('(max-width: 760px)').matches) setSide(false)
}
function setOpenButton(/** @type {any} */ file, /** @type {number|null} */ line) {
  const button = /** @type {HTMLButtonElement} */ (getElement('#pOpen'))
  const can = file.status !== 'deleted'
  button.disabled = !can
  button.title = can
    ? `Open ${file.path}${line ? ` at line ${line}` : ''} in Orca's editor`
    : `The file is deleted in this ${requestWords().short}`
  button.textContent = line ? `Open in editor · L${line}` : 'Open in editor'
  button.onclick = () => void openInEditor(file, line)
}
async function openInEditor(/** @type {any} */ file, /** @type {number|null} */ line) {
  const message = getElement('#pMsg')
  message.classList.remove('err')
  message.textContent = 'Opening…'
  try {
    const answer = await host.orca.plugin.request(
      'mr.openFile',
      {
        workspaceId: state.load?.workspace?.id ?? state.workspaceId,
        path: file.path,
        line: line ?? null,
        head: state.load?.target?.head ?? null
      },
      { timeoutMs: 20000 }
    )
    message.textContent = answer?.opened
      ? (answer.message ?? `Opened ${file.path}.`)
      : `Could not open the file: ${answer?.message ?? 'no answer'}${answer?.code ? ` (${answer.code})` : ''}`
    message.classList.toggle('err', !answer?.opened)
  } catch (error) {
    const err = /** @type {any} */ (error)
    message.textContent = `Could not open the file: ${err?.message ?? error}${err?.code ? ` (${err.code})` : ''}`
    message.classList.add('err')
  }
}
function openFile(/** @type {string} */ id) {
  if (!state.m) return
  const file = state.m.byId.get(id)
  if (!file) return
  if (state.detail?.fileId !== id) state.lineSel = null
  state.detail = { fileId: id }
  drawDetail(true)
  openDrawer()
}
function openSymbol(/** @type {string} */ fileId, /** @type {string} */ name) {
  if (!state.m) return
  const file = state.m.byId.get(fileId)
  const symbol = file?.symbols.find((/** @type {any} */ candidate) => candidate.name === name)
  if (!file || !symbol) return
  if (state.detail?.fileId !== fileId) state.lineSel = null
  state.detail = { fileId: fileId, sym: name }
  drawDetail(true)
  openDrawer()
}

// ---------- the drawer's diff with threads, drafts, risk markers and the comment box ----------
const lineKey = (/** @type {number} */ hunkIndex, /** @type {number} */ i) => `${hunkIndex}:${i}`
/** The keys of the picked line range (same hunk). */
function selKeys(/** @type {string} */ fileId) {
  const sel = state.lineSel
  /** @type {Set<string>} */
  const out = new Set()
  if (!sel || sel.fileId !== fileId) return out
  const low = Math.min(sel.a.i, sel.b.i)
  const high = Math.max(sel.a.i, sel.b.i)
  for (let i = low; i <= high; i++) out.add(lineKey(sel.a.h, i))
  return out
}
function cmHtml(/** @type {string} */ place) {
  const composer = state.cm
  return composer && composer.place === place
    ? reviewView.composerHtml({
        label: composer.label,
        text: composer.text,
        editing: !!composer.draftId,
        reply: composer.kind === 'reply' && !composer.draftId,
        error: composer.error,
        warning: composer.warning,
        busy: composer.busy
      })
    : ''
}
const threadVisible = (/** @type {any} */ thread) => state.showResolved || !thread.resolved || state.cm?.discussionId === thread.id
function threadsHtml(/** @type {any[]} */ list, /** @type {string} */ place) {
  return list
    .filter(threadVisible)
    .map(
      (thread) =>
        reviewView.threadHtml(thread, { drafts: state.review?.drafts ?? [] }) +
        (state.cm?.kind === 'reply' && state.cm.discussionId === thread.id ? cmHtml(place) : '')
    )
    .join('')
}
function diffOptions(/** @type {any} */ file) {
  const head = state.m?.data.refs.head
  const place = state.review
    ? reviewView.placeOnFile(
        file,
        state.review.discussions,
        state.review.drafts.filter((draft) => !draft.replyTo),
        head
      )
    : null
  const fileRisk = state.riskMap.get(file.path)
  // each finding once: its box after the last line of its range, a bar over all its lines
  const placed = /** @type {any[]} */ (reviewView.placeFindings(file, fileRisk))
  /** @type {Map<string, string>} */
  const markCls = new Map()
  for (const placedFinding of [...placed].reverse())
    for (const key of placedFinding.keys) markCls.set(key, `risk-mark risk-${placedFinding.finding.severity}`)
  /** @type {Map<string, any[]>} */
  const boxesAt = new Map()
  for (const placedFinding of placed)
    if (placedFinding.anchor)
      boxesAt.set(lineKey(placedFinding.anchor.h, placedFinding.anchor.i), [
        ...(boxesAt.get(lineKey(placedFinding.anchor.h, placedFinding.anchor.i)) ?? []),
        placedFinding
      ])
  const sel = selKeys(file.id)
  const cmKey =
    state.cm?.kind === 'line' && state.cm.fileId === file.id && state.cm.place === 'drawer' ? lineKey(state.cm.b.h, state.cm.b.i) : null
  const effectiveTags = file.tagsEff ?? tagView.effectiveTags(file, fileRisk)
  const lineTags = tagView.lineTags(effectiveTags)
  const folded = tagView.collapsedHunks(effectiveTags, state.filt.tagHide)
  const resolvedHidden = place
    ? [...place.at.values()].reduce((sum, slot) => sum + slot.threads.filter((thread) => !threadVisible(thread)).length, 0) +
      place.fileThreads.filter((fileThread) => !threadVisible(fileThread)).length
    : 0
  let top = ''
  if (fileRisk) {
    // an overview with links; the full boxes sit on their lines (or here, when not on a line of this diff)
    top += `<div class="risk-box risk-${fileRisk.risk}"><div><span class="risk-pill risk-${fileRisk.risk}">${fileRisk.risk} risk</span> <span class="hint">AI analysis (${viewLogic.escapeHtml(state.risk?.model ?? '')}), may be wrong</span></div>${
      placed.length
        ? `<ul class="fd-index">${placed.map((placed) => `<li><span class="risk-pill risk-${placed.finding.severity}">${placed.finding.severity[0].toUpperCase()}</span> ${placed.anchor ? `<a data-goto-line="${placed.anchor.h}:${placed.anchor.i}">${viewLogic.escapeHtml(placed.finding.title)}</a>` : viewLogic.escapeHtml(placed.finding.title)} <span class="hint">${reviewView.linesLabel(placed.range ?? (placed.finding.runs[0] ? { start: placed.finding.runs[0][0], end: placed.finding.runs[0][1] } : null), placed.side)}${placed.anchor ? '' : placed.finding.runs.length ? ' (not in this diff)' : ''}</span></li>`).join('')}</ul>${placed
            .filter((placed) => !placed.anchor)
            .map((placed) => reviewView.findingHtml(placed))
            .join('')}`
        : '<div class="hint">No findings for this file.</div>'
    }</div>`
  }
  if (place) {
    const fileThreadsHtml = threadsHtml(place.fileThreads, 'drawer')
    const fileDraftsHtml = place.fileDrafts.map(reviewView.draftHtml).join('')
    if (fileThreadsHtml || fileDraftsHtml)
      top += `<div class="file-threads"><div class="hint">On this file (not on a line of this diff)</div>${fileThreadsHtml}${fileDraftsHtml}</div>`
  }
  if (state.cm?.kind === 'file' && state.cm.fileId === file.id) top += cmHtml('drawer')
  if (resolvedHidden)
    top += `<div class="hint">${resolvedHidden} resolved thread${resolvedHidden > 1 ? 's' : ''} hidden · <a data-show-resolved>show</a></div>`
  if (state.reviewError && state.m?.data.mr) top += `<div class="hint">Threads not loaded: ${viewLogic.escapeHtml(state.reviewError)}</div>`
  if (effectiveTags.fileTags.length)
    top += `<div class="file-tags">${tagView.chipsHtml(effectiveTags.fileTags)} <span class="hint">${viewLogic.escapeHtml(tagView.whyText(effectiveTags.fileTags))}</span></div>`
  return {
    view: state.view,
    top,
    chip: (/** @type {number} */ hunkIndex, /** @type {number} */ i) => {
      const lineTag = lineTags.get(lineKey(hunkIndex, i))
      return lineTag?.first
        ? `<span class="tchips" data-why="${viewLogic.escapeHtml(tagView.whyText(lineTag.tags))}">${tagView.chipsHtml(lineTag.tags.filter((tag) => !effectiveTags.fileTags.includes(tag)).length ? lineTag.tags.filter((tag) => !effectiveTags.fileTags.includes(tag)) : lineTag.tags)}</span>`
        : ''
    },
    gut: (/** @type {number} */ hunkIndex, /** @type {number} */ i) => {
      const lineTag = lineTags.get(lineKey(hunkIndex, i))
      return lineTag ? `tg tg-${lineTag.primary}${lineTag.first ? ' tg-first' : ''}` : ''
    },
    collapse: (/** @type {number} */ hunkIndex) => {
      const tags = folded.get(hunkIndex)
      if (!tags || state.showHunks.has(`${file.id}:${hunkIndex}`)) return null
      const changedCount = file.hunks[hunkIndex].lines.filter((/** @type {any[]} */ line) => line[0] === '+' || line[0] === '-').length
      return `${tags.map((tagId) => tagView.chipHtml(tagId, [{ tag: tagId, why: 'hidden by the change-kind filter', source: 'rule' }])).join('')} <span class="hint">${changedCount} changed line${changedCount === 1 ? '' : 's'} hidden (${tags.map((tagId) => tagView.TAG_NAME[tagId]).join(', ')} only)</span> <a data-show-hunk="${hunkIndex}">show anyway</a>`
    },
    cls: (/** @type {number} */ hunkIndex, /** @type {number} */ i) => {
      const key = lineKey(hunkIndex, i)
      return [markCls.get(key) ?? '', sel.has(key) ? 'lsel' : ''].filter(Boolean).join(' ')
    },
    after: (/** @type {number} */ hunkIndex, /** @type {number} */ i) => {
      const key = lineKey(hunkIndex, i)
      let html = ''
      const at = place?.at.get(key)
      if (at)
        html +=
          threadsHtml(at.threads, 'drawer') +
          at.drafts.map((draft) => (state.cm?.draftId === draft.id ? cmHtml('drawer') : reviewView.draftHtml(draft))).join('')
      if (cmKey === key && !state.cm.draftId) html += cmHtml('drawer')
      // findings on the side their lines are on (split view: not across both sides)
      const findingBoxes = boxesAt.get(key) ?? []
      const left = findingBoxes
        .filter((placed) => placed.side === 'old')
        .map(reviewView.findingHtml)
        .join('')
      const right = findingBoxes
        .filter((placed) => placed.side !== 'old')
        .map(reviewView.findingHtml)
        .join('')
      return left || right ? { full: html, left, right } : html
    }
  }
}
/** Re-draws the open file or symbol drawer (after a change in drafts, threads, risk or the view). */
function drawDetail(/** @type {boolean} */ fresh = false) {
  if (!state.m || !state.detail) return
  const file = state.m.byId.get(state.detail.fileId)
  if (!file) return
  const scroll = getElement('#pBody').scrollTop
  const symbol = state.detail.sym ? file.symbols.find((/** @type {any} */ candidate) => candidate.name === state.detail?.sym) : null
  getElement('#pTitle').innerHTML = viewLogic.fileHeadHtml(state.m, file)
  setOpenButton(
    file,
    file.status === 'unchanged'
      ? null
      : symbol
        ? symbol.status === 'removed'
          ? viewLogic.changedLine(file)
          : viewLogic.changedLine(file, symbol)
        : viewLogic.changedLine(file)
  )
  const options = diffOptions(file)
  getElement('#pBody').innerHTML = symbol ? viewLogic.symbolBodyHtml(file, symbol, options) : viewLogic.fileBodyHtml(state.m, file, options)
  getElement('#pBody').scrollTop = fresh ? 0 : scroll
  ;/** @type {HTMLButtonElement} */ (getElement('#pComment')).disabled = !state.m.data.mr || file.status === 'unchanged'
  getElement('#pComment').title = state.m.data.mr
    ? 'Comment on the whole file (a draft until you submit the review)'
    : 'Comments need a merge or pull request (not the branch comparison)'
  renderSelNote()
  wireDetail(file, symbol)
}
function wireDetail(/** @type {any} */ file, /** @type {any} */ symbol) {
  const body = getElement('#pBody')
  body.querySelectorAll('[data-open]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      const id = /** @type {string} */ (/** @type {HTMLElement} */ (link).dataset.open)
      openFile(id)
      focusNode(id)
    }
  })
  body.querySelectorAll('tr[data-sym]').forEach((row) => {
    ;/** @type {HTMLElement} */ (row).onclick = () =>
      openSymbol(file.id, /** @type {string} */ (/** @type {HTMLElement} */ (row).dataset.sym))
  })
  if (symbol) {
    body.querySelectorAll('[data-mh],[data-mb]').forEach((element) => {
      ;/** @type {HTMLElement} */ (element).onclick = () => {
        const parseRange = (/** @type {string|undefined} */ value) => (value ? value.split(',').map(Number) : null)
        const element2 = /** @type {HTMLElement} */ (element)
        getElement('#symDiff').innerHTML =
          `<div class="crumbs"><a id="backSym">← whole symbol</a></div>` +
          viewLogic.diffTable(
            file,
            viewLogic.keepInRanges(parseRange(element2.dataset.mh), parseRange(element2.dataset.mb)),
            diffOptions(file)
          )
        getElement('#backSym').onclick = () => openSymbol(file.id, symbol.name)
        wireLines(file)
      }
    })
  }
  body.querySelectorAll('[data-show-resolved]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      state.showResolved = true
      ;/** @type {HTMLInputElement} */ (getElement('#showResolved')).checked = true
      drawDetail()
      renderReview()
    }
  })
  body.querySelectorAll('[data-risk-comment]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => riskComment(file, Number(/** @type {HTMLElement} */ (button).dataset.riskComment))
  })
  body.querySelectorAll('[data-goto-line]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => {
      const [hunkIndex, i] = String(/** @type {HTMLElement} */ (button).dataset.gotoLine)
        .split(':')
        .map(Number)
      scrollToLine({ h: hunkIndex, i })
    }
  })
  body.querySelectorAll('[data-show-hunk]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      state.showHunks.add(`${file.id}:${/** @type {HTMLElement} */ (link).dataset.showHunk}`)
      drawDetail()
    }
  })
  body.querySelectorAll('.tchips').forEach((chips) => {
    ;/** @type {HTMLElement} */ (chips).onclick = (event) => {
      event.stopPropagation()
      getElement('#pMsg').classList.remove('err')
      getElement('#pMsg').textContent = /** @type {HTMLElement} */ (chips).dataset.why ?? ''
    }
  })
  wireLines(file)
  wireThreads(body, 'drawer', file)
  wireComposer(body)
}
function scrollToLine(/** @type {{h:number,i:number}} */ at) {
  const row = /** @type {HTMLElement|null} */ (
    getElement('#pBody').querySelector(
      `tr[data-h="${at.h}"][data-i="${at.i}"], tr[data-h="${at.h}"][data-l="${at.i}"], tr[data-h="${at.h}"][data-r="${at.i}"]`
    )
  )
  row?.scrollIntoView({ block: 'center' })
  row?.classList.add('flash')
  setTimeout(() => row?.classList.remove('flash'), 1200)
}
/** Line numbers pick lines for a comment; Shift extends within the hunk. */
function wireLines(/** @type {any} */ file) {
  getElement('#pBody')
    .querySelectorAll('table.diff td.ln')
    .forEach((tableCell) => {
      const cell = /** @type {HTMLElement} */ (tableCell)
      const row = /** @type {HTMLElement} */ (cell.parentElement)
      if (!row.dataset.h || cell.classList.contains('fill')) return
      const hunkIndex = Number(row.dataset.h)
      const i = Number(cell.dataset.side === 'l' ? row.dataset.l : cell.dataset.side === 'r' ? row.dataset.r : row.dataset.i)
      if (!Number.isInteger(i)) return
      cell.onclick = (event) => pickLine(file, { h: hunkIndex, i }, event.shiftKey)
    })
}
function pickLine(/** @type {any} */ file, /** @type {{h:number,i:number}} */ at, /** @type {boolean} */ extend) {
  if (!state.m?.data.mr) {
    getElement('#pMsg').textContent = 'Comments need a merge or pull request: this view compares a branch.'
    return
  }
  const line = file.hunks[at.h].lines[at.i]
  if (line[0] === '\\') return
  const previous = state.lineSel
  if (extend && previous && previous.fileId === file.id && previous.a.h === at.h) state.lineSel = { fileId: file.id, a: previous.a, b: at }
  else state.lineSel = { fileId: file.id, a: at, b: at }
  const sel = /** @type {{fileId:string, a:{h:number,i:number}, b:{h:number,i:number}}} */ (state.lineSel)
  const [first, last] = sel.a.i <= sel.b.i ? [sel.a, sel.b] : [sel.b, sel.a]
  const text = state.cm && state.cm.kind === 'line' && state.cm.fileId === file.id ? state.cm.text : (state.cm?.prefill ?? '')
  state.cm = {
    kind: 'line',
    place: 'drawer',
    fileId: file.id,
    a: first,
    b: last,
    label: `Comment on ${lineLabel(file, first, last)}`,
    text
  }
  drawDetail()
  focusComposer()
}
function lineLabel(/** @type {any} */ file, /** @type {{h:number,i:number}} */ first, /** @type {{h:number,i:number}} */ last) {
  const one = (/** @type {{h:number,i:number}} */ at) => {
    const line = file.hunks[at.h].lines[at.i]
    return line[0] === '-' ? `old ${line[1]}` : `${line[2]}`
  }
  return `${viewLogic.baseName(file.path)} line${first.i === last.i ? '' : 's'} ${one(first)}${first.i === last.i ? '' : `–${one(last)}`}`
}
function riskComment(/** @type {any} */ file, /** @type {number} */ findingIndex) {
  const placed = reviewView.placeFindings(file, state.riskMap.get(file.path))[findingIndex]
  if (!placed || !state.m?.data.mr) return
  const finding = placed.finding
  const prefill = [`**${finding.title}**`, finding.risk, finding.check ? `Please check: ${finding.check}` : ''].filter(Boolean).join('\n\n')
  // the whole range (one hunk) as one comment (GitLab line_range, GitHub start_line..line)
  const range = placed.commentRange
  const at = range ? range.b : null
  if (state.detail?.fileId !== file.id) openFile(file.id)
  if (range) {
    state.lineSel = { fileId: file.id, a: range.a, b: range.b }
    state.cm = {
      kind: 'line',
      place: 'drawer',
      fileId: file.id,
      a: range.a,
      b: range.b,
      label: `Comment on ${lineLabel(file, range.a, range.b)} (from the risk analysis)`,
      text: prefill
    }
  } else
    state.cm = {
      kind: 'file',
      place: 'drawer',
      fileId: file.id,
      label: `Comment on ${viewLogic.baseName(file.path)} (whole file, from the risk analysis)`,
      text: prefill
    }
  drawDetail()
  if (at) scrollToLine(at)
  focusComposer()
}
/** "Make comment" on a changed function in the Flow tab: its changed lines in one hunk, as a draft. */
function flowComment(/** @type {string} */ filePath, /** @type {{h:number,a:number,b:number}} */ commentAt, /** @type {string} */ what) {
  const file = state.m?.files.find((/** @type {any} */ candidate) => candidate.path === filePath)
  if (!file || !state.m?.data.mr || !file.hunks?.[commentAt.h]) return
  const first = { h: commentAt.h, i: commentAt.a }
  const last = { h: commentAt.h, i: commentAt.b }
  if (state.detail?.fileId !== file.id) openFile(file.id)
  else openDrawer()
  state.lineSel = { fileId: file.id, a: first, b: last }
  state.cm = {
    kind: 'line',
    place: 'drawer',
    fileId: file.id,
    a: first,
    b: last,
    label: `Comment on ${lineLabel(file, first, last)} (${what}, from Flow)`,
    text: ''
  }
  drawDetail()
  scrollToLine(last)
  focusComposer()
}
function focusComposer() {
  const textarea = /** @type {HTMLTextAreaElement|null} */ (document.querySelector('[data-composer] textarea'))
  if (!textarea) return
  textarea.focus()
  textarea.setSelectionRange(textarea.value.length, textarea.value.length)
  textarea.scrollIntoView({ block: 'nearest' })
}
getElement('#pComment').onclick = () => {
  const file = state.detail ? state.m?.byId.get(state.detail.fileId) : null
  if (!file || !state.m?.data.mr) return
  state.cm = {
    kind: 'file',
    place: 'drawer',
    fileId: file.id,
    label: `Comment on ${viewLogic.baseName(file.path)} (whole file)`,
    text: state.cm?.kind === 'file' && state.cm.fileId === file.id ? state.cm.text : ''
  }
  drawDetail()
  focusComposer()
}

// ---------- diff view: unified / side by side, wide ----------
function applyView() {
  getElement('#vUnified').setAttribute('aria-pressed', String(state.view === 'unified'))
  getElement('#vSplit').setAttribute('aria-pressed', String(state.view === 'split'))
  getElement('#pWide').setAttribute('aria-pressed', String(state.wide))
  getElement('#pWide').title = state.wide ? 'Back to the normal width' : 'Widen the diff panel to the full width'
  panel.classList.toggle('wide', state.wide)
  updateOccupy()
}
function setView(/** @type {'unified'|'split'} */ view) {
  state.view = view
  if (view === 'split' && !state.wide && panel.offsetWidth < 900) state.wide = true // side by side needs the room
  applyView()
  void storeSet('diffView', { view: state.view, wide: state.wide })
  drawDetail()
}
getElement('#vUnified').onclick = () => setView('unified')
getElement('#vSplit').onclick = () => setView('split')
getElement('#pWide').onclick = () => {
  state.wide = !state.wide
  applyView()
  void storeSet('diffView', { view: state.view, wide: state.wide })
}

// ---------- modal confirmation ----------
/** @returns {Promise<boolean>} */
function confirmModal(/** @type {string} */ html, /** @type {string} */ ok, danger = false) {
  return new Promise((resolve) => {
    getElement('#modalBody').innerHTML = html
    const okBtn = /** @type {HTMLButtonElement} */ (getElement('#modalOk'))
    okBtn.textContent = ok
    okBtn.classList.toggle('danger', danger)
    getElement('#modal').hidden = false
    okBtn.focus()
    const done = (/** @type {boolean} */ confirmed) => {
      getElement('#modal').hidden = true
      okBtn.onclick = null
      getElement('#modalCancel').onclick = null
      resolve(confirmed)
    }
    okBtn.onclick = () => done(true)
    getElement('#modalCancel').onclick = () => done(false)
  })
}

// ---------- review: drafts and threads from GitLab or GitHub ----------
const mrRef = () => ({ workspaceId: state.load?.workspace?.id ?? state.workspaceId, mr: state.m?.data.mr?.iid })
async function loadReview() {
  if (!state.m?.data.mr) {
    state.review = null
    state.counts = new Map()
    renderReview()
    return
  }
  const key = state.key
  try {
    const answer = await host.orca.plugin.request('mr.review.state', mrRef(), { timeoutMs: 60000 })
    if (key !== state.key) return
    if (!answer?.ok) throw Object.assign(new Error(answer?.error?.message ?? 'no answer'), { code: answer?.error?.code })
    state.review = {
      drafts: answer.drafts,
      discussions: answer.discussions,
      refs: answer.refs,
      draftsError: answer.draftsError,
      events: answer.events ?? ['COMMENT']
    }
    state.reviewError = null
  } catch (error) {
    if (key !== state.key) return
    state.reviewError = String(/** @type {Error} */ (error).message ?? error)
  }
  state.counts = state.review ? reviewView.threadCounts(state.m.files, state.review.discussions) : new Map()
  renderReview()
  render()
  drawDetail()
}
function reviewMsg(/** @type {string} */ text, /** @type {'ok'|'err'|''} */ kind = '') {
  getElement('#reviewMsg').innerHTML = text
    ? `<div class="note ${kind === 'err' ? 'err-note' : kind === 'ok' ? 'ok-note' : ''}">${viewLogic.escapeHtml(text)}</div>`
    : ''
}
function draftWhere(/** @type {any} */ draft) {
  if (draft.replyTo) return 'Reply to a thread'
  const position = draft.position
  if (!position) return draft.id < 0 && provider() === 'github' ? 'General comment (review summary)' : 'General comment'
  const file = position.new_path ?? position.old_path
  if (position.position_type === 'file') return `${file} (whole file)`
  return `${file}:${position.new_line ?? `${position.old_line} (old)`}`
}
function renderReview() {
  const review = state.review
  const draftCount = review?.drafts.length ?? 0
  const has = !!state.m?.data.mr
  getElement('#draftCount').textContent = !has
    ? 'Comments need a merge or pull request.'
    : state.reviewError
      ? ''
      : `${draftCount} draft${draftCount === 1 ? '' : 's'} pending`
  getElement('#reviewHint').innerHTML =
    provider() === 'github'
      ? 'Comments go into your <b>pending review</b> on GitHub: only you see them until you submit the review (GitHub keeps one pending review per person and PR, also the one you started on github.com). Click a line number in a diff to comment on it (Shift-click: a range).'
      : 'Comments are saved as GitLab <b>draft notes</b>: only you see them until you submit the review. Click a line number in a diff to comment on it (Shift-click: a range).'
  getElement('#submitReview').title = `Publish all your draft comments on ${requestWords().host} (asks first)`
  getElement('#reviewRefresh').title = `Reload drafts and threads from ${requestWords().host}`
  ;/** @type {HTMLButtonElement} */ (getElement('#submitReview')).disabled = !draftCount
  getElement('#submitReview').textContent = draftCount ? `Submit review (${draftCount})` : 'Submit review'
  getElement('#reviewBtn').textContent = draftCount ? `💬 Review (${draftCount})` : '💬 Review'
  getElement('#reviewTab').textContent = draftCount ? `Review (${draftCount})` : 'Review'
  if (!has) {
    getElement('#draftList').innerHTML = ''
    getElement('#threadList').innerHTML = ''
    return
  }
  if (state.reviewError) {
    getElement('#draftList').innerHTML = `<div class="note err-note">${viewLogic.escapeHtml(state.reviewError)}</div>`
    getElement('#threadList').innerHTML = ''
    return
  }
  if (!review) {
    getElement('#draftList').innerHTML = '<p class="hint">Loading…</p>'
    return
  }
  const byPath = new Map((state.m?.files ?? []).map((/** @type {any} */ file) => [file.path, file]))
  getElement('#draftList').innerHTML =
    (review.draftsError ? `<div class="note err-note">${viewLogic.escapeHtml(review.draftsError)}</div>` : '') +
    (draftCount
      ? review.drafts
          .map((draft) => {
            const file = draft.position ? (byPath.get(draft.position.new_path) ?? byPath.get(draft.position.old_path)) : null
            return `<div class="draft-row"><div class="hint">${file ? `<a data-goto-file="${viewLogic.escapeHtml(file.id)}">${viewLogic.escapeHtml(draftWhere(draft))}</a>` : viewLogic.escapeHtml(draftWhere(draft))}</div>${state.cm?.draftId === draft.id && state.cm.place === 'tab' ? cmHtml('tab') : reviewView.draftHtml(draft)}</div>`
          })
          .join('')
      : '<p class="hint">No drafts. Click a line number in a file diff to start one.</p>')
  getElement('#generalBox').innerHTML =
    state.cm?.kind === 'general'
      ? cmHtml('tab')
      : `<button id="generalBtn" ${has ? '' : 'disabled'}>${provider() === 'github' ? 'Write a general comment (review summary)…' : `Write a comment on the ${requestWords().short}…`}</button>`
  const generalButton = document.getElementById('generalBtn')
  if (generalButton)
    generalButton.onclick = () => {
      state.cm = { kind: 'general', place: 'tab', label: `General comment on the ${requestWords().short}`, text: '' }
      renderReview()
      focusComposer()
    }
  const threads = review.discussions.filter(threadVisible)
  const general = threads.filter((thread) => !thread.position)
  const onFiles = threads.filter((thread) => thread.position)
  const resolved = review.discussions.filter((discussion) => discussion.resolved).length
  const open = review.discussions.filter((discussion) => discussion.resolvable && !discussion.resolved).length
  let html = `<div class="hint">${open} open, ${resolved} resolved${!state.showResolved && resolved ? ' (resolved hidden)' : ''}</div>`
  if (general.length) html += `<h3 class="sub">On the ${requestWords().short}</h3>${threadsHtml(general, 'tab')}`
  if (onFiles.length) {
    html += '<h3 class="sub">On files</h3>'
    for (const thread of onFiles) {
      const position = thread.position
      const file = byPath.get(position.new_path) ?? byPath.get(position.old_path)
      html += `<div class="thread-ref">${file ? `<a data-goto-file="${viewLogic.escapeHtml(file.id)}" data-goto-thread="${viewLogic.escapeHtml(thread.id)}">${viewLogic.escapeHtml(position.new_path ?? position.old_path)}:${position.new_line ?? position.old_line ?? ''}</a>` : `<code>${viewLogic.escapeHtml(position.new_path ?? position.old_path)}</code> <span class="hint">(not in this diff)</span>`} ${thread.resolved ? '<span class="badge ok">resolved</span>' : thread.resolvable ? '<span class="badge warn">open</span>' : ''} <span class="hint">${viewLogic.escapeHtml(thread.notes[0].author ?? '')}: ${viewLogic.escapeHtml(viewLogic.truncate(thread.notes[0].body.replace(/\s+/g, ' '), 90))}</span></div>`
    }
  }
  if (!threads.length) html += '<p class="hint">No threads.</p>'
  getElement('#threadList').innerHTML = html
  markListSelection(false)
  const page = /** @type {HTMLElement} */ (getElement('[data-page="review"]'))
  page.querySelectorAll('[data-goto-file]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      const id = /** @type {string} */ (/** @type {HTMLElement} */ (link).dataset.gotoFile)
      select(id)
      openFile(id)
      focusNode(id)
      const tid = /** @type {HTMLElement} */ (link).dataset.gotoThread
      if (tid)
        requestAnimationFrame(() =>
          getElement('#pBody')
            .querySelector(`[data-thread="${CSS.escape(tid)}"]`)
            ?.scrollIntoView({ block: 'center' })
        )
    }
  })
  wireThreads(page, 'tab', null)
  wireComposer(page)
}
/** Reply / resolve on threads and edit / delete on drafts, in the drawer or the Review tab. */
function wireThreads(/** @type {Element} */ root, /** @type {string} */ place, /** @type {any} */ file) {
  root.querySelectorAll('[data-reply]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => {
      state.cm = { kind: 'reply', place, discussionId: /** @type {HTMLElement} */ (button).dataset.reply, label: 'Reply (draft)', text: '' }
      redrawComments()
      focusComposer()
    }
  })
  root.querySelectorAll('[data-resolve]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () =>
      void resolveThread(
        /** @type {string} */ (/** @type {HTMLElement} */ (button).dataset.resolve),
        /** @type {HTMLElement} */ (button).dataset.to === '1'
      )
  })
  root.querySelectorAll('[data-edit-draft]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => {
      const id = Number(/** @type {HTMLElement} */ (button).dataset.editDraft)
      const draft = state.review?.drafts.find((candidate) => candidate.id === id)
      if (!draft) return
      state.cm = {
        kind: 'edit',
        place,
        draftId: id,
        discussionId: draft.replyTo ?? undefined,
        fileId: file?.id,
        label: `Edit draft · ${draftWhere(draft)}`,
        text: draft.note
      }
      if (draft.position && place === 'drawer' && file) {
        const at = reviewView.placeOnFile(file, [], [draft], state.m?.data.refs.head ?? '')
        if (!at.at.size) state.cm.place = 'tab' // a file-level draft: edit it in the Review tab
      }
      redrawComments()
      focusComposer()
    }
  })
  root.querySelectorAll('[data-del-draft]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => void deleteDraft(Number(/** @type {HTMLElement} */ (button).dataset.delDraft))
  })
  root.querySelectorAll('.md a[data-href]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      const url = /** @type {HTMLElement} */ (link).dataset.href
      if (url && host.orca?.shell?.openExternal) void host.orca.shell.openExternal(url).catch(() => {})
    }
  })
}
function redrawComments() {
  drawDetail()
  renderReview()
}
function wireComposer(/** @type {Element} */ root) {
  const box = root.querySelector('[data-composer]')
  if (!box || !state.cm) return
  const textarea = /** @type {HTMLTextAreaElement} */ (box.querySelector('[data-cm-text]'))
  const preview = /** @type {HTMLElement} */ (box.querySelector('[data-cm-preview]'))
  textarea.oninput = () => {
    if (state.cm) state.cm.text = textarea.value
  }
  textarea.onkeydown = (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') /** @type {HTMLElement} */ (box.querySelector('[data-cm-save]')).click()
  }
  box.querySelectorAll('[data-cm-tab]').forEach((tab) => {
    ;/** @type {HTMLElement} */ (tab).onclick = () => {
      const showPreview = /** @type {HTMLElement} */ (tab).dataset.cmTab === 'preview'
      box.querySelectorAll('[data-cm-tab]').forEach((other) => other.classList.toggle('sel', other === tab))
      preview.innerHTML = showPreview ? reviewView.markdownHtml(textarea.value) || '<p class="hint">Nothing to preview.</p>' : ''
      preview.hidden = !showPreview
      textarea.hidden = showPreview
    }
  })
  ;/** @type {HTMLElement} */ (box.querySelector('[data-cm-cancel]')).onclick = () => {
    state.cm = null
    state.lineSel = null
    redrawComments()
  }
  ;/** @type {HTMLElement} */ (box.querySelector('[data-cm-save]')).onclick = () =>
    void saveComment(/** @type {HTMLInputElement|null} */ (box.querySelector('[data-cm-resolve]'))?.checked ?? false)
}
async function saveComment(/** @type {boolean} */ resolve) {
  const composer = state.cm
  if (!composer || composer.busy) return
  if (!composer.text?.trim()) {
    composer.error = 'Write a comment first.'
    redrawComments()
    return
  }
  composer.busy = true
  composer.error = ''
  redrawComments()
  /** @type {any} */
  const input = { ...mrRef(), key: state.key, note: composer.text, kind: composer.kind === 'edit' ? 'general' : composer.kind }
  if (composer.draftId) input.draftId = composer.draftId
  if (composer.kind === 'line') Object.assign(input, { fileId: composer.fileId, start: composer.a, end: composer.b })
  if (composer.kind === 'file') input.fileId = composer.fileId
  if (composer.kind === 'reply') Object.assign(input, { discussionId: composer.discussionId, resolve })
  try {
    const answer = await host.orca.plugin.request('mr.draft.save', input, { timeoutMs: 60000 })
    if (!answer?.ok) {
      composer.busy = false
      composer.error = `${answer?.error?.message ?? 'Not saved.'}${answer?.error?.hint ? ` ${answer.error.hint}` : ''}`
      redrawComments()
      return
    }
    state.cm = null
    state.lineSel = null
    reviewMsg(
      answer.warning ? `Draft saved. ${answer.warning}` : 'Draft saved (only you see it until you submit the review).',
      answer.warning ? '' : 'ok'
    )
    if (answer.warning) getElement('#pMsg').textContent = answer.warning
    await loadReview()
  } catch (error) {
    composer.busy = false
    composer.error = String(/** @type {Error} */ (error).message ?? error)
    redrawComments()
  }
}
async function deleteDraft(/** @type {number} */ id) {
  const draft = state.review?.drafts.find((candidate) => candidate.id === id)
  if (!draft) return
  if (
    !(await confirmModal(
      `<b>Delete this draft?</b><div class="md quote">${reviewView.markdownHtml(draft.note)}</div>`,
      'Delete draft',
      true
    ))
  )
    return
  const answer = await host.orca.plugin
    .request('mr.draft.delete', { ...mrRef(), id }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  reviewMsg(answer?.ok ? 'Draft deleted.' : `Could not delete: ${answer?.error?.message}`, answer?.ok ? 'ok' : 'err')
  await loadReview()
}
async function resolveThread(/** @type {string} */ id, /** @type {boolean} */ resolved) {
  const thread = state.review?.discussions.find((candidate) => candidate.id === id)
  const first = thread?.notes[0]
  const ok = await confirmModal(
    `<b>${resolved ? 'Resolve' : 'Reopen'} this thread on ${requestWords().host} now?</b><p>This is not part of your draft review: it changes the thread for everyone at once.</p>${first ? `<div class="quote"><b>${viewLogic.escapeHtml(first.authorName ?? first.author ?? '')}</b>: ${viewLogic.escapeHtml(viewLogic.truncate(first.body, 300))}</div>` : ''}`,
    resolved ? 'Resolve thread' : 'Reopen thread'
  )
  if (!ok) return
  const answer = await host.orca.plugin
    .request('mr.discussion.resolve', { ...mrRef(), discussionId: id, resolved }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  const message = answer?.ok ? `Thread ${resolved ? 'resolved' : 'reopened'}.` : `Could not change the thread: ${answer?.error?.message}`
  reviewMsg(message, answer?.ok ? 'ok' : 'err')
  getElement('#pMsg').textContent = message
  await loadReview()
}
async function submitReview() {
  if (!state.m?.data.mr) return
  const pre = await host.orca.plugin
    .request('mr.review.preview', { ...mrRef(), key: state.key }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  if (!pre?.ok) return reviewMsg(`Could not read your drafts: ${pre?.error?.message}`, 'err')
  if (!pre.items.length) return reviewMsg('No drafts to publish.')
  const words = requestWords()
  const html = `<b>Publish ${pre.items.length} comment${pre.items.length > 1 ? 's' : ''} on ${words.short} ${viewLogic.requestRef(provider(), state.m.data.mr.iid)}?</b><p class="hint">Everyone on the ${words.short} will see ${pre.items.length > 1 ? 'them' : 'it'} and get notified. This is exactly what will be posted:</p>${pre.warnings.map((/** @type {string} */ warning) => `<div class="note">${viewLogic.escapeHtml(warning)}</div>`).join('')}<ol class="publish-list">${pre.items
    .map(
      (/** @type {any} */ i) =>
        `<li><div class="hint">${viewLogic.escapeHtml(i.where)}${i.outdated ? ' · <b>outdated position</b>' : ''}${i.resolve ? ' · resolves the thread' : ''}</div><div class="md quote">${reviewView.markdownHtml(i.note)}</div></li>`
    )
    .join('')}</ol>${reviewView.submitEventHtml(pre.events ?? ['COMMENT'])}`
  if (!(await confirmModal(html, `Publish ${pre.items.length} comment${pre.items.length > 1 ? 's' : ''}`))) return
  const event =
    /** @type {HTMLInputElement|null} */ (getElement('#modalBody').querySelector('[name="reviewEvent"]:checked'))?.value ?? 'COMMENT'
  getElement('#submitReview').setAttribute('disabled', '')
  const answer = await host.orca.plugin
    .request(
      'mr.review.publish',
      { ...mrRef(), key: state.key, ids: pre.items.map((/** @type {any} */ i) => i.id), event },
      { timeoutMs: 120000 }
    )
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  const outcome = event === 'APPROVE' ? ' and approved' : event === 'REQUEST_CHANGES' ? ', requesting changes' : ''
  reviewMsg(
    answer?.ok
      ? `Published ${answer.published} comment${answer.published > 1 ? 's' : ''} on ${words.host}${outcome}.${(answer.warnings ?? []).length ? ` ${answer.warnings.join(' ')}` : ''}`
      : `Not published: ${answer?.error?.message}`,
    answer?.ok ? ((answer.warnings ?? []).length ? 'err' : 'ok') : 'err'
  )
  await loadReview()
}
getElement('#submitReview').onclick = () => void submitReview()
getElement('#reviewRefresh').onclick = () => void loadReview()
getElement('#showResolved').onchange = (event) => {
  state.showResolved = /** @type {HTMLInputElement} */ (event.target).checked
  redrawComments()
}
function showTab(/** @type {string} */ tab) {
  setSide(true)
  document
    .querySelectorAll('.tab')
    .forEach((tabButton) => tabButton.classList.toggle('sel', /** @type {HTMLElement} */ (tabButton).dataset.tab === tab))
  document.querySelectorAll('.tabpage').forEach((page) => {
    const element = /** @type {HTMLElement} */ (page)
    element.hidden = element.dataset.page !== tab
  })
}
getElement('#reviewBtn').onclick = () => showTab('review')
getElement('#riskBtn').onclick = () => showTab('risks')

// ---------- AI risk analysis (only on request) ----------
function applyRisk(/** @type {any} */ result) {
  state.risk = result
  state.riskMap = reviewView.riskByPath(result)
  refreshTags()
  updateRiskFilter()
  getElement('#legend').innerHTML = viewLogic.legendHtml(!!result)
}
function updateRiskFilter() {
  state.filt.riskOnly =
    state.onlyRisk && state.risk
      ? new Set([...state.riskMap.values()].filter((fileRisk) => fileRisk.risk !== 'low').map((fileRisk) => fileRisk.path))
      : null
}
async function loadRisk() {
  if (!state.key) return
  const key = state.key
  const answer = await host.orca.plugin
    .request('mr.risk.get', { key, workspaceId: state.load?.workspace?.id }, { timeoutMs: 30000 })
    .catch(() => null)
  if (key !== state.key || !answer?.ok) return
  state.riskPlan = answer.plan
  state.riskRunning = answer.running
  state.riskError = answer.error
  applyRisk(answer.result)
  renderRisk(answer)
  render()
  drawDetail()
}
function renderRisk(/** @type {any} */ info) {
  const result = state.risk
  const run = state.riskRunning
  ;/** @type {HTMLButtonElement} */ (getElement('#riskRun')).disabled = !state.m || !!run
  getElement('#riskRun').textContent = result ? 'Re-run' : 'Analyse risks'
  getElement('#riskCancel').hidden = !run
  const model = info?.model ?? result?.model ?? ''
  let statusHtml = ''
  if (run)
    statusHtml = `<div class="note"><span class="spinner"></span>${viewLogic.escapeHtml(run.stage)}${run.total ? ` (${run.done}/${run.total})` : ''}</div>`
  else if (state.riskError && state.riskError.code !== 'cancelled')
    statusHtml = `<div class="note err-note">${viewLogic.escapeHtml(state.riskError.message)}${state.riskError.hint ? `<div>${viewLogic.escapeHtml(state.riskError.hint)}</div>` : ''}</div>`
  else if (state.riskError?.code === 'cancelled') statusHtml = '<div class="note">Cancelled.</div>'
  if (result)
    statusHtml += `<div class="hint">Ran ${viewLogic.escapeHtml(new Date(result.ranAt).toLocaleString())} · ${viewLogic.escapeHtml(result.model)}${result.effort ? ` · effort ${viewLogic.escapeHtml(result.effort)}` : ''} · ${(result.ms / 1000).toFixed(0)} s · ${result.chunks} part${result.chunks > 1 ? 's' : ''}${result.costUsd != null ? ` · ~$${result.costUsd.toFixed(2)}` : ''} · head <code>${viewLogic.shortSha(result.head)}</code></div>`
  else if (!run)
    statusHtml += `<div class="hint">Not run for this head. Would send ${info?.plan ? `${info.plan.files} files (${Math.round(info.plan.chars / 1000)}k characters, ${info.plan.chunks} part${info.plan.chunks > 1 ? 's' : ''})` : 'the diff'} to ${viewLogic.escapeHtml(model)}.</div>`
  if (result && (result.version ?? 1) < 3)
    statusHtml +=
      '<div class="note">This analysis is in the older format (one text per reason). Re-run for findings with Risk / Why / Check and line ranges.</div>'
  getElement('#riskStatus').innerHTML = statusHtml
  getElement('#riskSummary').innerHTML = result?.summary ? `<div class="risk-summary">${reviewView.markdownHtml(result.summary)}</div>` : ''
  getElement('#riskList').innerHTML = state.m && result ? reviewView.riskListHtml(state.m, result) : ''
  markListSelection(false)
  getElement('#risksTab').textContent = result
    ? `Risks (${result.files.filter((/** @type {any} */ file) => file.risk === 'high').length}▲)`
    : 'Risks'
  getElement('#riskList')
    .querySelectorAll('li[data-id]')
    .forEach((item) => {
      const id = /** @type {HTMLElement} */ (item).dataset.id
      if (!id) return
      ;/** @type {HTMLElement} */ (item).onclick = (event) => {
        event.stopPropagation()
        select(id)
        openFile(id)
        focusNode(id)
      }
    })
}
async function runRisk() {
  if (!state.key || !state.m) return
  const info = await host.orca.plugin
    .request('mr.risk.get', { key: state.key, workspaceId: state.load?.workspace?.id }, { timeoutMs: 30000 })
    .catch(() => null)
  const plan = info?.plan
  const html = `<b>Send this ${requestWords().short} to Claude for a risk analysis?</b><p>The ${requestWords().short} title and description and the diff of <b>${plan?.files ?? '?'} files</b> (${plan ? Math.round(plan.chars / 1000) : '?'}k characters, ${plan?.chunks ?? '?'} call${plan?.chunks > 1 ? 's' : ''}), with their columns, changed symbols and imports, go to <b>Claude (Anthropic)</b>, model <code>${viewLogic.escapeHtml(info?.model ?? '')}</code>, through your local Claude Code login (<code>claude -p</code>, no tools). Nothing is posted to ${requestWords().host}.</p>${
    plan?.skipped?.length
      ? `<details><summary>${plan.skipped.length} file${plan.skipped.length > 1 ? 's' : ''} not sent</summary><ul>${plan.skipped.map((/** @type {any} */ skipped) => `<li><code>${viewLogic.escapeHtml(skipped.path)}</code> <span class="hint">${viewLogic.escapeHtml(skipped.why)}</span></li>`).join('')}</ul></details>`
      : ''
  }`
  if (!(await confirmModal(html, 'Send to Claude'))) return
  state.riskError = null
  state.riskRunning = { stage: 'Starting', done: 0, total: plan?.chunks ?? 0 }
  renderRisk(info)
  const answer = await host.orca.plugin
    .request('mr.risk.run', { key: state.key, workspaceId: state.load?.workspace?.id, force: true }, { timeoutMs: 30000 })
    .catch((/** @type {any} */ error) => ({ ok: false, error: { code: error.code ?? 'failed', message: error.message } }))
  if (!answer?.ok) {
    state.riskRunning = null
    state.riskError = answer?.error
    renderRisk(info)
  }
}
getElement('#riskRun').onclick = () => void runRisk()
getElement('#riskCancel').onclick = () => {
  if (!state.key) return
  getElement('#riskCancel').setAttribute('disabled', '')
  void host.orca.plugin
    .request('mr.risk.cancel', { key: state.key }, { timeoutMs: 30000 })
    .finally(() => getElement('#riskCancel').removeAttribute('disabled'))
}
getElement('#onlyRisk').onchange = (event) => {
  state.onlyRisk = /** @type {HTMLInputElement} */ (event.target).checked
  updateRiskFilter()
  renderLists()
  render()
}
function onRiskProgress(/** @type {any} */ progress) {
  if (progress?.key !== state.key) return
  if (progress.state === 'running') {
    state.riskRunning = { stage: progress.stage, done: progress.done, total: progress.total }
    renderRisk(null)
  } else {
    state.riskRunning = null
    if (progress.error) state.riskError = progress.error
    void loadRisk()
  }
}

// ---------- source controls ----------
getElement('#mode').onchange = (event) => {
  state.mode = /** @type {HTMLSelectElement} */ (event.target).value
  syncSourceControls()
  headerHeight()
  if (state.mode === 'mr') {
    ;/** @type {HTMLInputElement} */ (getElement('#mrNum')).focus()
    if (!state.mr) return
  }
  void rememberSource()
  void load()
}
function submitMr() {
  const raw = /** @type {HTMLInputElement} */ (getElement('#mrNum')).value.trim().replace(/^[!#]/, '')
  if (state.mode !== 'mr') {
    void load()
    return
  }
  const requestNumber = Number(raw)
  if (!Number.isInteger(requestNumber) || requestNumber <= 0) {
    showError({ code: 'bad_mr', message: `Type a${provider() === 'github' ? ' PR' : 'n MR'} number, such as 42.` })
    return
  }
  state.mr = requestNumber
  void rememberSource()
  void load()
}
getElement('#loadBtn').onclick = submitMr
getElement('#mrNum').onkeydown = (event) => {
  if (event.key === 'Enter') submitMr()
}
getElement('#refreshBtn').onclick = (event) => {
  void refreshWorkspaces(true, true)
  void load({ force: event.altKey })
}

// ---------- workspace picker ----------
/** Why the workspace list could not be read (not "0 workspaces"). */
const workspaceList = { error: /** @type {{code:string,message:string}|null} */ (null) }
async function refreshWorkspaces(/** @type {boolean} */ withMrs, refresh = false) {
  try {
    const answer = await host.orca.plugin.request('mr.workspaces', { withMrs, refresh }, { timeoutMs: withMrs ? 60000 : 20000 })
    if (!answer || !Array.isArray(answer.workspaces))
      throw Object.assign(new Error('The plugin worker gave no workspace list.'), { code: 'bad_answer' })
    state.workspaces = answer.workspaces
    if (answer.focusedId) state.focusedId = answer.focusedId
    state.mrsKnown = answer.mrsKnown
    state.mrFailed = answer.mrFailed ?? []
    workspaceList.error = null
  } catch (error) {
    const err = /** @type {any} */ (error)
    if (withMrs && state.workspaces.length)
      state.mrFailed = [String(err?.message ?? error)] // the list is there; only the MR lookup failed
    else {
      workspaceList.error = { code: err?.code ?? 'failed', message: `Could not read the workspace list: ${err?.message ?? error}` }
      if (!state.load) showError(workspaceList.error, retryStart)
    }
  }
  renderPicker()
}
/** Retry after a failed start: the workspace list again, then the review. */
async function retryStart() {
  busy('Retrying…')
  await refreshWorkspaces(false, true)
  if (workspaceList.error) return
  await refreshWorkspaces(true, true)
  if (state.workspaceId) void load({})
  else {
    const id = viewLogic.chooseWorkspace(state.workspaces, {
      picked: host.surface === 'panel' ? await storeGet('pickedWorkspace', null) : host.fixed ? { id: host.fixed.workspaceId } : null,
      focusedId: state.focusedId
    })
    if (id) void selectWorkspace(id, false)
    else setState('')
  }
}
function currentWs() {
  return state.workspaces.find((/** @type {any} */ workspace) => workspace.id === state.workspaceId) ?? null
}
function renderPicker() {
  const workspace = currentWs()
  getElement('#wsLabel').textContent = workspace
    ? viewLogic.workspaceLabel(workspace)
    : state.workspaces.length
      ? 'Pick a workspace'
      : workspaceList.error
        ? 'Workspace list unavailable (see the message)'
        : 'Finding workspaces…'
  getElement('#wsBtn').title = workspace ? `${workspace.path}\nClick to pick another workspace` : 'Pick the workspace to review'
  if (!getElement('#wsMenu').hidden) renderMenu()
}
function renderMenu() {
  getElement('#wsList').innerHTML = viewLogic.workspaceMenuHtml(
    state.workspaces,
    /** @type {HTMLInputElement} */ (getElement('#wsQ')).value,
    state.workspaceId,
    state.focusedId
  )
  const count = state.workspaces.length
  getElement('#wsFoot').textContent = workspaceList.error
    ? `${workspaceList.error.message} ${viewLogic.channelHint(workspaceList.error)}`
    : `${count} Git workspace${count === 1 ? '' : 's'}${state.mrsKnown ? '' : ' · looking up MRs and PRs…'}${state.mrFailed.length ? ` · MR / PR lookup failed: ${state.mrFailed.join(', ')}` : ''}`
}
function setMenu(/** @type {boolean} */ open) {
  getElement('#wsMenu').hidden = !open
  getElement('#wsBtn').setAttribute('aria-expanded', String(open))
  if (open) {
    renderMenu()
    const searchInput = /** @type {HTMLInputElement} */ (getElement('#wsQ'))
    searchInput.focus()
    searchInput.select()
  }
}
getElement('#wsBtn').onclick = () => setMenu(getElement('#wsMenu').hidden === true)
getElement('#wsQ').oninput = renderMenu
getElement('#wsQ').onkeydown = (event) => {
  if (event.key === 'Escape') setMenu(false)
  if (event.key === 'Enter') /** @type {HTMLElement|null} */ (getElement('#wsList').querySelector('[data-ws]'))?.click()
}
getElement('#wsList').onclick = (event) => {
  const button = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (event.target).closest('[data-ws]'))
  if (!button?.dataset.ws) return
  setMenu(false)
  void selectWorkspace(button.dataset.ws, true)
}
getElement('#wsRefresh').onclick = () => void refreshWorkspaces(true, true)
document.addEventListener('mousedown', (event) => {
  const target = /** @type {HTMLElement} */ (event.target)
  if (!getElement('#wsMenu').hidden && !target.closest('#wsMenu') && !target.closest('#wsBtn')) setMenu(false)
})
function renderPin() {
  const button = getElement('#pinBtn')
  button.setAttribute('aria-pressed', String(state.pinned))
  button.title = state.pinned
    ? 'Pinned: stays on this workspace. Click to follow the focused Git workspace again.'
    : 'Following the focused workspace (Git workspaces only; bot chats and plain folders are ignored). Click to pin this one.'
}
getElement('#pinBtn').onclick = () => {
  state.pinned = !state.pinned
  renderPin()
  void storeSet('pinned', state.pinned)
  if (!state.pinned && state.focusedId && state.focusedId !== state.workspaceId) void selectWorkspace(state.focusedId, false)
}
/** Shows a workspace; `save` remembers it as the picked one (the default next time). */
async function selectWorkspace(/** @type {string} */ id, /** @type {boolean} */ save) {
  const workspace = state.workspaces.find((/** @type {any} */ candidate) => candidate.id === id)
  if (!workspace) return
  if (save && host.surface === 'panel') void storeSet('pickedWorkspace', { id: workspace.id, path: workspace.path })
  const changed = id !== state.workspaceId
  state.workspaceId = id
  state.workspaceName = workspace.name
  renderPicker()
  if (!changed && state.load) return
  state.load = null
  renderWhere()
  await restoreSource()
  // an editor tab / popped-out window shows the MR it was opened for
  if (host.fixed && host.fixed.workspaceId === id && host.fixed.mode !== 'auto') {
    state.mode = host.fixed.mode
    state.mr = host.fixed.mr
    syncSourceControls()
  }
  await load()
}
/** Focus moved in Orca. Follow it only when unpinned and the new workspace is a Git workspace. */
async function onFocus(/** @type {string|null} */ rawId) {
  if (rawId === state.lastFocusRaw) return // terminals opened or renamed in the same workspace
  const first = state.lastFocusRaw === undefined
  state.lastFocusRaw = rawId
  if (!rawId) return
  const match = (/** @type {any[]} */ list) =>
    list.find((candidate) => candidate.id === rawId || rawId.endsWith(`::${candidate.path}`) || candidate.id.endsWith(`::${rawId}`))
  let workspace = match(state.workspaces)
  if (!workspace && !first && state.workspaces.length) {
    await refreshWorkspaces(state.mrsKnown, true) // maybe a workspace created since the list was read
    workspace = match(state.workspaces)
  }
  if (!workspace) return // a bot chat, a plain folder or another host: never switch to it
  state.focusedId = workspace.id
  renderPicker()
  if (first || state.pinned || workspace.id === state.workspaceId) return // the opening default is chooseWorkspace's
  void selectWorkspace(workspace.id, false)
}

// ---------- checkout behind the request's head; new commits on it ----------
async function doUpdateCheckout() {
  const checkout = state.load?.checkout
  if (!checkout?.canUpdate || !state.m?.data.mr) return
  const ok = await confirmModal(
    `<b>Update your checkout?</b><p>Runs <code>git merge --ff-only</code> on <code>${viewLogic.escapeHtml(state.load.repo.branch)}</code> in ${viewLogic.escapeHtml(state.load.repo.root)}: ${checkout.behind} commit${checkout.behind > 1 ? 's' : ''} to the ${requestWords().short} head <code>${viewLogic.shortSha(state.load.target.head)}</code>. Only a fast-forward: nothing of yours is changed or lost, and it stops if anything is in the way.</p>`,
    'Fast-forward'
  )
  if (!ok) return
  const answer = await host.orca.plugin
    .request(
      'mr.updateCheckout',
      { workspaceId: state.load?.workspace?.id ?? state.workspaceId, mr: state.m.data.mr.iid },
      { timeoutMs: 60000 }
    )
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  const message = answer?.ok ? answer.message : `Not updated: ${answer?.error?.message}`
  getElement('#notes').insertAdjacentHTML(
    'afterbegin',
    `<div class="note ${answer?.ok && answer.updated ? 'ok-note' : 'err-note'}">${viewLogic.escapeHtml(message)}</div>`
  )
  if (answer?.ok && answer.updated) void load()
}
let headTimer = /** @type {any} */ (null)
let lastHeadCheck = 0
async function headCheckMinutes() {
  try {
    const value = await host.orca?.settings?.get('headCheckMinutes')
    return typeof value === 'number' && value >= 0 ? value : 2
  } catch {
    return 2
  }
}
/** Asks GitLab / GitHub for the request's head; a moved head shows a note, the panel never reloads by itself. */
async function checkHead() {
  if (document.visibilityState === 'hidden' || !state.load || state.load.target.mode !== 'mr' || !state.m?.data.mr) return
  lastHeadCheck = Date.now()
  const key = state.key
  const answer = await host.orca.plugin
    .request('mr.headCheck', { workspaceId: state.load.workspace?.id ?? state.workspaceId, mr: state.m.data.mr.iid }, { timeoutMs: 30000 })
    .catch(() => null)
  if (!answer?.ok || key !== state.key) return
  const moved = answer.head !== state.load.target.head ? answer.head : null
  if (moved !== state.newHead) {
    state.newHead = moved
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

async function renderSurfaceButtons() {
  const info = await host.orca.plugin.request('mr.surfaces', null, { timeoutMs: 10000 }).catch(() => null)
  getElement('#popBtn').hidden = host.surface === 'popout' || !info?.popout
  getElement('#tabBtn').hidden = host.surface === 'tab' || !info?.editorTab
  mainViewState.flowInfo = {
    enabled: info?.flow !== false,
    docs: typeof info?.flowDocs === 'string' ? info.flowDocs : null,
    collapseAbove: Number(info?.flowCollapseAbove) || 250
  }
  getElement('#vFlow').hidden = !mainViewState.flowInfo.enabled
  if (!mainViewState.flowInfo.enabled && mainViewState.view === 'flow') setMainView('map', false)
  else if (mainViewState.flowInfo.enabled && mainViewState.view !== (await storeGet('mainView', 'map')))
    setMainView((await storeGet('mainView', 'map')) === 'flow' ? 'flow' : 'map', false)
}

// ---------- the main view: the map, or Flow (alpha) ----------
/** The main view (map or Flow), what this build offers for Flow, and the Flow tab once created. */
const mainViewState = {
  view: 'map',
  /** @type {{enabled: boolean, docs: string|null, collapseAbove: number}} */
  flowInfo: { enabled: true, docs: null, collapseAbove: 250 },
  /** @type {ReturnType<typeof createFlow>|null} */
  flow: null
}

function setMainView(/** @type {string} */ view, save = true) {
  mainViewState.view = view === 'flow' && mainViewState.flowInfo.enabled ? 'flow' : 'map'
  getElement('#vMap').setAttribute('aria-pressed', String(mainViewState.view === 'map'))
  getElement('#vFlow').setAttribute('aria-pressed', String(mainViewState.view === 'flow'))
  getElement('#flow').hidden = mainViewState.view !== 'flow'
  getElement('#main').classList.toggle('flow-on', mainViewState.view === 'flow')
  if (mainViewState.view === 'flow') {
    if (!mainViewState.flow)
      mainViewState.flow = createFlow({
        request: (name, input, options) => host.orca.plugin.request(name, input, options),
        on: (event, listener) => {
          try {
            host.orca.plugin.on(event, listener)
          } catch {
            // no events: the tab asks again when shown
          }
        },
        storeGet,
        storeSet,
        modelKey: () => state.key,
        load: () => state.load,
        canComment: () => !!state.m?.data.mr,
        comment: flowComment,
        openExternal: (url) => {
          if (host.orca?.shell?.openExternal) void host.orca.shell.openExternal(url).catch(() => {})
        },
        docsUrl: () => mainViewState.flowInfo.docs,
        collapseAbove: () => mainViewState.flowInfo.collapseAbove
      })
    mainViewState.flow.show()
  } else mainViewState.flow?.hide()
  if (save) void storeSet('mainView', mainViewState.view)
}
getElement('#vMap').onclick = () => setMainView('map')
getElement('#vFlow').onclick = () => setMainView('flow')
/** The Orca theme as it is now, for the browser window (which has no Orca tokens). */
function captureTheme() {
  const computedStyle = getComputedStyle(document.documentElement)
  /** @type {Record<string, string>} */
  const tokens = {}
  for (const token of viewLogic.ORCA_TOKENS) {
    const value = computedStyle.getPropertyValue(token).trim()
    if (value) tokens[token] = value
  }
  return { mode: document.documentElement.dataset.mode === 'dark' ? 'dark' : 'light', tokens }
}
function popMsg(/** @type {string} */ html) {
  getElement('#popMsg').innerHTML = html
  getElement('#popMsg').hidden = !html
  headerHeight()
}
getElement('#popBtn').onclick = async () => {
  popMsg('<span class="spinner"></span>Opening a browser window…')
  const answer = await host.orca.plugin
    .request(
      'mr.popout.open',
      {
        workspaceId: state.load?.workspace?.id ?? state.workspaceId,
        mode: state.mode,
        mr: state.mode === 'mr' ? state.mr : (state.m?.data.mr?.iid ?? null),
        theme: captureTheme()
      },
      { timeoutMs: 20000 }
    )
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  if (!answer?.ok)
    return popMsg(`Could not pop out: ${viewLogic.escapeHtml(answer?.error?.message ?? 'no answer')} <a id="popClose">close</a>`)
  popMsg(
    `${answer.opened ? 'Opened in your browser.' : 'Open this link in your browser:'} The window is served by the plugin on 127.0.0.1 only, with a one-time token; it stops with the plugin. <input id="popUrl" readonly value="${viewLogic.escapeHtml(answer.url)}" aria-label="Pop-out link" /> <button class="small" id="popCopy">Copy link</button> <a id="popClose">close</a>`
  )
  const input = /** @type {HTMLInputElement} */ (getElement('#popUrl'))
  getElement('#popCopy').onclick = async () => {
    input.select()
    try {
      await navigator.clipboard.writeText(input.value)
      getElement('#popCopy').textContent = 'Copied'
    } catch {
      getElement('#popCopy').textContent = 'Press Cmd+C'
    }
  }
  wirePopClose()
}
function wirePopClose() {
  document.getElementById('popClose')?.addEventListener('click', () => popMsg(''))
}
getElement('#tabBtn').onclick = async () => {
  popMsg('<span class="spinner"></span>Opening an editor tab…')
  const answer = await host.orca.plugin
    .request(
      'mr.openTab',
      {
        workspaceId: state.load?.workspace?.id ?? state.workspaceId,
        mode: state.mode,
        mr: state.mode === 'mr' ? state.mr : (state.m?.data.mr?.iid ?? null),
        baseRef: state.load?.target?.baseRef ?? null
      },
      { timeoutMs: 20000 }
    )
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  popMsg(
    answer?.ok
      ? answer.opened
        ? ''
        : `${viewLogic.escapeHtml(answer.message ?? 'Could not open the tab.')} <a id="popClose">close</a>`
      : `Could not open a tab: ${viewLogic.escapeHtml(answer?.error?.message ?? 'no answer')} <a id="popClose">close</a>`
  )
  wirePopClose()
}

// ---------- start ----------
async function waitForOrca() {
  for (let i = 0; i < 40; i++) {
    const candidate = /** @type {any} */ (globalThis).orca
    if (candidate?.plugin) return candidate
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return null
}
async function start() {
  applyTheme()
  headerHeight()
  window.addEventListener('resize', headerHeight)
  if (matchMedia('(min-width: 761px)').matches) setSide(true)
  host.orca = await waitForOrca()
  if (!host.orca) {
    showError({ code: 'no_host', message: 'This page must run inside Orca as the Spyhop panel.' })
    return
  }
  state.theme = THEMES.includes(await storeGet('theme', 'auto')) ? await storeGet('theme', 'auto') : 'auto'
  applyTheme()
  try {
    host.orca.on('theme', applyTheme)
  } catch {
    // older hosts: the class on <html> still changes
  }
  try {
    host.orca.plugin.on('mr.progress', (/** @type {any} */ progress) => {
      if (getElement('#state').querySelector('.spinner')) busy(progress.stage + '…', progress.detail ?? '')
    })
    host.orca.plugin.on('mr.risk.progress', onRiskProgress)
  } catch {
    // progress is optional
  }
  const statusFilter = await storeGet('statusFilter', null)
  if (Array.isArray(statusFilter)) state.filt.st = new Set(statusFilter.filter((status) => viewLogic.STATUSES.includes(status)))
  const tagFilter = (await storeGet('tagFilter', null)) || {}
  for (const tagId of Array.isArray(tagFilter.only) ? tagFilter.only : []) state.filt.tagOnly.add(tagId)
  for (const tagId of Array.isArray(tagFilter.hide) ? tagFilter.hide : []) state.filt.tagHide.add(tagId)
  panelSizes.widths = (await storeGet('panelWidths', {})) || {}
  applyWidths()
  const diffView = await storeGet('diffView', null)
  if (diffView?.view === 'split' || diffView?.view === 'unified') state.view = diffView.view
  state.wide = diffView?.wide === true
  applyView()
  state.pinned = (await storeGet('pinned', false)) === true
  // where this page runs: the sidebar panel, an editor tab (a .spyhop pointer) or a pop-out window
  // Orca gives every frame of a plugin with a custom editor an `orca.document`, the sidebar panel too
  // (where it never answers), so the editor tab is told apart by its own entry page (src/tab.html).
  const tabPage = document.querySelector('meta[name="spyhop-surface"]')?.getAttribute('content') === 'tab'
  host.surface = host.orca.surface === 'popout' ? 'popout' : tabPage && host.orca.document ? 'tab' : 'panel'
  if (host.surface === 'popout') host.fixed = viewLogic.pointerFrom(/** @type {any} */ (globalThis).__spyhopBoot)
  if (host.surface === 'tab') {
    try {
      const doc = await Promise.race([
        host.orca.document.get(),
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('no document')), 10000))
      ])
      host.fixed = viewLogic.pointerFrom(doc?.content?.kind === 'text' ? doc.content.text : null)
    } catch {
      host.fixed = null
    }
    if (!host.fixed) showError({ code: 'bad_pointer', message: 'This .spyhop file does not say which workspace and MR to show.' })
  }
  if (host.surface !== 'panel') {
    state.pinned = true // stays on its MR; never written back, so the sidebar keeps its own choice
    getElement('#pinBtn').hidden = true
    document.documentElement.dataset.surface = host.surface
  }
  renderPin()
  void renderSurfaceButtons()
  const picked = host.surface === 'panel' ? await storeGet('pickedWorkspace', null) : host.fixed ? { id: host.fixed.workspaceId } : null
  try {
    // Fires once with the current context as we subscribe, then on every focus or terminal change.
    host.orca.on('workspace.changed', (/** @type {any} */ payload) => void onFocus(payload?.context?.workspaceId ?? null))
  } catch {
    // no workspace events: the picker still works
  }
  // Git workspaces first (fast), then their open MRs / PRs (one glab or gh list per project).
  await refreshWorkspaces(false)
  const early = viewLogic.findWorkspace(state.workspaces, picked)
  if (early) void selectWorkspace(early.id, false)
  else if (state.workspaces.length) busy('Looking for workspaces with an open merge or pull request…')
  await refreshWorkspaces(true)
  if (!state.workspaceId) {
    const id = viewLogic.chooseWorkspace(state.workspaces, { picked, focusedId: state.focusedId })
    if (id) void selectWorkspace(id, false)
    else if (workspaceList.error) showError(workspaceList.error, retryStart)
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
  S: state,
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
  state: () => ({ k: mapView.zoom, tx: mapView.panX, ty: mapView.panY }),
  setMainView,
  flow: () => mainViewState.flow?.debug() ?? null
}
