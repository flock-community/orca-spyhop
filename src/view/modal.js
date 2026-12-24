// @ts-check
// A modal confirmation (publish, resolve, risk analysis, update checkout).
import { getElement } from './dom.js'

// ---------- modal confirmation ----------
/** @returns {Promise<boolean>} */
export function confirmModal(/** @type {string} */ html, /** @type {string} */ ok, danger = false) {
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
