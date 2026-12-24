// @ts-check
// The workspace picker: Git workspaces with their open MR / PR, search, pin, following the focused workspace.
import * as viewLogic from './logic.js'
import { getElement } from './dom.js'
import { host, state, storeGet, storeSet } from './panel-state.js'
import { busy, renderWhere, setState, showError, syncSourceControls } from './header.js'
import { load, restoreSource } from './loading.js'

// ---------- workspace picker ----------
/** Why the workspace list could not be read (not "0 workspaces"). */
export const workspaceList = { error: /** @type {{code:string,message:string}|null} */ (null) }
/** Reads the Git workspaces (and, with `withMrs`, their open requests) and redraws the picker. */
export async function refreshWorkspaces(/** @type {boolean} */ withMrs, refresh = false) {
  try {
    const answer = await host.orca.plugin.request('mr.workspaces', { withMrs, refresh }, { timeoutMs: withMrs ? 60000 : 20000 })
    if (!answer || !Array.isArray(answer.workspaces))
      throw Object.assign(new Error('The plugin worker gave no workspace list.'), { code: 'bad_answer' })
    state.workspaces = answer.workspaces
    if (answer.focusedId) state.focusedId = answer.focusedId
    state.mrsKnown = answer.mrsKnown
    state.mrFailed = answer.mrFailed ?? []
    workspaceList.error = null
  } catch (error) {
    const err = /** @type {any} */ (error)
    if (withMrs && state.workspaces.length)
      state.mrFailed = [String(err?.message ?? error)] // the list is there; only the MR lookup failed
    else {
      workspaceList.error = { code: err?.code ?? 'failed', message: `Could not read the workspace list: ${err?.message ?? error}` }
      if (!state.load) showError(workspaceList.error, retryStart)
    }
  }
  renderPicker()
}
/** Retry after a failed start: the workspace list again, then the review. */
export async function retryStart() {
  busy('Retrying…')
  await refreshWorkspaces(false, true)
  if (workspaceList.error) return
  await refreshWorkspaces(true, true)
  if (state.workspaceId) void load({})
  else {
    const id = viewLogic.chooseWorkspace(state.workspaces, {
      picked: host.surface === 'panel' ? await storeGet('pickedWorkspace', null) : host.fixed ? { id: host.fixed.workspaceId } : null,
      focusedId: state.focusedId
    })
    if (id) void selectWorkspace(id, false)
    else setState('')
  }
}
function currentWs() {
  return state.workspaces.find((/** @type {any} */ workspace) => workspace.id === state.workspaceId) ?? null
}
function renderPicker() {
  const workspace = currentWs()
  getElement('#wsLabel').textContent = workspace
    ? viewLogic.workspaceLabel(workspace)
    : state.workspaces.length
      ? 'Pick a workspace'
      : workspaceList.error
        ? 'Workspace list unavailable (see the message)'
        : 'Finding workspaces…'
  getElement('#wsBtn').title = workspace ? `${workspace.path}\nClick to pick another workspace` : 'Pick the workspace to review'
  if (!getElement('#wsMenu').hidden) renderMenu()
}
function renderMenu() {
  getElement('#wsList').innerHTML = viewLogic.workspaceMenuHtml(
    state.workspaces,
    /** @type {HTMLInputElement} */ (getElement('#wsQ')).value,
    state.workspaceId,
    state.focusedId
  )
  const count = state.workspaces.length
  getElement('#wsFoot').textContent = workspaceList.error
    ? `${workspaceList.error.message} ${viewLogic.channelHint(workspaceList.error)}`
    : `${count} Git workspace${count === 1 ? '' : 's'}${state.mrsKnown ? '' : ' · looking up MRs and PRs…'}${state.mrFailed.length ? ` · MR / PR lookup failed: ${state.mrFailed.join(', ')}` : ''}`
}
function setMenu(/** @type {boolean} */ open) {
  getElement('#wsMenu').hidden = !open
  getElement('#wsBtn').setAttribute('aria-expanded', String(open))
  if (open) {
    renderMenu()
    const searchInput = /** @type {HTMLInputElement} */ (getElement('#wsQ'))
    searchInput.focus()
    searchInput.select()
  }
}
/** Shows whether the panel follows the focused workspace or is pinned to one. */
export function renderPin() {
  const button = getElement('#pinBtn')
  button.setAttribute('aria-pressed', String(state.pinned))
  button.title = state.pinned
    ? 'Pinned: stays on this workspace. Click to follow the focused Git workspace again.'
    : 'Following the focused workspace (Git workspaces only; bot chats and plain folders are ignored). Click to pin this one.'
}
/** Shows a workspace; `save` remembers it as the picked one (the default next time). */
export async function selectWorkspace(/** @type {string} */ id, /** @type {boolean} */ save) {
  const workspace = state.workspaces.find((/** @type {any} */ candidate) => candidate.id === id)
  if (!workspace) return
  if (save && host.surface === 'panel') void storeSet('pickedWorkspace', { id: workspace.id, path: workspace.path })
  const changed = id !== state.workspaceId
  state.workspaceId = id
  state.workspaceName = workspace.name
  renderPicker()
  if (!changed && state.load) return
  state.load = null
  renderWhere()
  await restoreSource()
  // an editor tab / popped-out window shows the MR it was opened for
  if (host.fixed && host.fixed.workspaceId === id && host.fixed.mode !== 'auto') {
    state.mode = host.fixed.mode
    state.requestNumber = host.fixed.mr
    syncSourceControls()
  }
  await load()
}
/** Focus moved in Orca. Follow it only when unpinned and the new workspace is a Git workspace. */
export async function onFocus(/** @type {string|null} */ rawId) {
  if (rawId === state.lastFocusRaw) return // terminals opened or renamed in the same workspace
  const first = state.lastFocusRaw === undefined
  state.lastFocusRaw = rawId
  if (!rawId) return
  const match = (/** @type {any[]} */ list) =>
    list.find((candidate) => candidate.id === rawId || rawId.endsWith(`::${candidate.path}`) || candidate.id.endsWith(`::${rawId}`))
  let workspace = match(state.workspaces)
  if (!workspace && !first && state.workspaces.length) {
    await refreshWorkspaces(state.mrsKnown, true) // maybe a workspace created since the list was read
    workspace = match(state.workspaces)
  }
  if (!workspace) return // a bot chat, a plain folder or another host: never switch to it
  state.focusedId = workspace.id
  renderPicker()
  if (first || state.pinned || workspace.id === state.workspaceId) return // the opening default is chooseWorkspace's
  void selectWorkspace(workspace.id, false)
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireWorkspacePicker() {
  getElement('#wsBtn').onclick = () => setMenu(getElement('#wsMenu').hidden === true)
  getElement('#wsQ').oninput = renderMenu
  getElement('#wsQ').onkeydown = (event) => {
    if (event.key === 'Escape') setMenu(false)
    if (event.key === 'Enter') /** @type {HTMLElement|null} */ (getElement('#wsList').querySelector('[data-ws]'))?.click()
  }
  getElement('#wsList').onclick = (event) => {
    const button = /** @type {HTMLElement|null} */ (/** @type {HTMLElement} */ (event.target).closest('[data-ws]'))
    if (!button?.dataset.ws) return
    setMenu(false)
    void selectWorkspace(button.dataset.ws, true)
  }
  getElement('#wsRefresh').onclick = () => void refreshWorkspaces(true, true)
  document.addEventListener('mousedown', (event) => {
    const target = /** @type {HTMLElement} */ (event.target)
    if (!getElement('#wsMenu').hidden && !target.closest('#wsMenu') && !target.closest('#wsBtn')) setMenu(false)
  })
  getElement('#pinBtn').onclick = () => {
    state.pinned = !state.pinned
    renderPin()
    void storeSet('pinned', state.pinned)
    if (!state.pinned && state.focusedId && state.focusedId !== state.workspaceId) void selectWorkspace(state.focusedId, false)
  }
}
