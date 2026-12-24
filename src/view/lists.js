// @ts-check
// The side lists: review order, symbols, status and change-kind filters, and the selected entry.
import * as viewLogic from './logic.js'
import * as resize from './resize.js'
import * as tagView from './tags.js'
import { getElement } from './dom.js'
import { state, storeSet } from './panel-state.js'
import { headerHeight } from './header.js'
import { applyMapTransform, focusNode, mapView, render, select, svg } from './map.js'
import { applyWidths } from './panel-widths.js'
import { drawDetail, openFile, openSymbol } from './drawer.js'

// ---------- side lists ----------
/** Draws the status filter checkboxes with their counts. */
export function renderStatusFilters() {
  if (!state.model) return
  const files = state.model.files
  const bulkState = state.filters.statuses.size === viewLogic.STATUSES.length ? 'all' : state.filters.statuses.size === 0 ? 'none' : 'mixed'
  getElement('#statusFilters').innerHTML =
    tagView.bulkHtml(bulkState, 'status') +
    viewLogic.STATUSES.map(
      (status) =>
        `<label class="chk"><input type="checkbox" data-st="${status}" ${state.filters.statuses.has(status) ? 'checked' : ''} /> <span class="st-${status}">■</span> ${status} (${files.filter((/** @type {any} */ file) => file.status === status).length})</label>`
    ).join('')
  const changed = () => {
    void storeSet('statusFilter', [...state.filters.statuses])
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
        if (box.checked) state.filters.statuses.add(status)
        else state.filters.statuses.delete(status)
        changed()
      }
    })
  getElement('#statusFilters')
    .querySelectorAll('[data-bulk]')
    .forEach((button) => {
      ;/** @type {HTMLElement} */ (button).onclick = () => {
        state.filters.statuses = new Set(/** @type {HTMLElement} */ (button).dataset.bulk === 'all' ? viewLogic.STATUSES : [])
        changed()
      }
    })
}
/** Draws the change-kind filter table with its counts. */
export function renderTagFilters() {
  if (!state.model) return
  getElement('#tagFilters').innerHTML = tagView.tagFilterHtml(
    tagView.tagCounts(state.model.files.map((/** @type {any} */ file) => file.tagsEff)),
    {
      only: state.filters.tagOnly,
      hide: state.filters.tagHide
    }
  )
  getElement('#tagFilters')
    .querySelectorAll('[data-tagmode]')
    .forEach((button) => {
      ;/** @type {HTMLElement} */ (button).onclick = () => {
        const id = /** @type {string} */ (/** @type {HTMLElement} */ (button).dataset.tagid)
        const mode = /** @type {HTMLElement} */ (button).dataset.tagmode
        state.filters.tagOnly.delete(id)
        state.filters.tagHide.delete(id)
        if (mode === 'only') state.filters.tagOnly.add(id)
        if (mode === 'hide') state.filters.tagHide.add(id)
        tagFilterChanged()
      }
    })
  getElement('#tagFilters')
    .querySelectorAll('[data-bulk]')
    .forEach((button) => {
      ;/** @type {HTMLElement} */ (button).onclick = () => {
        state.filters.tagOnly.clear()
        state.filters.tagHide.clear()
        if (/** @type {HTMLElement} */ (button).dataset.bulk === 'none')
          for (const tagId of tagView.FILTER_IDS) state.filters.tagHide.add(tagId)
        tagFilterChanged()
      }
    })
}
/** One place for the map, the lists and the diff folding to follow a tag filter change. */
function tagFilterChanged() {
  void storeSet('tagFilter', { only: [...state.filters.tagOnly], hide: [...state.filters.tagHide] })
  renderTagFilters()
  renderLists()
  render()
  drawDetail()
}
/** Recomputes the tags with the AI's logic reasons of the current risk result. */
export function refreshTags() {
  if (!state.model) return
  for (const file of state.model.files) file.tagsEff = tagView.effectiveTags(file, state.riskMap.get(file.path))
  renderTagFilters()
}
/** Draws the review order and symbol lists and marks the selection. */
export function renderLists() {
  if (!state.model) return
  getElement('#order').innerHTML = viewLogic.orderHtml(state.model, state.filters)
  getElement('#symList').innerHTML = viewLogic.symbolListHtml(state.model, state.filters)
  markListSelection(false)
}
/** The selected file in every list: highlighted, aria-selected / aria-current, and scrolled into view. */
export function markListSelection(/** @type {boolean} */ scroll) {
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
/** Opens or closes the side lists. */
export function setSide(/** @type {boolean} */ open) {
  const before = svg.getBoundingClientRect().left
  getElement('#app').classList.toggle('side-closed', !open)
  headerHeight()
  applyWidths()
  // the map area moved: shift the drawing back so it stays where it was on screen
  const delta = svg.getBoundingClientRect().left - before
  if (delta) {
    mapView.panX = resize.keepView(mapView.panX, delta)
    applyMapTransform()
  }
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireLists() {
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
      state.filters[filterName] = /** @type {HTMLInputElement} */ (event.target).checked
      renderLists()
      render()
    }
  }
  getElement('#q').oninput = (event) => {
    state.filters.query = /** @type {HTMLInputElement} */ (event.target).value.trim().toLowerCase()
    renderLists()
    render()
  }
  getElement('#sideBtn').onclick = () => setSide(getElement('#app').classList.contains('side-closed'))
}
