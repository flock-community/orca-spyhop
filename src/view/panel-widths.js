// @ts-check
// Resizable side list and drawer: drag handles, keyboard, stored widths.
import * as resize from './resize.js'
import { getElement } from './dom.js'
import { state, storeSet } from './panel-state.js'
import { applyMapTransform, mapView, svg } from './map.js'

// ---------- resizable lists and drawer ----------
/** Stored widths (px) per panel: { side?, drawer? }. */
export const panelSizes = { widths: /** @type {Record<string, number>} */ ({}) }
const appEl = getElement('#app')
const mainEl = getElement('#main')
const narrow = () => matchMedia('(max-width: 760px)').matches
const totalOf = (/** @type {resize.PanelId} */ id) => (id === 'side' ? appEl.clientWidth : mainEl.clientWidth || appEl.clientWidth)
const widthOf = (/** @type {resize.PanelId} */ id) => resize.effectiveWidth(id, panelSizes.widths[id], totalOf(id))
/** Puts the widths on the page (re-clamped to the current window) and the handles' aria values. */
export function applyWidths() {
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
export function updateOccupy() {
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
    applyMapTransform()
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

/** Wires this part's controls (called once by main.js, in page order). */
export function wirePanelWidths() {
  wireHandle('side', getElement('#sideHandle'))
  wireHandle('drawer', getElement('#panelHandle'))
  window.addEventListener('resize', () => applyWidths())
}
