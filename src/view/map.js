// @ts-check
// The map: layer columns, file cards, edges (SVG), the sticky selection with its neighbours, zoom and pan.
import * as viewLogic from './logic.js'
import * as reviewView from './review.js'
import * as tagView from './tags.js'
import { getElement, svgElement } from './dom.js'
import { state } from './panel-state.js'
import { markListSelection, renderLists } from './lists.js'
import { openFile, openSymbol } from './drawer.js'

// ---------- map ----------
export const svg = /** @type {SVGSVGElement} */ (/** @type {unknown} */ (getElement('#graph')))
const viewportGroup = getElement('#vp')
const boxLayer = getElement('#gBoxes')
const edgeLayer = getElement('#gEdges')
const nodeLayer = getElement('#gNodes')
/** " · API 2 · LOGIC 5" for the visible files of a column. */
function groupTags(/** @type {string} */ cat) {
  if (!state.model) return ''
  const files = state.model.files.filter((/** @type {any} */ file) => file.category === cat && viewLogic.visible(file, state.filters))
  const counts = tagView.tagCounts(files.map((/** @type {any} */ file) => file.tagsEff))
  return ['api', 'logic', 'formatting']
    .filter((tagId) => counts[tagId])
    .map((tagId) => ` · ${tagView.TAG_LABEL[tagId]} ${counts[tagId]}`)
    .join('')
}
/** Draws the map: group and project boxes, file cards with their symbols, pills and badges, and the edges. */
export function render() {
  if (!state.model) return
  const model = state.model
  state.layout = viewLogic.computeLayout(model, state.filters, state.collapsed)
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
      if (state.collapsed.has(box.id)) state.collapsed.delete(box.id)
      else state.collapsed.add(box.id)
      render()
    })
    if (box.collapsed && box.kind === 'g')
      svgElement('text', { x: box.x + 10, y: box.y + 40, class: 'n-sub' }, group).textContent = 'collapsed — click the title to expand'
  }
  const maxLines = Math.max(...model.files.map((/** @type {any} */ file) => file.add + file.del), 1)
  for (const node of model.all) {
    const rect = state.layout.positions.get(node.id)
    if (!rect) continue
    const fileRisk = node.status !== 'unchanged' ? state.riskMap.get(node.path) : null
    const risk = fileRisk && fileRisk.risk !== 'low' ? fileRisk.risk : null
    const group = svgElement(
      'g',
      {
        class: `node ${node.status === 'unchanged' ? 'unchanged' : ''} ${state.selected === node.id ? 'sel' : ''} ${viewLogic.matches(node, state.filters) ? 'match' : ''} ${risk ? `risk-${risk}` : ''}`,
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
      (state.threadCounts.get(node.id) ? 34 : 0)
    const subMax = Math.max(12, Math.floor((rect.w - 24 - pillW) / 5.4))
    svgElement('text', { x: rect.x + 12, y: rect.y + 28, class: 'n-sub' }, group).textContent =
      node.status === 'renamed'
        ? viewLogic.truncate(`from ${node.oldPath}`, subMax)
        : viewLogic.truncate(
            node.status === 'unchanged' && node.names?.length ? 'uses: ' + node.names.join(', ') : '…' + dir.slice(-(subMax - 1)),
            subMax
          )
    const commentCounts = state.threadCounts.get(node.id)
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
        svgElement('rect', { x: right - width, y: rect.y + 20, width, height: 11, rx: 5.5 }, pill)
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
    if (state.filters.showSyms) {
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
  state.edges = viewLogic.edgePaths(model, state.layout, state.filters)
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
export function selectionEvent(event) {
  const next = reviewView.nextSelection(state.selected, event)
  if (next === state.selected) return
  state.selected = next
  applyFocus()
  renderLists()
  markListSelection(true)
}
/** Selects a node (sticky: it stays highlighted with its neighbours). */
export const select = (/** @type {string} */ id) => selectionEvent({ type: 'node', id })
/** Shows which file is selected in the map, above the drawer. */
export function renderSelNote() {
  const node = state.selected ? state.model?.byId.get(state.selected) : null
  const shown = state.detail?.fileId
  getElement('#pSel').innerHTML = node
    ? `Selected in the map: <b>${viewLogic.escapeHtml(viewLogic.baseName(node.path))}</b>${state.detail?.symbolName && shown === node.id ? ` · symbol <code>${viewLogic.escapeHtml(state.detail.symbolName)}</code>` : ''}${shown && shown !== node.id ? ' <span class="hint">(this drawer shows another file)</span>' : ''}${!state.layout?.positions.has(node.id) ? ' <span class="hint">(inside a collapsed group, which is highlighted)</span>' : ''}`
    : shown
      ? '<span class="hint">Nothing selected in the map (click a node to select it).</span>'
      : ''
}
// ---------- zoom / pan ----------
/** The map's transform: scale and translation (px). */
export const mapView = { zoom: 1, panX: 20, panY: 50 }
let moved = false
/** Applies the map's zoom and pan to the SVG. */
export const applyMapTransform = () =>
  viewportGroup.setAttribute('transform', `translate(${mapView.panX},${mapView.panY}) scale(${mapView.zoom})`)
const clampZoom = (/** @type {number} */ value) => Math.min(4, Math.max(0.05, value))
function zoomAt(/** @type {number} */ pointX, /** @type {number} */ pointY, /** @type {number} */ factor) {
  const nextZoom = clampZoom(mapView.zoom * factor)
  mapView.panX = pointX - (pointX - mapView.panX) * (nextZoom / mapView.zoom)
  mapView.panY = pointY - (pointY - mapView.panY) * (nextZoom / mapView.zoom)
  mapView.zoom = nextZoom
  applyMapTransform()
}
/** @type {{x:number,y:number,tx:number,ty:number,id:number}|null} */
let drag = null
const endDrag = () => {
  drag = null
  svg.classList.remove('dragging')
  setTimeout(() => (moved = false), 0)
}
const zoomBy = (/** @type {number} */ factor) => {
  const rect = svg.getBoundingClientRect()
  zoomAt(rect.width / 2, rect.height / 2, factor)
}
/** Fits the map to the panel. */
export function fit() {
  const bounds = /** @type {SVGGraphicsElement} */ (/** @type {unknown} */ (viewportGroup)).getBBox()
  const rect = svg.getBoundingClientRect()
  if (!bounds.width || !rect.width) return
  const top = 44
  const bottom = getElement('#legend').offsetHeight + 16
  mapView.zoom = clampZoom(Math.min(1.2, Math.min((rect.width - 24) / bounds.width, (rect.height - top - bottom) / bounds.height)))
  mapView.panX = 12 - bounds.x * mapView.zoom + Math.max(0, (rect.width - 24 - bounds.width * mapView.zoom) / 2)
  mapView.panY = top - bounds.y * mapView.zoom
  applyMapTransform()
}
/** Pans the map to a node and opens its collapsed group. */
export function focusNode(/** @type {string} */ id) {
  const node = state.model?.byId.get(id)
  if (node) {
    state.collapsed.delete(`g:${node.category}`)
    state.collapsed.delete(`p:${node.category}:${node.project}`)
    render()
  }
  const rect = state.layout?.positions.get(id)
  if (!rect) return
  const svgRect = svg.getBoundingClientRect()
  const panel = getElement('#panel')
  const panelW = panel.classList.contains('open') && panel.offsetWidth < svgRect.width * 0.9 ? panel.offsetWidth : 0
  mapView.zoom = Math.max(mapView.zoom, 0.8)
  mapView.panX = (svgRect.width - panelW) / 2 - (rect.x + rect.w / 2) * mapView.zoom
  mapView.panY = svgRect.height / 2 - (rect.y + 17) * mapView.zoom
  applyMapTransform()
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireMap() {
  getElement('#legend').innerHTML = viewLogic.legendHtml()
  svg.addEventListener(
    'wheel',
    (event) => {
      event.preventDefault()
      const rect = svg.getBoundingClientRect()
      zoomAt(event.clientX - rect.left, event.clientY - rect.top, Math.exp(-event.deltaY * (event.ctrlKey ? 0.01 : 0.0015)))
    },
    { passive: false }
  )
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
      applyMapTransform()
    }
  })
  svg.addEventListener('click', (event) => {
    const target = /** @type {Element} */ (event.target)
    if (target.closest('.node') || target.closest('.g-title') || target.closest('.p-title')) return
    selectionEvent({ type: 'background', moved })
  })
  window.addEventListener('pointerup', endDrag)
  window.addEventListener('pointercancel', endDrag)
  getElement('#zin').onclick = () => zoomBy(1.25)
  getElement('#zout').onclick = () => zoomBy(0.8)
  getElement('#fit').onclick = fit
  getElement('#expandAll').onclick = () => {
    state.collapsed.clear()
    render()
  }
  getElement('#collapseAll').onclick = () => {
    for (const box of state.layout?.boxes ?? []) if (box.kind === 'g') state.collapsed.add(box.id)
    render()
  }
}
