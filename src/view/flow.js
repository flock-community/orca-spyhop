// @ts-check
// Flow tab (alpha): asks the worker for the call graph of the loaded review (built in a worker
// thread, with progress and Cancel), then draws it with flowlogic.js: the diff chain by default,
// the whole scope on request; zoom / pan, selection with callers and callees, isolate, hide and
// transparent with a restore list, collapse, search, and a side panel that opens the editor at the
// line or starts a draft comment on a changed function.
import * as FL from './flowlogic.js'
import { esc } from './logic.js'

const SVGNS = 'http://www.w3.org/2000/svg'
/** @param {string} tag @param {Record<string, any>} attrs @param {Element} [parent] */
const el = (tag, attrs = {}, parent) => {
  const e = document.createElementNS(SVGNS, tag)
  for (const k in attrs) e.setAttribute(k, String(attrs[k]))
  if (parent) parent.appendChild(e)
  return e
}
const $ = (/** @type {string} */ s) => /** @type {HTMLElement} */ (document.querySelector(s))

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
 * }} ctx
 */
export function createFlow(ctx) {
  const st = FL.defaultFlowState()
  /** @type {FL.Flow|null} */ let M = null
  /** @type {string|null} */ let fkey = null
  /** @type {string|null} */ let forKey = null
  /** @type {any} */ let L = null
  let shown = false
  let seq = 0
  let lastMs = 0
  const V = { x: 0, y: 0, k: 1 }
  const svg = /** @type {SVGSVGElement} */ (/** @type {unknown} */ ($('#flSvg')))
  const vp = $('#flVp')
  const side = $('#flSide')
  const menu = $('#flMenu')

  // ---------- saved choices ----------
  let restored = false
  async function restore() {
    if (restored) return
    restored = true
    const s = (await ctx.storeGet('flowView', null)) || {}
    if (s.view === 'all' || s.view === 'chain') st.view = s.view
    st.fade = s.fade === true
    st.tests = s.tests === true
    st.exts = s.exts !== false
    if (Array.isArray(s.kindOn) && s.kindOn.length === FL.KINDS.length) st.kindOn = s.kindOn.map((/** @type {any} */ x) => x !== false)
    if (typeof s.depth === 'number' && s.depth >= 1 && s.depth < 9) st.depth = s.depth
    syncBar()
  }
  const save = () =>
    void ctx.storeSet('flowView', {
      view: st.view,
      fade: st.fade,
      tests: st.tests,
      exts: st.exts,
      kindOn: st.kindOn,
      depth: Number.isFinite(st.depth) ? st.depth : null
    })

  // ---------- states ----------
  function setState(/** @type {string} */ html) {
    $('#flState').innerHTML = html
    $('#flState').hidden = !html
  }
  function progressHtml(/** @type {string} */ stage, /** @type {string} */ detail, /** @type {number} */ ms) {
    return `<div class="box"><span class="spinner"></span>${esc(stage || 'Building the Flow graph')}…${detail ? `<div class="hint">${esc(detail)}</div>` : ''}<div class="hint">${Math.round((ms || 0) / 1000)} s · runs in the background; the map keeps working.</div><div class="retry-row"><button class="small" id="flCancel">Cancel</button></div></div>`
  }
  function showProgress(/** @type {string} */ stage, /** @type {string} */ detail, /** @type {number} */ ms) {
    setState(progressHtml(stage, detail, ms))
    const b = document.getElementById('flCancel')
    if (b) b.onclick = () => void cancel()
  }
  function showError(/** @type {any} */ err, /** @type {string} */ action = 'Try again') {
    setState(
      `<div class="box err"><b>${esc(err?.message ?? 'The Flow graph could not be built.')}</b>${err?.hint ? `<div>${esc(err.hint)}</div>` : ''}${err?.code ? `<div class="hint">${esc(err.code)}</div>` : ''}<div class="retry-row"><button class="small primary" id="flRetry">${esc(action)}</button></div></div>`
    )
    const b = document.getElementById('flRetry')
    if (b) b.onclick = () => void build(true)
  }

  // ---------- getting the graph ----------
  async function refresh() {
    const key = ctx.modelKey()
    const my = ++seq
    if (!key) {
      clear()
      setState('<div class="box">Load a review first: the Flow graph is built from the loaded merge or pull request.</div>')
      return
    }
    if (key === forKey && M) return
    await restore()
    const res = await ctx
      .request('flow.get', { key }, { timeoutMs: 60000 })
      .catch((/** @type {any} */ e) => ({ ok: false, error: { code: 'failed', message: e?.message ?? String(e) } }))
    if (my !== seq) return
    if (!res?.ok) return showError(res?.error)
    if (res.state === 'off') return setState('<div class="box">Flow is turned off (Settings → Spyhop → Enable Flow (alpha)).</div>')
    if (res.state === 'running') return showProgress(res.stage, res.detail, res.ms)
    if (res.state === 'done') return receive(key, res, my)
    if (res.state === 'failed') return showError(res.error)
    if (res.state === 'cancelled') return showError({ message: 'Building the Flow graph was cancelled.' }, 'Build it')
    await build(false)
  }
  async function build(/** @type {boolean} */ force) {
    const key = ctx.modelKey()
    if (!key) return
    showProgress('Starting', '', 0)
    const res = await ctx
      .request('flow.build', { key, force }, { timeoutMs: 60000 })
      .catch((/** @type {any} */ e) => ({ ok: false, error: { code: 'failed', message: e?.message ?? String(e) } }))
    if (!res?.ok) return showError(res?.error)
    if (res.cached) {
      forKey = null
      M = null
      void refresh()
    }
  }
  async function cancel() {
    const key = ctx.modelKey()
    if (key) await ctx.request('flow.cancel', { key }, { timeoutMs: 10000 }).catch(() => null)
  }
  async function receive(/** @type {string} */ key, /** @type {any} */ res, /** @type {number} */ my) {
    setState(
      `<div class="box"><span class="spinner"></span>Receiving the Flow graph…<div class="hint">${Math.round(res.size / 1024)} KB</div></div>`
    )
    let text = ''
    for (let i = 0; i < res.chunks; i++) {
      const part = await ctx.request('flow.chunk', { fkey: res.fkey, index: i }, { timeoutMs: 60000 }).catch(() => null)
      if (my !== seq) return
      if (!part?.data) return showError(part?.error ?? { message: 'A part of the graph did not arrive.' })
      text += part.data
    }
    M = FL.prepareFlow(JSON.parse(text))
    fkey = res.fkey
    forKey = key
    st.sel = null
    st.focus = null
    st.hidden.clear()
    st.transp.clear()
    st.rulesOff.clear()
    FL.initialCollapse(M, st, ctx.collapseAbove())
    setState(M.N.length ? '' : '<div class="box">No functions found in the Flow scope.</div>')
    render(false)
  }
  ctx.on('flow.progress', (/** @type {any} */ p) => {
    if (!p || p.key !== ctx.modelKey()) return
    if (p.state === 'running') {
      if (shown && !M) showProgress(p.stage, p.detail, p.ms)
    } else if (p.state === 'done') {
      forKey = null
      M = null
      if (shown) void refresh()
    } else if (p.state === 'failed') {
      if (shown) showError(p.error)
    } else if (p.state === 'cancelled') {
      if (shown) showError({ message: 'Building the Flow graph was cancelled.' }, 'Build it')
    }
  })
  function clear() {
    M = null
    fkey = null
    forKey = null
    L = null
    vp.textContent = ''
    side.innerHTML = ''
  }

  // ---------- drawing ----------
  function render(/** @type {boolean} */ keepView) {
    if (!M) return
    const t0 = performance.now()
    let sc = FL.buildScene(M, st)
    if (sc.leafFns.size > 8000) {
      // too many rows to draw: fold every file
      for (const [id, g] of M.groups) if (g.kind === 'file' && id !== 'F:ext') st.collapsed.add(id)
      sc = FL.buildScene(M, st)
    }
    L = FL.layoutScene(M, st, sc)
    lastMs = Math.round(performance.now() - t0)
    draw(sc)
    if (!keepView) fit()
    else apply()
    renderSide()
    $('#flStat').textContent = `${L.rows.length} rows · ${L.edges.length} arrows · layout ${lastMs} ms`
    if (!L.rows.length)
      setState(
        st.view === 'chain' && !M.changed.length
          ? '<div class="box"><b>No changed functions in the Flow scope.</b>Switch to <i>Whole app</i> to see the scope.</div>'
          : '<div class="box">Nothing to draw with these filters.</div>'
      )
    else if ($('#flState').querySelector('.box:not(.err)') && !$('#flState').querySelector('.spinner')) setState('')
  }
  function draw(/** @type {ReturnType<typeof FL.buildScene>} */ sc) {
    if (!M || !L) return
    vp.textContent = ''
    const gB = el('g', {}, vp)
    const gE = el('g', {}, vp)
    const gN = el('g', {}, vp)
    const fade = st.view === 'chain' && st.fade && sc.chain
    svg.classList.toggle('fl-fade', !!fade)
    for (const b of L.boxes) {
      const g = el(
        'g',
        { class: `fl-g fl-${b.kind}${b.changed ? ` fl-d${b.changed}` : ''}${boxTransp(b.id) ? ' fl-transp' : ''}`, 'data-id': b.id },
        gB
      )
      el('rect', { x: b.x, y: b.y, width: b.w, height: b.h, rx: b.kind === 'layer' ? 10 : 6 }, g)
      const caret = b.kind === 'layer' ? '' : b.kind === 'class' ? '' : '▾ '
      const t = el('text', { x: b.x + 8, y: b.y + (b.kind === 'layer' ? 20 : b.kind === 'class' ? 12 : 15) }, g)
      t.textContent = fitText(`${caret}${b.kind === 'class' ? `class ${b.label}` : b.label}`, b.w - 14)
      el('rect', { class: 'fl-hdr', x: b.x, y: b.y, width: b.w, height: b.kind === 'layer' ? 26 : b.kind === 'class' ? 15 : 19 }, g)
      if (fade && !(M.groups.get(b.id)?.nodes ?? []).some((i) => sc.chain?.has(i))) g.classList.add('fl-out')
    }
    for (const x of L.edges) {
      if (!x.d) continue
      const p = el(
        'path',
        { d: x.d, class: `fl-e fl-k${x.k}${x.chain ? ' fl-chain' : ''}`, 'marker-end': `url(#flAr${x.k})`, 'data-e': x.id },
        gE
      )
      if (x.n > 1) p.style.strokeWidth = String(Math.min(1.2 + Math.log2(x.n) * 0.5, 3.5))
      el('title', {}, p).textContent = `${x.n} call${x.n > 1 ? 's' : ''} (${FL.KINDS.filter((_, i) => x.kinds & (1 << i))
        .map((k) => FL.KLABEL[/** @type {'direct'} */ (k)])
        .join(', ')})`
      if (fade && !x.chain) p.classList.add('fl-out')
    }
    for (const r of L.rows) {
      let cls = 'fl-n'
      let tip = ''
      if (r.id.startsWith('n:')) {
        const i = Number(r.id.slice(2))
        const n = M.N[i]
        if (n.en) cls += ' fl-entry'
        if (n.k === 'external') cls += ' fl-ext'
        if (n.k === 'ctor-implicit' || n.k === 'module') cls += ' fl-implicit'
        if (n.k === 'test') cls += ' fl-test'
        if (n.d) cls += ` fl-${n.d}`
        if (FL.isTransparent(M, st, i)) cls += ' fl-transp'
        if (fade && !sc.chain?.has(i)) cls += ' fl-out'
        tip = `${FL.fullName(M, i)}\n${n.f >= 0 ? `${M.F[n.f].p}:${n.l}` : n.sig}${n.t ? `\ninfrastructure (${n.t})` : ''}`
      } else {
        cls += ' fl-grpnode'
        const ds = r.fns.map((/** @type {number} */ i) => M?.N[i].d).filter(Boolean)
        if (ds.length) cls += ds.every((/** @type {string} */ d) => d === 'added') ? ' fl-added' : ' fl-changed'
        if (r.fns.every((/** @type {number} */ i) => M && FL.isTransparent(M, st, i))) cls += ' fl-transp'
        if (fade && !r.fns.some((/** @type {number} */ i) => sc.chain?.has(i))) cls += ' fl-out'
        tip = `${M.groups.get(r.id)?.kind} ${M.groups.get(r.id)?.label}: ${r.fns.length} functions (double-click to expand)`
      }
      const g = el('g', { class: cls, 'data-id': r.id }, gN)
      el('rect', { x: r.x, y: r.y, width: r.w, height: r.h, rx: 4 }, g)
      el('text', { x: r.x + 7, y: r.y + r.h / 2 + 4 }, g).textContent = fitText(r.label, r.w - 12)
      el('title', {}, g).textContent = tip
    }
    applySelection()
    applySearch()
  }
  const boxTransp = (/** @type {string} */ id) => {
    if (!M) return false
    if (st.transp.has(id)) return true
    const g = M.groups.get(id)
    if (!g || !g.nodes.length || g.kind === 'layer' || g.kind === 'project') return false
    return g.nodes.every((i) => M && FL.isTransparent(M, st, i))
  }
  const fitText = (/** @type {string} */ s, /** @type {number} */ w) => {
    const max = Math.max(4, Math.floor(w / 6.4))
    return s.length > max ? `${s.slice(0, max - 1)}…` : s
  }

  // ---------- zoom and pan ----------
  function apply() {
    vp.setAttribute('transform', `translate(${V.x},${V.y}) scale(${V.k})`)
    svg.classList.toggle('fl-lod-far', V.k < 0.38)
  }
  function fitTo(/** @type {string[]} */ ids, kmin = 0.05, kmax = 1.4) {
    if (!L) return
    let x0 = Infinity
    let y0 = Infinity
    let x1 = -Infinity
    let y1 = -Infinity
    for (const id of ids) {
      const p = L.pos.get(id)
      if (!p) continue
      x0 = Math.min(x0, p.x)
      y0 = Math.min(y0, p.y)
      x1 = Math.max(x1, p.x + p.w)
      y1 = Math.max(y1, p.y + p.h)
    }
    if (!Number.isFinite(x0)) return
    const W = svg.clientWidth || 800
    const H = svg.clientHeight || 600
    V.k = Math.max(kmin, Math.min(W / (x1 - x0 + 60), H / (y1 - y0 + 60), kmax))
    V.x = W / 2 - ((x0 + x1) / 2) * V.k
    V.y = H / 2 - ((y0 + y1) / 2) * V.k
    apply()
  }
  function fit() {
    if (!L) return
    fitTo(['root'], 0.05, 1.3)
    // tiny graphs keep a readable size
  }
  function zoomAt(/** @type {number} */ mx, /** @type {number} */ my, /** @type {number} */ f) {
    const k = Math.min(4, Math.max(0.03, V.k * f))
    V.x = mx - ((mx - V.x) * k) / V.k
    V.y = my - ((my - V.y) * k) / V.k
    V.k = k
    apply()
  }
  svg.addEventListener(
    'wheel',
    (ev) => {
      ev.preventDefault()
      const r = svg.getBoundingClientRect()
      zoomAt(ev.clientX - r.left, ev.clientY - r.top, Math.exp(-ev.deltaY * (ev.ctrlKey ? 0.01 : 0.0015)))
    },
    { passive: false }
  )
  /** @type {{x:number,y:number,vx:number,vy:number,moved:boolean}|null} */ let drag = null
  svg.addEventListener('pointerdown', (ev) => {
    if (ev.button !== 0) return
    drag = { x: ev.clientX, y: ev.clientY, vx: V.x, vy: V.y, moved: false }
  })
  window.addEventListener('pointermove', (ev) => {
    if (!drag) return
    const dx = ev.clientX - drag.x
    const dy = ev.clientY - drag.y
    if (Math.abs(dx) + Math.abs(dy) > 3) {
      drag.moved = true
      svg.classList.add('fl-panning')
    }
    if (drag.moved) {
      V.x = drag.vx + dx
      V.y = drag.vy + dy
      apply()
    }
  })
  window.addEventListener('pointerup', () => {
    setTimeout(() => (drag = null), 0)
    svg.classList.remove('fl-panning')
  })
  const hitId = (/** @type {Event} */ ev) => {
    const t = /** @type {Element} */ (ev.target)?.closest?.('[data-id]')
    return t ? t.getAttribute('data-id') : null
  }
  svg.addEventListener('click', (ev) => {
    if (drag?.moved) return
    hideMenu()
    const id = hitId(ev)
    select(id && !id.startsWith('L:') ? id : null)
  })
  svg.addEventListener('dblclick', (ev) => {
    if (!M) return
    const id = hitId(ev)
    if (!id) return
    if (id.startsWith('n:')) void toggle(FL.fileG(M, Number(id.slice(2))))
    else if (M.groups.has(id) && !id.startsWith('L:'))
      void toggle(M.groups.get(id)?.kind === 'class' ? /** @type {string} */ (M.groups.get(id)?.parent) : id)
  })
  svg.addEventListener('contextmenu', (ev) => {
    const id = hitId(ev)
    if (!id || id.startsWith('L:') || !M) return
    ev.preventDefault()
    showMenu(id, ev.clientX, ev.clientY)
  })

  // ---------- selection ----------
  function select(/** @type {string|null} */ id) {
    st.sel = id
    applySelection()
    renderSide()
  }
  function applySelection() {
    if (!L || !M) return
    for (const e of vp.querySelectorAll('.fl-hl,.fl-sel')) e.classList.remove('fl-hl', 'fl-sel')
    const id = st.sel && vp.querySelector(`.fl-n[data-id="${CSS.escape(st.sel)}"]`) ? st.sel : null
    svg.classList.toggle('fl-has-sel', !!id)
    if (!id) return
    const { rowsLit, edgesLit } = FL.selectionSets(L.edges, id, st.depth)
    for (const r of rowsLit) vp.querySelector(`.fl-n[data-id="${CSS.escape(r)}"]`)?.classList.add('fl-hl')
    for (const e of edgesLit) vp.querySelector(`[data-e="${CSS.escape(String(e))}"]`)?.classList.add('fl-hl')
    vp.querySelector(`.fl-n[data-id="${CSS.escape(id)}"]`)?.classList.add('fl-sel')
  }
  /** Shows function i: opens what hides it, selects and centres it. */
  function focusFn(/** @type {number} */ i) {
    if (!M) return
    let need = false
    for (const g of M.chainOf[i])
      if (st.collapsed.has(g)) {
        st.collapsed.delete(g)
        need = true
      }
    const n = M.N[i]
    if ((n.k === 'test' || (n.f >= 0 && M.F[n.f].test)) && !st.tests) {
      st.tests = true
      need = true
    }
    if (n.k === 'external' && !st.exts) {
      st.exts = true
      need = true
    }
    const chain = st.view === 'chain' ? FL.diffChain(M, st) : null
    if (chain && !chain.has(i) && !st.fade) {
      st.view = 'all'
      need = true
    }
    if (st.focus && !st.focus.has(i)) {
      st.focus = null
      need = true
    }
    if (need) {
      syncBar()
      render(true)
    }
    st.sel = `n:${i}`
    const p = L?.pos.get(st.sel)
    if (p) {
      V.k = Math.max(V.k, 0.9)
      V.x = (svg.clientWidth || 800) / 2 - (p.x + p.w / 2) * V.k
      V.y = (svg.clientHeight || 600) / 2 - (p.y + p.h / 2) * V.k
      apply()
    }
    applySelection()
    renderSide()
  }
  async function toggle(/** @type {string} */ gid) {
    if (!gid || !M) return
    if (st.collapsed.has(gid)) st.collapsed.delete(gid)
    else st.collapsed.add(gid)
    if (st.sel?.startsWith('n:') && st.collapsed.has(gid) && M.chainOf[Number(st.sel.slice(2))].includes(gid)) st.sel = gid
    render(true)
  }
  function isolate(/** @type {string|null} */ id) {
    if (!M) return
    if (!id) {
      st.focus = null
      st.focusLabel = ''
    } else {
      const fns = id.startsWith('n:') ? [Number(id.slice(2))] : (M.groups.get(id)?.nodes ?? [])
      st.focus = FL.neighbourhood(M, fns, Number.isFinite(st.depth) ? st.depth : 50, st)
      st.focusLabel = FL.nameOf(M, id)
      // show what the isolated chain holds, unfolded
      if (st.focus.size < 400) for (const i of st.focus) for (const g of M.chainOf[i]) st.collapsed.delete(g)
      st.sel = id
    }
    render(false)
  }

  // ---------- side panel ----------
  let chainSize = 0
  function renderSide() {
    if (!M) return
    if (st.view === 'chain') chainSize = FL.diffChain(M, st).size
    side.innerHTML = `<div id="flMsg" class="hint" role="status"></div>${FL.sideHtml(M, st, { canComment: ctx.canComment(), chainSize: st.view === 'chain' ? chainSize : undefined, shown: L?.rows.length, layoutMs: lastMs })}`
  }
  const msg = (/** @type {string} */ t, err = false) => {
    const m = document.getElementById('flMsg')
    if (!m) return
    m.textContent = t
    m.classList.toggle('err', err)
  }
  side.addEventListener('click', (ev) => {
    const a = /** @type {HTMLElement|null} */ (
      /** @type {Element} */ (ev.target)?.closest('[data-fn],[data-act],[data-restore],[data-untransp],[data-rule]')
    )
    if (!a || !M) return
    if (a.dataset.fn) return focusFn(Number(a.dataset.fn))
    if (a.dataset.restore) {
      st.hidden.delete(a.dataset.restore)
      return render(true)
    }
    if (a.dataset.untransp) {
      st.transp.delete(a.dataset.untransp)
      return render(true)
    }
    if (a.dataset.rule) {
      if (st.rulesOff.has(a.dataset.rule)) st.rulesOff.delete(a.dataset.rule)
      else st.rulesOff.add(a.dataset.rule)
      return render(true)
    }
    void act(/** @type {string} */ (a.dataset.act), a.dataset.t ?? '')
  })
  async function act(/** @type {string} */ what, /** @type {string} */ t) {
    if (!M) return
    if (what === 'toggle') return toggle(t)
    if (what === 'hide') {
      st.hidden.add(t)
      if (st.sel === t || (st.sel?.startsWith('n:') && M.chainOf[Number(st.sel.slice(2))].includes(t))) st.sel = null
      return render(true)
    }
    if (what === 'transp') {
      if (st.transp.has(t)) st.transp.delete(t)
      else st.transp.add(t)
      return render(true)
    }
    if (what === 'restoreAll') {
      st.hidden.clear()
      st.transp.clear()
      return render(true)
    }
    if (what === 'select') return select(t)
    if (what === 'isolate') return isolate(t)
    if (what === 'unisolate') return isolate(null)
    if (what === 'open') return openAt(Number(t))
    if (what === 'comment') {
      const i = Number(t)
      const n = M.N[i]
      if (n.f >= 0 && n.cm) ctx.comment(M.F[n.f].p, n.cm, `${FL.fullName(M, i)}()`)
    }
  }
  async function openAt(/** @type {number} */ i) {
    if (!M) return
    const n = M.N[i]
    if (n.f < 0) return
    const ld = ctx.load()
    msg('Opening…')
    try {
      const res = await ctx.request(
        'mr.openFile',
        { workspaceId: ld?.workspace?.id ?? null, path: M.F[n.f].p, line: n.l, head: ld?.target?.head ?? null },
        { timeoutMs: 20000 }
      )
      msg(res?.opened ? (res.message ?? `Opened ${M.F[n.f].p}.`) : `Could not open the file: ${res?.message ?? 'no answer'}`, !res?.opened)
    } catch (e) {
      msg(`Could not open the file: ${/** @type {any} */ (e)?.message ?? e}`, true)
    }
  }

  // ---------- context menu ----------
  function showMenu(/** @type {string} */ id, /** @type {number} */ x, /** @type {number} */ y) {
    if (!M) return
    let h = `<div class="fl-mh">${esc(FL.nameOf(M, id))}</div>`
    h += `<button data-act="select" data-t="${esc(id)}">Select (callers / callees)</button><button data-act="isolate" data-t="${esc(id)}">Isolate chain</button>`
    if (st.focus) h += '<button data-act="unisolate">Show all (end isolation)</button>'
    const fg = id.startsWith('n:') ? FL.fileG(M, Number(id.slice(2))) : M.groups.get(id)?.kind === 'class' ? M.groups.get(id)?.parent : id
    if (fg && M.groups.has(fg))
      h += `<button data-act="toggle" data-t="${esc(fg)}">${st.collapsed.has(fg) ? 'Expand' : 'Collapse'} ${esc(M.groups.get(fg)?.kind ?? '')}</button>`
    if (id.startsWith('n:') && M.N[Number(id.slice(2))].f >= 0)
      h += `<button data-act="open" data-t="${esc(id.slice(2))}">Open in editor</button>`
    for (const [k, t] of FL.targetsFor(M, id))
      h += `<button data-act="hide" data-t="${esc(t)}">Hide ${esc(k)}${k !== 'function' ? ` ${esc(M.groups.get(t)?.label ?? '')}` : ''}</button>`
    for (const [k, t] of FL.targetsFor(M, id))
      h += `<button data-act="transp" data-t="${esc(t)}">${st.transp.has(t) ? 'Opaque' : 'Transparent'} ${esc(k)}</button>`
    menu.innerHTML = h
    menu.hidden = false
    const host = /** @type {HTMLElement} */ (menu.offsetParent ?? document.body).getBoundingClientRect()
    menu.style.left = `${Math.min(x, window.innerWidth - 240) - host.left}px`
    menu.style.top = `${Math.max(4, Math.min(y, window.innerHeight - menu.offsetHeight - 8)) - host.top}px`
  }
  function hideMenu() {
    menu.hidden = true
  }
  menu.addEventListener('click', (ev) => {
    const b = /** @type {HTMLElement|null} */ (/** @type {Element} */ (ev.target)?.closest('button'))
    if (!b) return
    hideMenu()
    void act(/** @type {string} */ (b.dataset.act), b.dataset.t ?? '')
  })
  document.addEventListener('keydown', (e) => {
    if (!shown || e.key !== 'Escape') return
    const t = /** @type {HTMLElement} */ (e.target)
    if (t?.matches?.('textarea, input')) return
    hideMenu()
    if (st.sel) select(null)
  })

  // ---------- search ----------
  let matches = /** @type {number[]} */ ([])
  let mi = -1
  function applySearch() {
    if (!M) return
    for (const e of vp.querySelectorAll('.fl-match')) e.classList.remove('fl-match')
    matches = FL.searchFlow(M, st.q)
    $('#flQn').textContent = st.q.trim() ? `${matches.length} match${matches.length === 1 ? '' : 'es'}` : ''
    for (const i of matches) {
      const ch = M.chainOf[i]
      const ids = [`n:${i}`, ...ch]
      for (const id of ids) {
        const n = vp.querySelector(`.fl-n[data-id="${CSS.escape(id)}"]`)
        if (n) {
          n.classList.add('fl-match')
          break
        }
      }
    }
  }
  const q = /** @type {HTMLInputElement} */ ($('#flQ'))
  q.addEventListener('input', () => {
    st.q = q.value
    mi = -1
    applySearch()
  })
  q.addEventListener('keydown', (ev) => {
    if (ev.key === 'Enter' && matches.length) {
      mi = (mi + 1) % matches.length
      focusFn(matches[mi])
      applySearch()
    }
  })

  // ---------- toolbar ----------
  const chk = (/** @type {string} */ id) => /** @type {HTMLInputElement} */ ($(id))
  function syncBar() {
    $('#flChain').setAttribute('aria-pressed', String(st.view === 'chain'))
    $('#flAll').setAttribute('aria-pressed', String(st.view === 'all'))
    chk('#flFade').checked = st.fade
    chk('#flFade').disabled = st.view !== 'chain'
    chk('#flTests').checked = st.tests
    chk('#flExts').checked = st.exts
    const d = /** @type {HTMLInputElement} */ ($('#flDepth'))
    d.value = String(Number.isFinite(st.depth) ? st.depth : 9)
    $('#flDepthV').textContent = Number.isFinite(st.depth) ? String(st.depth) : 'all'
    $('#flKinds').innerHTML = FL.KINDS.map(
      (k, i) =>
        `<label class="chk" title="Arrows of this kind"><input type="checkbox" data-k="${i}"${st.kindOn[i] ? ' checked' : ''} /><i class="fl-lg fl-k${i}"></i>${esc(FL.KLABEL[/** @type {'direct'} */ (k)])}</label>`
    ).join('')
  }
  const changed = (keepView = false) => {
    save()
    syncBar()
    render(keepView)
  }
  $('#flChain').onclick = () => {
    st.view = 'chain'
    if (M) FL.initialCollapse(M, st, ctx.collapseAbove())
    changed()
  }
  $('#flAll').onclick = () => {
    st.view = 'all'
    if (M) FL.initialCollapse(M, st, ctx.collapseAbove())
    changed()
  }
  chk('#flFade').onchange = () => {
    st.fade = chk('#flFade').checked
    changed(true)
  }
  chk('#flTests').onchange = () => {
    st.tests = chk('#flTests').checked
    changed(true)
  }
  chk('#flExts').onchange = () => {
    st.exts = chk('#flExts').checked
    changed(true)
  }
  $('#flDepth').oninput = () => {
    const v = Number(/** @type {HTMLInputElement} */ ($('#flDepth')).value)
    st.depth = v >= 9 ? Infinity : v
    $('#flDepthV').textContent = v >= 9 ? 'all' : String(v)
    save()
    if (st.view === 'chain') render(true)
    else applySelection()
  }
  $('#flKinds').addEventListener('change', (ev) => {
    const t = /** @type {HTMLInputElement} */ (ev.target)
    st.kindOn[Number(t.dataset.k)] = t.checked
    changed(true)
  })
  $('#flFit').onclick = () => fit()
  $('#flZin').onclick = () => zoomAt((svg.clientWidth || 800) / 2, (svg.clientHeight || 600) / 2, 1.25)
  $('#flZout').onclick = () => zoomAt((svg.clientWidth || 800) / 2, (svg.clientHeight || 600) / 2, 0.8)
  $('#flCollapse').onclick = () => {
    if (!M) return
    for (const [id, g] of M.groups) if (g.kind === 'file' && id !== 'F:ext') st.collapsed.add(id)
    render(false)
  }
  $('#flExpand').onclick = () => {
    st.collapsed.clear()
    render(false)
  }
  $('#flRebuild').onclick = () => {
    clear()
    void build(true)
  }
  $('#flDocs').onclick = () => {
    const u = ctx.docsUrl()
    if (u) ctx.openExternal(u)
  }
  $('#flLegend').innerHTML = `${FL.legendHtml()}<span id="flStat"></span>`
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
    debug: () => ({ st, M, L, V, fkey, focusFn, isolate, select, render, toggle, act, fitTo })
  }
}
