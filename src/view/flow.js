// @ts-check
// Flow tab (alpha): asks the worker for the call graph of the loaded review (built in a worker
// thread, with progress and Cancel), then draws it with flowlogic.js: the diff chain by default,
// the whole scope on request; zoom / pan, selection with callers and callees, isolate, hide and
// transparent with a restore list, collapse, search, and a side panel that opens the editor at the
// line or starts a draft comment on a changed function.
import * as flowLogic from './flowlogic.js'
import { escapeHtml } from './logic.js'

const SVGNS = 'http://www.w3.org/2000/svg'
/** @param {string} tag @param {Record<string, any>} attrs @param {Element} [parent] */
const svgElement = (tag, attrs = {}, parent) => {
  const element = document.createElementNS(SVGNS, tag)
  for (const name in attrs) element.setAttribute(name, String(attrs[name]))
  if (parent) parent.appendChild(element)
  return element
}
const getElement = (/** @type {string} */ selector) => /** @type {HTMLElement} */ (document.querySelector(selector))

/**
 * @param {{
 *   request: (name: string, input: any, opts?: any) => Promise<any>,
 *   on: (event: string, fn: (p: any) => void) => void,
 *   storeGet: (k: string, d: any) => Promise<any>,
 *   storeSet: (k: string, v: any) => Promise<void>,
 *   modelKey: () => string|null,
 *   load: () => any,
 *   canComment: () => boolean,
 *   comment: (path: string, cm: {h:number,a:number,b:number}, label: string) => void,
 *   openExternal: (url: string) => void,
 *   docsUrl: () => string|null,
 *   collapseAbove: () => number
 * }} panel
 */
export function createFlow(panel) {
  const flowState = flowLogic.defaultFlowState()
  /** @type {flowLogic.Flow|null} */ let flow = null
  /** @type {string|null} */ let flowKey = null
  /** @type {string|null} */ let forKey = null
  /** @type {any} */ let layout = null
  let shown = false
  let seq = 0
  let lastMs = 0
  const viewport = { x: 0, y: 0, k: 1 }
  const svg = /** @type {SVGSVGElement} */ (/** @type {unknown} */ (getElement('#flSvg')))
  const viewportGroup = getElement('#flVp')
  const side = getElement('#flSide')
  const menu = getElement('#flMenu')

  // ---------- saved choices ----------
  let restored = false
  async function restore() {
    if (restored) return
    restored = true
    const saved = (await panel.storeGet('flowView', null)) || {}
    if (saved.view === 'all' || saved.view === 'chain') flowState.view = saved.view
    flowState.fade = saved.fade === true
    flowState.tests = saved.tests === true
    flowState.exts = saved.exts !== false
    if (Array.isArray(saved.kindOn) && saved.kindOn.length === flowLogic.KINDS.length)
      flowState.kindOn = saved.kindOn.map((/** @type {any} */ enabled) => enabled !== false)
    if (typeof saved.depth === 'number' && saved.depth >= 1 && saved.depth < 9) flowState.depth = saved.depth
    syncBar()
  }
  const save = () =>
    void panel.storeSet('flowView', {
      view: flowState.view,
      fade: flowState.fade,
      tests: flowState.tests,
      exts: flowState.exts,
      kindOn: flowState.kindOn,
      depth: Number.isFinite(flowState.depth) ? flowState.depth : null
    })

  // ---------- states ----------
  function setState(/** @type {string} */ html) {
    getElement('#flState').innerHTML = html
    getElement('#flState').hidden = !html
  }
  function progressHtml(/** @type {string} */ stage, /** @type {string} */ detail, /** @type {number} */ elapsedMs) {
    return `<div class="box"><span class="spinner"></span>${escapeHtml(stage || 'Building the Flow graph')}…${detail ? `<div class="hint">${escapeHtml(detail)}</div>` : ''}<div class="hint">${Math.round((elapsedMs || 0) / 1000)} s · runs in the background; the map keeps working.</div><div class="retry-row"><button class="small" id="flCancel">Cancel</button></div></div>`
  }
  function showProgress(/** @type {string} */ stage, /** @type {string} */ detail, /** @type {number} */ elapsedMs) {
    setState(progressHtml(stage, detail, elapsedMs))
    const element = document.getElementById('flCancel')
    if (element) element.onclick = () => void cancel()
  }
  function showError(/** @type {any} */ err, /** @type {string} */ action = 'Try again') {
    setState(
      `<div class="box err"><b>${escapeHtml(err?.message ?? 'The Flow graph could not be built.')}</b>${err?.hint ? `<div>${escapeHtml(err.hint)}</div>` : ''}${err?.code ? `<div class="hint">${escapeHtml(err.code)}</div>` : ''}<div class="retry-row"><button class="small primary" id="flRetry">${escapeHtml(action)}</button></div></div>`
    )
    const element = document.getElementById('flRetry')
    if (element) element.onclick = () => void build(true)
  }

  // ---------- getting the graph ----------
  async function refresh() {
    const key = panel.modelKey()
    const requestSeq = ++seq
    if (!key) {
      clear()
      setState('<div class="box">Load a review first: the Flow graph is built from the loaded merge or pull request.</div>')
      return
    }
    if (key === forKey && flow) return
    await restore()
    const answer = await panel
      .request('flow.get', { key }, { timeoutMs: 60000 })
      .catch((/** @type {any} */ error) => ({ ok: false, error: { code: 'failed', message: error?.message ?? String(error) } }))
    if (requestSeq !== seq) return
    if (!answer?.ok) return showError(answer?.error)
    if (answer.state === 'off') return setState('<div class="box">Flow is turned off (Settings → Spyhop → Enable Flow (alpha)).</div>')
    if (answer.state === 'running') return showProgress(answer.stage, answer.detail, answer.ms)
    if (answer.state === 'done') return receive(key, answer, requestSeq)
    if (answer.state === 'failed') return showError(answer.error)
    if (answer.state === 'cancelled') return showError({ message: 'Building the Flow graph was cancelled.' }, 'Build it')
    await build(false)
  }
  async function build(/** @type {boolean} */ force) {
    const key = panel.modelKey()
    if (!key) return
    showProgress('Starting', '', 0)
    const answer = await panel
      .request('flow.build', { key, force }, { timeoutMs: 60000 })
      .catch((/** @type {any} */ error) => ({ ok: false, error: { code: 'failed', message: error?.message ?? String(error) } }))
    if (!answer?.ok) return showError(answer?.error)
    if (answer.cached) {
      forKey = null
      flow = null
      void refresh()
    }
  }
  async function cancel() {
    const key = panel.modelKey()
    if (key) await panel.request('flow.cancel', { key }, { timeoutMs: 10000 }).catch(() => null)
  }
  async function receive(/** @type {string} */ key, /** @type {any} */ answer, /** @type {number} */ requestSeq) {
    setState(
      `<div class="box"><span class="spinner"></span>Receiving the Flow graph…<div class="hint">${Math.round(answer.size / 1024)} KB</div></div>`
    )
    let text = ''
    for (let i = 0; i < answer.chunks; i++) {
      const part = await panel.request('flow.chunk', { fkey: answer.fkey, index: i }, { timeoutMs: 60000 }).catch(() => null)
      if (requestSeq !== seq) return
      if (!part?.data) return showError(part?.error ?? { message: 'A part of the graph did not arrive.' })
      text += part.data
    }
    flow = flowLogic.prepareFlow(JSON.parse(text))
    flowKey = answer.fkey
    forKey = key
    flowState.sel = null
    flowState.focus = null
    flowState.hidden.clear()
    flowState.transp.clear()
    flowState.rulesOff.clear()
    flowLogic.initialCollapse(flow, flowState, panel.collapseAbove())
    setState(flow.nodes.length ? '' : '<div class="box">No functions found in the Flow scope.</div>')
    render(false)
  }
  panel.on('flow.progress', (/** @type {any} */ progress) => {
    if (!progress || progress.key !== panel.modelKey()) return
    if (progress.state === 'running') {
      if (shown && !flow) showProgress(progress.stage, progress.detail, progress.ms)
    } else if (progress.state === 'done') {
      forKey = null
      flow = null
      if (shown) void refresh()
    } else if (progress.state === 'failed') {
      if (shown) showError(progress.error)
    } else if (progress.state === 'cancelled') {
      if (shown) showError({ message: 'Building the Flow graph was cancelled.' }, 'Build it')
    }
  })
  function clear() {
    flow = null
    flowKey = null
    forKey = null
    layout = null
    viewportGroup.textContent = ''
    side.innerHTML = ''
  }

  // ---------- drawing ----------
  function render(/** @type {boolean} */ keepView) {
    if (!flow) return
    const startedAt = performance.now()
    let scene = flowLogic.buildScene(flow, flowState)
    if (scene.leafFns.size > 8000) {
      // too many rows to draw: fold every file
      for (const [id, group] of flow.groups) if (group.kind === 'file' && id !== 'F:ext') flowState.collapsed.add(id)
      scene = flowLogic.buildScene(flow, flowState)
    }
    layout = flowLogic.layoutScene(flow, flowState, scene)
    lastMs = Math.round(performance.now() - startedAt)
    draw(scene)
    if (!keepView) fit()
    else apply()
    renderSide()
    getElement('#flStat').textContent = `${layout.rows.length} rows · ${layout.edges.length} arrows · layout ${lastMs} ms`
    if (!layout.rows.length)
      setState(
        flowState.view === 'chain' && !flow.changed.length
          ? '<div class="box"><b>No changed functions in the Flow scope.</b>Switch to <i>Whole app</i> to see the scope.</div>'
          : '<div class="box">Nothing to draw with these filters.</div>'
      )
    else if (getElement('#flState').querySelector('.box:not(.err)') && !getElement('#flState').querySelector('.spinner')) setState('')
  }
  function draw(/** @type {ReturnType<typeof flowLogic.buildScene>} */ scene) {
    if (!flow || !layout) return
    viewportGroup.textContent = ''
    const boxLayer = svgElement('g', {}, viewportGroup)
    const edgeLayer = svgElement('g', {}, viewportGroup)
    const nodeLayer = svgElement('g', {}, viewportGroup)
    const fade = flowState.view === 'chain' && flowState.fade && scene.chain
    svg.classList.toggle('fl-fade', !!fade)
    for (const box of layout.boxes) {
      const group = svgElement(
        'g',
        {
          class: `fl-g fl-${box.kind}${box.changed ? ` fl-d${box.changed}` : ''}${boxTransp(box.id) ? ' fl-transp' : ''}`,
          'data-id': box.id
        },
        boxLayer
      )
      svgElement('rect', { x: box.x, y: box.y, width: box.w, height: box.h, rx: box.kind === 'layer' ? 10 : 6 }, group)
      const caret = box.kind === 'layer' ? '' : box.kind === 'class' ? '' : '▾ '
      const text = svgElement('text', { x: box.x + 8, y: box.y + (box.kind === 'layer' ? 20 : box.kind === 'class' ? 12 : 15) }, group)
      text.textContent = fitText(`${caret}${box.kind === 'class' ? `class ${box.label}` : box.label}`, box.w - 14)
      svgElement(
        'rect',
        { class: 'fl-hdr', x: box.x, y: box.y, width: box.w, height: box.kind === 'layer' ? 26 : box.kind === 'class' ? 15 : 19 },
        group
      )
      if (fade && !(flow.groups.get(box.id)?.nodes ?? []).some((i) => scene.chain?.has(i))) group.classList.add('fl-out')
    }
    for (const edge of layout.edges) {
      if (!edge.d) continue
      const pathElement = svgElement(
        'path',
        { d: edge.d, class: `fl-e fl-k${edge.k}${edge.chain ? ' fl-chain' : ''}`, 'marker-end': `url(#flAr${edge.k})`, 'data-e': edge.id },
        edgeLayer
      )
      if (edge.n > 1) pathElement.style.strokeWidth = String(Math.min(1.2 + Math.log2(edge.n) * 0.5, 3.5))
      svgElement('title', {}, pathElement).textContent = `${edge.n} call${edge.n > 1 ? 's' : ''} (${flowLogic.KINDS.filter(
        (_, i) => edge.kinds & (1 << i)
      )
        .map((kind) => flowLogic.KLABEL[/** @type {'direct'} */ (kind)])
        .join(', ')})`
      if (fade && !edge.chain) pathElement.classList.add('fl-out')
    }
    for (const row of layout.rows) {
      let cls = 'fl-n'
      let tip = ''
      if (row.id.startsWith('n:')) {
        const i = Number(row.id.slice(2))
        const node = flow.nodes[i]
        if (node.en) cls += ' fl-entry'
        if (node.k === 'external') cls += ' fl-ext'
        if (node.k === 'ctor-implicit' || node.k === 'module') cls += ' fl-implicit'
        if (node.k === 'test') cls += ' fl-test'
        if (node.d) cls += ` fl-${node.d}`
        if (flowLogic.isTransparent(flow, flowState, i)) cls += ' fl-transp'
        if (fade && !scene.chain?.has(i)) cls += ' fl-out'
        tip = `${flowLogic.fullName(flow, i)}\n${node.f >= 0 ? `${flow.files[node.f].p}:${node.l}` : node.sig}${node.t ? `\ninfrastructure (${node.t})` : ''}`
      } else {
        cls += ' fl-grpnode'
        const diffStates = row.fns.map((/** @type {number} */ i) => flow?.nodes[i].d).filter(Boolean)
        if (diffStates.length) cls += diffStates.every((/** @type {string} */ state) => state === 'added') ? ' fl-added' : ' fl-changed'
        if (row.fns.every((/** @type {number} */ i) => flow && flowLogic.isTransparent(flow, flowState, i))) cls += ' fl-transp'
        if (fade && !row.fns.some((/** @type {number} */ i) => scene.chain?.has(i))) cls += ' fl-out'
        tip = `${flow.groups.get(row.id)?.kind} ${flow.groups.get(row.id)?.label}: ${row.fns.length} functions (double-click to expand)`
      }
      const group = svgElement('g', { class: cls, 'data-id': row.id }, nodeLayer)
      svgElement('rect', { x: row.x, y: row.y, width: row.w, height: row.h, rx: 4 }, group)
      svgElement('text', { x: row.x + 7, y: row.y + row.h / 2 + 4 }, group).textContent = fitText(row.label, row.w - 12)
      svgElement('title', {}, group).textContent = tip
    }
    applySelection()
    applySearch()
  }
  const boxTransp = (/** @type {string} */ id) => {
    if (!flow) return false
    if (flowState.transp.has(id)) return true
    const group = flow.groups.get(id)
    if (!group || !group.nodes.length || group.kind === 'layer' || group.kind === 'project') return false
    return group.nodes.every((i) => flow && flowLogic.isTransparent(flow, flowState, i))
  }
  const fitText = (/** @type {string} */ text, /** @type {number} */ width) => {
    const max = Math.max(4, Math.floor(width / 6.4))
    return text.length > max ? `${text.slice(0, max - 1)}…` : text
  }

  // ---------- zoom and pan ----------
  function apply() {
    viewportGroup.setAttribute('transform', `translate(${viewport.x},${viewport.y}) scale(${viewport.k})`)
    svg.classList.toggle('fl-lod-far', viewport.k < 0.38)
  }
  function fitTo(/** @type {string[]} */ ids, kmin = 0.05, kmax = 1.4) {
    if (!layout) return
    let minX = Infinity
    let minY = Infinity
    let maxX = -Infinity
    let maxY = -Infinity
    for (const id of ids) {
      const position = layout.pos.get(id)
      if (!position) continue
      minX = Math.min(minX, position.x)
      minY = Math.min(minY, position.y)
      maxX = Math.max(maxX, position.x + position.w)
      maxY = Math.max(maxY, position.y + position.h)
    }
    if (!Number.isFinite(minX)) return
    const width = svg.clientWidth || 800
    const height = svg.clientHeight || 600
    viewport.k = Math.max(kmin, Math.min(width / (maxX - minX + 60), height / (maxY - minY + 60), kmax))
    viewport.x = width / 2 - ((minX + maxX) / 2) * viewport.k
    viewport.y = height / 2 - ((minY + maxY) / 2) * viewport.k
    apply()
  }
  function fit() {
    if (!layout) return
    fitTo(['root'], 0.05, 1.3)
    // tiny graphs keep a readable size
  }
  function zoomAt(/** @type {number} */ pointX, /** @type {number} */ pointY, /** @type {number} */ factor) {
    const zoom = Math.min(4, Math.max(0.03, viewport.k * factor))
    viewport.x = pointX - ((pointX - viewport.x) * zoom) / viewport.k
    viewport.y = pointY - ((pointY - viewport.y) * zoom) / viewport.k
    viewport.k = zoom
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
  /** @type {{x:number,y:number,vx:number,vy:number,moved:boolean}|null} */ let drag = null
  svg.addEventListener('pointerdown', (event) => {
    if (event.button !== 0) return
    drag = { x: event.clientX, y: event.clientY, vx: viewport.x, vy: viewport.y, moved: false }
  })
  window.addEventListener('pointermove', (event) => {
    if (!drag) return
    const dx = event.clientX - drag.x
    const dy = event.clientY - drag.y
    if (Math.abs(dx) + Math.abs(dy) > 3) {
      drag.moved = true
      svg.classList.add('fl-panning')
    }
    if (drag.moved) {
      viewport.x = drag.vx + dx
      viewport.y = drag.vy + dy
      apply()
    }
  })
  window.addEventListener('pointerup', () => {
    setTimeout(() => (drag = null), 0)
    svg.classList.remove('fl-panning')
  })
  const hitId = (/** @type {Event} */ event) => {
    const target = /** @type {Element} */ (event.target)?.closest?.('[data-id]')
    return target ? target.getAttribute('data-id') : null
  }
  svg.addEventListener('click', (event) => {
    if (drag?.moved) return
    hideMenu()
    const id = hitId(event)
    select(id && !id.startsWith('L:') ? id : null)
  })
  svg.addEventListener('dblclick', (event) => {
    if (!flow) return
    const id = hitId(event)
    if (!id) return
    if (id.startsWith('n:')) void toggle(flowLogic.fileG(flow, Number(id.slice(2))))
    else if (flow.groups.has(id) && !id.startsWith('L:'))
      void toggle(flow.groups.get(id)?.kind === 'class' ? /** @type {string} */ (flow.groups.get(id)?.parent) : id)
  })
  svg.addEventListener('contextmenu', (event) => {
    const id = hitId(event)
    if (!id || id.startsWith('L:') || !flow) return
    event.preventDefault()
    showMenu(id, event.clientX, event.clientY)
  })

  // ---------- selection ----------
  function select(/** @type {string|null} */ id) {
    flowState.sel = id
    applySelection()
    renderSide()
  }
  function applySelection() {
    if (!layout || !flow) return
    for (const element of viewportGroup.querySelectorAll('.fl-hl,.fl-sel')) element.classList.remove('fl-hl', 'fl-sel')
    const id = flowState.sel && viewportGroup.querySelector(`.fl-n[data-id="${CSS.escape(flowState.sel)}"]`) ? flowState.sel : null
    svg.classList.toggle('fl-has-sel', !!id)
    if (!id) return
    const { rowsLit, edgesLit } = flowLogic.selectionSets(layout.edges, id, flowState.depth)
    for (const rowId of rowsLit) viewportGroup.querySelector(`.fl-n[data-id="${CSS.escape(rowId)}"]`)?.classList.add('fl-hl')
    for (const edgeId of edgesLit) viewportGroup.querySelector(`[data-e="${CSS.escape(String(edgeId))}"]`)?.classList.add('fl-hl')
    viewportGroup.querySelector(`.fl-n[data-id="${CSS.escape(id)}"]`)?.classList.add('fl-sel')
  }
  /** Shows function i: opens what hides it, selects and centres it. */
  function focusFn(/** @type {number} */ i) {
    if (!flow) return
    let need = false
    for (const groupId of flow.chainOf[i])
      if (flowState.collapsed.has(groupId)) {
        flowState.collapsed.delete(groupId)
        need = true
      }
    const node = flow.nodes[i]
    if ((node.k === 'test' || (node.f >= 0 && flow.files[node.f].test)) && !flowState.tests) {
      flowState.tests = true
      need = true
    }
    if (node.k === 'external' && !flowState.exts) {
      flowState.exts = true
      need = true
    }
    const chain = flowState.view === 'chain' ? flowLogic.diffChain(flow, flowState) : null
    if (chain && !chain.has(i) && !flowState.fade) {
      flowState.view = 'all'
      need = true
    }
    if (flowState.focus && !flowState.focus.has(i)) {
      flowState.focus = null
      need = true
    }
    if (need) {
      syncBar()
      render(true)
    }
    flowState.sel = `n:${i}`
    const position = layout?.pos.get(flowState.sel)
    if (position) {
      viewport.k = Math.max(viewport.k, 0.9)
      viewport.x = (svg.clientWidth || 800) / 2 - (position.x + position.w / 2) * viewport.k
      viewport.y = (svg.clientHeight || 600) / 2 - (position.y + position.h / 2) * viewport.k
      apply()
    }
    applySelection()
    renderSide()
  }
  async function toggle(/** @type {string} */ gid) {
    if (!gid || !flow) return
    if (flowState.collapsed.has(gid)) flowState.collapsed.delete(gid)
    else flowState.collapsed.add(gid)
    if (flowState.sel?.startsWith('n:') && flowState.collapsed.has(gid) && flow.chainOf[Number(flowState.sel.slice(2))].includes(gid))
      flowState.sel = gid
    render(true)
  }
  function isolate(/** @type {string|null} */ id) {
    if (!flow) return
    if (!id) {
      flowState.focus = null
      flowState.focusLabel = ''
    } else {
      const fns = id.startsWith('n:') ? [Number(id.slice(2))] : (flow.groups.get(id)?.nodes ?? [])
      flowState.focus = flowLogic.neighbourhood(flow, fns, Number.isFinite(flowState.depth) ? flowState.depth : 50, flowState)
      flowState.focusLabel = flowLogic.nameOf(flow, id)
      // show what the isolated chain holds, unfolded
      if (flowState.focus.size < 400)
        for (const i of flowState.focus) for (const groupId of flow.chainOf[i]) flowState.collapsed.delete(groupId)
      flowState.sel = id
    }
    render(false)
  }

  // ---------- side panel ----------
  let chainSize = 0
  function renderSide() {
    if (!flow) return
    if (flowState.view === 'chain') chainSize = flowLogic.diffChain(flow, flowState).size
    side.innerHTML = `<div id="flMsg" class="hint" role="status"></div>${flowLogic.sideHtml(flow, flowState, { canComment: panel.canComment(), chainSize: flowState.view === 'chain' ? chainSize : undefined, shown: layout?.rows.length, layoutMs: lastMs })}`
  }
  const showMessage = (/** @type {string} */ text, err = false) => {
    const element = document.getElementById('flMsg')
    if (!element) return
    element.textContent = text
    element.classList.toggle('err', err)
  }
  side.addEventListener('click', (event) => {
    const action = /** @type {HTMLElement|null} */ (
      /** @type {Element} */ (event.target)?.closest('[data-fn],[data-act],[data-restore],[data-untransp],[data-rule]')
    )
    if (!action || !flow) return
    if (action.dataset.fn) return focusFn(Number(action.dataset.fn))
    if (action.dataset.restore) {
      flowState.hidden.delete(action.dataset.restore)
      return render(true)
    }
    if (action.dataset.untransp) {
      flowState.transp.delete(action.dataset.untransp)
      return render(true)
    }
    if (action.dataset.rule) {
      if (flowState.rulesOff.has(action.dataset.rule)) flowState.rulesOff.delete(action.dataset.rule)
      else flowState.rulesOff.add(action.dataset.rule)
      return render(true)
    }
    void act(/** @type {string} */ (action.dataset.act), action.dataset.t ?? '')
  })
  async function act(/** @type {string} */ what, /** @type {string} */ target) {
    if (!flow) return
    if (what === 'toggle') return toggle(target)
    if (what === 'hide') {
      flowState.hidden.add(target)
      if (flowState.sel === target || (flowState.sel?.startsWith('n:') && flow.chainOf[Number(flowState.sel.slice(2))].includes(target)))
        flowState.sel = null
      return render(true)
    }
    if (what === 'transp') {
      if (flowState.transp.has(target)) flowState.transp.delete(target)
      else flowState.transp.add(target)
      return render(true)
    }
    if (what === 'restoreAll') {
      flowState.hidden.clear()
      flowState.transp.clear()
      return render(true)
    }
    if (what === 'select') return select(target)
    if (what === 'isolate') return isolate(target)
    if (what === 'unisolate') return isolate(null)
    if (what === 'open') return openAt(Number(target))
    if (what === 'comment') {
      const i = Number(target)
      const node = flow.nodes[i]
      if (node.f >= 0 && node.cm) panel.comment(flow.files[node.f].p, node.cm, `${flowLogic.fullName(flow, i)}()`)
    }
  }
  async function openAt(/** @type {number} */ i) {
    if (!flow) return
    const node = flow.nodes[i]
    if (node.f < 0) return
    const loaded = panel.load()
    showMessage('Opening…')
    try {
      const answer = await panel.request(
        'mr.openFile',
        { workspaceId: loaded?.workspace?.id ?? null, path: flow.files[node.f].p, line: node.l, head: loaded?.target?.head ?? null },
        { timeoutMs: 20000 }
      )
      showMessage(
        answer?.opened
          ? (answer.message ?? `Opened ${flow.files[node.f].p}.`)
          : `Could not open the file: ${answer?.message ?? 'no answer'}`,
        !answer?.opened
      )
    } catch (error) {
      showMessage(`Could not open the file: ${/** @type {any} */ (error)?.message ?? error}`, true)
    }
  }

  // ---------- context menu ----------
  function showMenu(/** @type {string} */ id, /** @type {number} */ x, /** @type {number} */ y) {
    if (!flow) return
    let html = `<div class="fl-mh">${escapeHtml(flowLogic.nameOf(flow, id))}</div>`
    html += `<button data-act="select" data-t="${escapeHtml(id)}">Select (callers / callees)</button><button data-act="isolate" data-t="${escapeHtml(id)}">Isolate chain</button>`
    if (flowState.focus) html += '<button data-act="unisolate">Show all (end isolation)</button>'
    const fileGroup = id.startsWith('n:')
      ? flowLogic.fileG(flow, Number(id.slice(2)))
      : flow.groups.get(id)?.kind === 'class'
        ? flow.groups.get(id)?.parent
        : id
    if (fileGroup && flow.groups.has(fileGroup))
      html += `<button data-act="toggle" data-t="${escapeHtml(fileGroup)}">${flowState.collapsed.has(fileGroup) ? 'Expand' : 'Collapse'} ${escapeHtml(flow.groups.get(fileGroup)?.kind ?? '')}</button>`
    if (id.startsWith('n:') && flow.nodes[Number(id.slice(2))].f >= 0)
      html += `<button data-act="open" data-t="${escapeHtml(id.slice(2))}">Open in editor</button>`
    for (const [kind, targetId] of flowLogic.targetsFor(flow, id))
      html += `<button data-act="hide" data-t="${escapeHtml(targetId)}">Hide ${escapeHtml(kind)}${kind !== 'function' ? ` ${escapeHtml(flow.groups.get(targetId)?.label ?? '')}` : ''}</button>`
    for (const [kind, targetId] of flowLogic.targetsFor(flow, id))
      html += `<button data-act="transp" data-t="${escapeHtml(targetId)}">${flowState.transp.has(targetId) ? 'Opaque' : 'Transparent'} ${escapeHtml(kind)}</button>`
    menu.innerHTML = html
    menu.hidden = false
    const host = /** @type {HTMLElement} */ (menu.offsetParent ?? document.body).getBoundingClientRect()
    menu.style.left = `${Math.min(x, window.innerWidth - 240) - host.left}px`
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 8)) - host.top}px`
  }
  function hideMenu() {
    menu.hidden = true
  }
  menu.addEventListener('click', (event) => {
    const button = /** @type {HTMLElement|null} */ (/** @type {Element} */ (event.target)?.closest('button'))
    if (!button) return
    hideMenu()
    void act(/** @type {string} */ (button.dataset.act), button.dataset.t ?? '')
  })
  document.addEventListener('keydown', (event) => {
    if (!shown || event.key !== 'Escape') return
    const target = /** @type {HTMLElement} */ (event.target)
    if (target?.matches?.('textarea, input')) return
    hideMenu()
    if (flowState.sel) select(null)
  })

  // ---------- search ----------
  let matches = /** @type {number[]} */ ([])
  let matchIndex = -1
  function applySearch() {
    if (!flow) return
    for (const element of viewportGroup.querySelectorAll('.fl-match')) element.classList.remove('fl-match')
    matches = flowLogic.searchFlow(flow, flowState.q)
    getElement('#flQn').textContent = flowState.q.trim() ? `${matches.length} match${matches.length === 1 ? '' : 'es'}` : ''
    for (const i of matches) {
      const chain = flow.chainOf[i]
      const ids = [`n:${i}`, ...chain]
      for (const id of ids) {
        const element = viewportGroup.querySelector(`.fl-n[data-id="${CSS.escape(id)}"]`)
        if (element) {
          element.classList.add('fl-match')
          break
        }
      }
    }
  }
  const searchInput = /** @type {HTMLInputElement} */ (getElement('#flQ'))
  searchInput.addEventListener('input', () => {
    flowState.q = searchInput.value
    matchIndex = -1
    applySearch()
  })
  searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Enter' && matches.length) {
      matchIndex = (matchIndex + 1) % matches.length
      focusFn(matches[matchIndex])
      applySearch()
    }
  })

  // ---------- toolbar ----------
  const chk = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ (getElement(id))
  function syncBar() {
    getElement('#flChain').setAttribute('aria-pressed', String(flowState.view === 'chain'))
    getElement('#flAll').setAttribute('aria-pressed', String(flowState.view === 'all'))
    chk('#flFade').checked = flowState.fade
    chk('#flFade').disabled = flowState.view !== 'chain'
    chk('#flTests').checked = flowState.tests
    chk('#flExts').checked = flowState.exts
    const depthInput = /** @type {HTMLInputElement} */ (getElement('#flDepth'))
    depthInput.value = String(Number.isFinite(flowState.depth) ? flowState.depth : 9)
    getElement('#flDepthV').textContent = Number.isFinite(flowState.depth) ? String(flowState.depth) : 'all'
    getElement('#flKinds').innerHTML = flowLogic.KINDS.map(
      (kind, i) =>
        `<label class="chk" title="Arrows of this kind"><input type="checkbox" data-k="${i}"${flowState.kindOn[i] ? ' checked' : ''} /><i class="fl-lg fl-k${i}"></i>${escapeHtml(flowLogic.KLABEL[/** @type {'direct'} */ (kind)])}</label>`
    ).join('')
  }
  const changed = (keepView = false) => {
    save()
    syncBar()
    render(keepView)
  }
  getElement('#flChain').onclick = () => {
    flowState.view = 'chain'
    if (flow) flowLogic.initialCollapse(flow, flowState, panel.collapseAbove())
    changed()
  }
  getElement('#flAll').onclick = () => {
    flowState.view = 'all'
    if (flow) flowLogic.initialCollapse(flow, flowState, panel.collapseAbove())
    changed()
  }
  chk('#flFade').onchange = () => {
    flowState.fade = chk('#flFade').checked
    changed(true)
  }
  chk('#flTests').onchange = () => {
    flowState.tests = chk('#flTests').checked
    changed(true)
  }
  chk('#flExts').onchange = () => {
    flowState.exts = chk('#flExts').checked
    changed(true)
  }
  getElement('#flDepth').oninput = () => {
    const depth = Number(/** @type {HTMLInputElement} */ (getElement('#flDepth')).value)
    flowState.depth = depth >= 9 ? Infinity : depth
    getElement('#flDepthV').textContent = depth >= 9 ? 'all' : String(depth)
    save()
    if (flowState.view === 'chain') render(true)
    else applySelection()
  }
  getElement('#flKinds').addEventListener('change', (event) => {
    const checkbox = /** @type {HTMLInputElement} */ (event.target)
    flowState.kindOn[Number(checkbox.dataset.k)] = checkbox.checked
    changed(true)
  })
  getElement('#flFit').onclick = () => fit()
  getElement('#flZin').onclick = () => zoomAt((svg.clientWidth || 800) / 2, (svg.clientHeight || 600) / 2, 1.25)
  getElement('#flZout').onclick = () => zoomAt((svg.clientWidth || 800) / 2, (svg.clientHeight || 600) / 2, 0.8)
  getElement('#flCollapse').onclick = () => {
    if (!flow) return
    for (const [id, group] of flow.groups) if (group.kind === 'file' && id !== 'F:ext') flowState.collapsed.add(id)
    render(false)
  }
  getElement('#flExpand').onclick = () => {
    flowState.collapsed.clear()
    render(false)
  }
  getElement('#flRebuild').onclick = () => {
    clear()
    void build(true)
  }
  getElement('#flDocs').onclick = () => {
    const url = panel.docsUrl()
    if (url) panel.openExternal(url)
  }
  getElement('#flLegend').innerHTML = `${flowLogic.legendHtml()}<span id="flStat"></span>`
  syncBar()

  return {
    show() {
      shown = true
      void refresh()
    },
    hide() {
      shown = false
      hideMenu()
    },
    /** A new review was loaded: the graph is for another key. */
    reset() {
      seq++
      clear()
      if (shown) void refresh()
    },
    get shown() {
      return shown
    },
    // for the headless harness
    debug: () => ({ st: flowState, M: flow, L: layout, V: viewport, fkey: flowKey, focusFn, isolate, select, render, toggle, act, fitTo })
  }
}
