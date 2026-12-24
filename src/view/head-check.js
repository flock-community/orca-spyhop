// @ts-check
// The checkout behind the request's head (Update checkout), and the timer that notices new commits.
import * as viewLogic from './logic.js'
import { getElement } from './dom.js'
import { host, state } from './panel-state.js'
import { headerHeight, renderNotes, requestWords } from './header.js'
import { load } from './loading.js'
import { confirmModal } from './modal.js'

// ---------- checkout behind the request's head; new commits on it ----------
/** Fast-forwards the checkout to the request's head after asking (only clean and tracking). */
export async function doUpdateCheckout() {
  const checkout = state.load?.checkout
  if (!checkout?.canUpdate || !state.model?.data.mr) return
  const ok = await confirmModal(
    `<b>Update your checkout?</b><p>Runs <code>git merge --ff-only</code> on <code>${viewLogic.escapeHtml(state.load.repo.branch)}</code> in ${viewLogic.escapeHtml(state.load.repo.root)}: ${checkout.behind} commit${checkout.behind > 1 ? 's' : ''} to the ${requestWords().short} head <code>${viewLogic.shortSha(state.load.target.head)}</code>. Only a fast-forward: nothing of yours is changed or lost, and it stops if anything is in the way.</p>`,
    'Fast-forward'
  )
  if (!ok) return
  const answer = await host.orca.plugin
    .request(
      'mr.updateCheckout',
      { workspaceId: state.load?.workspace?.id ?? state.workspaceId, mr: state.model.data.mr.iid },
      { timeoutMs: 60000 }
    )
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  const message = answer?.ok ? answer.message : `Not updated: ${answer?.error?.message}`
  getElement('#notes').insertAdjacentHTML(
    'afterbegin',
    `<div class="note ${answer?.ok && answer.updated ? 'ok-note' : 'err-note'}">${viewLogic.escapeHtml(message)}</div>`
  )
  if (answer?.ok && answer.updated) void load()
}
let headTimer = /** @type {any} */ (null)
let lastHeadCheck = 0
async function headCheckMinutes() {
  try {
    const value = await host.orca?.settings?.get('headCheckMinutes')
    return typeof value === 'number' && value >= 0 ? value : 2
  } catch {
    return 2
  }
}
/** Asks GitLab / GitHub for the request's head; a moved head shows a note, the panel never reloads by itself. */
export async function checkHead() {
  if (document.visibilityState === 'hidden' || !state.load || state.load.target.mode !== 'mr' || !state.model?.data.mr) return
  lastHeadCheck = Date.now()
  const key = state.modelKey
  const answer = await host.orca.plugin
    .request(
      'mr.headCheck',
      { workspaceId: state.load.workspace?.id ?? state.workspaceId, mr: state.model.data.mr.iid },
      { timeoutMs: 30000 }
    )
    .catch(() => null)
  if (!answer?.ok || key !== state.modelKey) return
  const moved = answer.head !== state.load.target.head ? answer.head : null
  if (moved !== state.newHead) {
    state.newHead = moved
    renderNotes()
    headerHeight()
  }
}
/** Starts the timer that checks the request's head every few minutes while the panel is visible. */
export async function startHeadTimer() {
  if (headTimer) clearInterval(headTimer)
  const min = await headCheckMinutes()
  headTimer = min > 0 ? setInterval(() => void checkHead(), min * 60_000) : null
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireHeadCheck() {
  document.addEventListener('visibilitychange', async () => {
    const min = await headCheckMinutes()
    if (document.visibilityState === 'visible' && min > 0 && Date.now() - lastHeadCheck > min * 60_000) void checkHead()
  })
}
