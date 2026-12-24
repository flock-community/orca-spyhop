// @ts-check
// The Risks tab: the AI risk analysis (only on request), its progress and results.
import * as viewLogic from './logic.js'
import * as reviewView from './review.js'
import { getElement } from './dom.js'
import { host, state } from './panel-state.js'
import { requestWords } from './header.js'
import { markListSelection, refreshTags, renderLists } from './lists.js'
import { focusNode, render, select } from './map.js'
import { drawDetail, openFile } from './drawer.js'
import { confirmModal } from './modal.js'

// ---------- AI risk analysis (only on request) ----------
function applyRisk(/** @type {any} */ result) {
  state.risk = result
  state.riskMap = reviewView.riskByPath(result)
  refreshTags()
  updateRiskFilter()
  getElement('#legend').innerHTML = viewLogic.legendHtml(!!result)
}
/** Applies the "only high / medium risk" filter to the map. */
export function updateRiskFilter() {
  state.filters.riskOnly =
    state.onlyRisk && state.risk
      ? new Set([...state.riskMap.values()].filter((fileRisk) => fileRisk.risk !== 'low').map((fileRisk) => fileRisk.path))
      : null
}
/** Reads the cached risk result, a running analysis and its plan. */
export async function loadRisk() {
  if (!state.modelKey) return
  const key = state.modelKey
  const answer = await host.orca.plugin
    .request('mr.risk.get', { key, workspaceId: state.load?.workspace?.id }, { timeoutMs: 30000 })
    .catch(() => null)
  if (key !== state.modelKey || !answer?.ok) return
  state.riskPlan = answer.plan
  state.riskRunning = answer.running
  state.riskError = answer.error
  applyRisk(answer.result)
  renderRisk(answer)
  render()
  drawDetail()
}
/** Draws the Risks tab: the confirmation text, progress, the summary and the files with their findings. */
export function renderRisk(/** @type {any} */ info) {
  const result = state.risk
  const run = state.riskRunning
  ;/** @type {HTMLButtonElement} */ (getElement('#riskRun')).disabled = !state.model || !!run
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
  getElement('#riskList').innerHTML = state.model && result ? reviewView.riskListHtml(state.model, result) : ''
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
  if (!state.modelKey || !state.model) return
  const info = await host.orca.plugin
    .request('mr.risk.get', { key: state.modelKey, workspaceId: state.load?.workspace?.id }, { timeoutMs: 30000 })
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
    .request('mr.risk.run', { key: state.modelKey, workspaceId: state.load?.workspace?.id, force: true }, { timeoutMs: 30000 })
    .catch((/** @type {any} */ error) => ({ ok: false, error: { code: error.code ?? 'failed', message: error.message } }))
  if (!answer?.ok) {
    state.riskRunning = null
    state.riskError = answer?.error
    renderRisk(info)
  }
}
/** Follows a running risk analysis (mr.risk.progress). */
export function onRiskProgress(/** @type {any} */ progress) {
  if (progress?.key !== state.modelKey) return
  if (progress.state === 'running') {
    state.riskRunning = { stage: progress.stage, done: progress.done, total: progress.total }
    renderRisk(null)
  } else {
    state.riskRunning = null
    if (progress.error) state.riskError = progress.error
    void loadRisk()
  }
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireRiskPanel() {
  getElement('#riskRun').onclick = () => void runRisk()
  getElement('#riskCancel').onclick = () => {
    if (!state.modelKey) return
    getElement('#riskCancel').setAttribute('disabled', '')
    void host.orca.plugin
      .request('mr.risk.cancel', { key: state.modelKey }, { timeoutMs: 30000 })
      .finally(() => getElement('#riskCancel').removeAttribute('disabled'))
  }
  getElement('#onlyRisk').onchange = (event) => {
    state.onlyRisk = /** @type {HTMLInputElement} */ (event.target).checked
    updateRiskFilter()
    renderLists()
    render()
  }
}
