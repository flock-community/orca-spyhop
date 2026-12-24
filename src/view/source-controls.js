// @ts-check
// The source controls: the branch's MR / PR, a typed number, or the branch comparison.
import { getElement } from './dom.js'
import { state } from './panel-state.js'
import { headerHeight, provider, showError, syncSourceControls } from './header.js'
import { load, rememberSource } from './loading.js'
import { refreshWorkspaces } from './workspace-picker.js'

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
  state.requestNumber = requestNumber
  void rememberSource()
  void load()
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireSourceControls() {
  // ---------- source controls ----------
  getElement('#mode').onchange = (event) => {
    state.mode = /** @type {HTMLSelectElement} */ (event.target).value
    syncSourceControls()
    headerHeight()
    if (state.mode === 'mr') {
      ;/** @type {HTMLInputElement} */ (getElement('#mrNum')).focus()
      if (!state.requestNumber) return
    }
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
}
