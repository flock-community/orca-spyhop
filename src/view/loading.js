// @ts-check
// Loading a review: mr.load, the model in chunks, and showing it (map, lists, drawer, review, risk).
import * as viewLogic from './logic.js'
import { getElement } from './dom.js'
import { host, state, storeGet, storeSet } from './panel-state.js'
import {
  busy,
  headerHeight,
  provider,
  renderNotes,
  renderTitle,
  renderWhere,
  requestWords,
  setState,
  showError,
  syncSourceControls
} from './header.js'
import { renderLists, renderStatusFilters, renderTagFilters } from './lists.js'
import { fit, render } from './map.js'
import { closeDetail } from './drawer.js'
import { loadReview, renderReview } from './review-panel.js'
import { loadRisk, renderRisk, updateRiskFilter } from './risk-panel.js'
import { retryStart, workspaceList } from './workspace-picker.js'
import { startHeadTimer } from './head-check.js'
import { mainViewState } from './surfaces.js'

// ---------- loading ----------
/** Remembers the workspace's source (mode and request number) in the plugin's storage. */
export async function rememberSource() {
  if (!state.workspaceId) return
  const map = (await storeGet('sourceByWorkspace', {})) || {}
  if (state.mode === 'auto') delete map[state.workspaceId]
  else map[state.workspaceId] = { mode: state.mode, mr: state.requestNumber }
  await storeSet('sourceByWorkspace', map)
}
/** Restores the workspace's last source. */
export async function restoreSource() {
  const map = (await storeGet('sourceByWorkspace', {})) || {}
  const saved = state.workspaceId ? map[state.workspaceId] : null
  state.mode = saved?.mode ?? 'auto'
  state.requestNumber = saved?.mr ?? null
  syncSourceControls()
}
/** @param {{force?: boolean}} [options] */
export async function load(options = {}) {
  if (!host.orca) return
  if (!state.workspaceId) {
    if (workspaceList.error) showError(workspaceList.error, retryStart)
    else showError({ code: 'no_workspace', message: 'Pick a workspace to review.', hint: 'Use the workspace picker at the top.' })
    return
  }
  const loadSeq = ++state.loadSeq
  busy(
    state.mode === 'mr'
      ? `Loading ${requestWords().short} ${viewLogic.requestRef(provider(), state.requestNumber)}…`
      : provider()
        ? `Finding the ${requestWords().request}…`
        : 'Finding the merge or pull request…'
  )
  getElement('#refreshBtn').setAttribute('disabled', '')
  try {
    const input = {
      workspaceId: state.workspaceId,
      mode: state.mode,
      mr: state.mode === 'mr' ? state.requestNumber : null,
      force: !!options.force
    }
    const answer = await host.orca.plugin.request('mr.load', input, { timeoutMs: 120000 })
    if (loadSeq !== state.loadSeq) return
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
    if (answer.key === state.modelKey && state.model && !options.force) {
      setState('')
      headerHeight()
      return // same head SHA: keep zoom, filters and the open drawer
    }
    busy('Receiving the model…', `${Math.round(answer.size / 1024)} KB in ${answer.chunks} part${answer.chunks > 1 ? 's' : ''}`)
    let text = ''
    for (let i = 0; i < answer.chunks; i++) {
      const part = await host.orca.plugin.request('mr.chunk', { key: answer.key, index: i }, { timeoutMs: 60000 })
      if (loadSeq !== state.loadSeq) return
      if (part?.error) throw Object.assign(new Error(part.error.message), { code: part.error.code })
      text += part.data
    }
    showModel(JSON.parse(text), answer.key)
  } catch (error) {
    if (loadSeq !== state.loadSeq) return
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
    if (loadSeq === state.loadSeq) getElement('#refreshBtn').removeAttribute('disabled')
    headerHeight()
  }
}
function clearMap() {
  state.model = null
  state.modelKey = null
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
  state.model = viewLogic.prepare(data)
  state.modelKey = key
  state.collapsed.clear()
  state.selected = null
  closeDetail()
  setState(data.files.length ? '' : '<div class="box"><b>No changes.</b>The diff between base and head is empty.</div>')
  renderTitle()
  renderStatusFilters()
  state.showHunks.clear()
  renderTagFilters()
  getElement('#stats').innerHTML = viewLogic.statsHtml(state.model)
  getElement('#layoutRules').innerHTML = viewLogic.layoutRulesHtml(data)
  getElement('#orderHint').textContent = viewLogic.orderHint(data)
  getElement('#unclassified').innerHTML = viewLogic.unclassifiedHtml(data)
  getElement('#unresolved').innerHTML = viewLogic.unresolvedHtml(data)
  state.review = null
  state.reviewError = null
  state.threadCounts = new Map()
  state.composer = null
  state.lineSelection = null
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
