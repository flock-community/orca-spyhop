// @ts-check
// The header: title, where the review comes from, notes, totals, and the state box (busy, errors with Retry).
import * as viewLogic from './logic.js'
import { getElement } from './dom.js'
import { host, state } from './panel-state.js'
import { load, rememberSource } from './loading.js'
import { doUpdateCheckout } from './head-check.js'

// ---------- header and states ----------
/** Sets the state box's HTML (empty clears it). */
export function setState(/** @type {string} */ html) {
  getElement('#state').innerHTML = html
}
/** Shows a busy state with a spinner and an optional detail line. */
export function busy(/** @type {string} */ text, /** @type {string} */ detail = '') {
  setState(
    `<div class="box"><span class="spinner"></span>${viewLogic.escapeHtml(text)}${detail ? `<div class="hint">${viewLogic.escapeHtml(detail)}</div>` : ''}</div>`
  )
}
/** @param {{code:string,message:string,hint?:string}} err @param {(() => void)|null} [retry] */
export function showError(err, retry = null) {
  const hint = err.hint ?? viewLogic.channelHint(err)
  setState(
    `<div class="box err"><b>${viewLogic.escapeHtml(err.message)}</b>${hint ? `<div>${viewLogic.escapeHtml(hint)}</div>` : ''}<div class="hint">${viewLogic.escapeHtml(err.code)}</div>${retry ? '<div class="retry-row"><button class="small primary" id="retryBtn">Retry</button></div>' : ''}</div>`
  )
  if (retry) getElement('#retryBtn').onclick = retry
}
/** GitLab or GitHub for what is shown (or the picked workspace before it loads). */
export function provider() {
  return (
    state.model?.data.mr?.provider ??
    state.load?.remote?.provider ??
    state.workspaces.find((/** @type {any} */ workspace) => workspace.id === state.workspaceId)?.provider ??
    null
  )
}
/** Words for the current provider (MR or PR, GitLab or GitHub, …). */
export const requestWords = () => viewLogic.hostWords(provider())
/** Publishes the header's height as --header-h for the layout below it. */
export function headerHeight() {
  document.documentElement.style.setProperty('--header-h', `${getElement('#top').offsetHeight}px`)
}
/** Shows the source controls for the current mode and request number. */
export function syncSourceControls() {
  ;/** @type {HTMLSelectElement} */ (getElement('#mode')).value = state.mode
  const numberInput = /** @type {HTMLInputElement} */ (getElement('#mrNum'))
  numberInput.hidden = state.mode !== 'mr'
  if (state.mode === 'mr' && state.requestNumber) numberInput.value = String(state.requestNumber)
}
/** Shows where the review comes from: workspace, branch, request, SHAs, compiler, fetch and build time. */
export function renderWhere() {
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
/** Shows the load's notes: fetch problems, the checkout behind the head, new commits, other open requests. */
export function renderNotes() {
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
        state.requestNumber = Number(/** @type {HTMLElement} */ (link).dataset.mr)
        syncSourceControls()
        void rememberSource()
        void load()
      }
    })
}
/** Shows the title (the request with a link, or the branch comparison) and the totals. */
export function renderTitle() {
  const data = state.model?.data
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
