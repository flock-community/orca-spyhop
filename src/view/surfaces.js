// @ts-check
// Other surfaces (editor tab, pop-out window) and the main view: the map, or Flow (alpha).
import * as viewLogic from './logic.js'
import { createFlow } from './flow.js'
import { getElement } from './dom.js'
import { host, state, storeGet, storeSet } from './panel-state.js'
import { headerHeight } from './header.js'
import { flowComment } from './drawer.js'

// ---------- other surfaces: editor tab, pop-out window ----------

/** Shows the Tab and Pop out buttons and the Flow tab as this build and surface offer them. */
export async function renderSurfaceButtons() {
  const info = await host.orca.plugin.request('mr.surfaces', null, { timeoutMs: 10000 }).catch(() => null)
  getElement('#popBtn').hidden = host.surface === 'popout' || !info?.popout
  getElement('#tabBtn').hidden = host.surface === 'tab' || !info?.editorTab
  mainViewState.flowInfo = {
    enabled: info?.flow !== false,
    docs: typeof info?.flowDocs === 'string' ? info.flowDocs : null,
    collapseAbove: Number(info?.flowCollapseAbove) || 250
  }
  getElement('#vFlow').hidden = !mainViewState.flowInfo.enabled
  if (!mainViewState.flowInfo.enabled && mainViewState.view === 'flow') setMainView('map', false)
  else if (mainViewState.flowInfo.enabled && mainViewState.view !== (await storeGet('mainView', 'map')))
    setMainView((await storeGet('mainView', 'map')) === 'flow' ? 'flow' : 'map', false)
}
// ---------- the main view: the map, or Flow (alpha) ----------
/** The main view (map or Flow), what this build offers for Flow, and the Flow tab once created. */
export const mainViewState = {
  view: 'map',
  /** @type {{enabled: boolean, docs: string|null, collapseAbove: number}} */
  flowInfo: { enabled: true, docs: null, collapseAbove: 250 },
  /** @type {ReturnType<typeof createFlow>|null} */
  flow: null
}
/** Switches between the map and Flow (alpha), creating the Flow tab the first time. */
export function setMainView(/** @type {string} */ view, save = true) {
  mainViewState.view = view === 'flow' && mainViewState.flowInfo.enabled ? 'flow' : 'map'
  getElement('#vMap').setAttribute('aria-pressed', String(mainViewState.view === 'map'))
  getElement('#vFlow').setAttribute('aria-pressed', String(mainViewState.view === 'flow'))
  getElement('#flow').hidden = mainViewState.view !== 'flow'
  getElement('#main').classList.toggle('flow-on', mainViewState.view === 'flow')
  if (mainViewState.view === 'flow') {
    if (!mainViewState.flow)
      mainViewState.flow = createFlow({
        request: (name, input, options) => host.orca.plugin.request(name, input, options),
        on: (event, listener) => {
          try {
            host.orca.plugin.on(event, listener)
          } catch {
            // no events: the tab asks again when shown
          }
        },
        storeGet,
        storeSet,
        modelKey: () => state.modelKey,
        load: () => state.load,
        canComment: () => !!state.model?.data.mr,
        comment: flowComment,
        openExternal: (url) => {
          if (host.orca?.shell?.openExternal) void host.orca.shell.openExternal(url).catch(() => {})
        },
        docsUrl: () => mainViewState.flowInfo.docs,
        collapseAbove: () => mainViewState.flowInfo.collapseAbove
      })
    mainViewState.flow.show()
  } else mainViewState.flow?.hide()
  if (save) void storeSet('mainView', mainViewState.view)
}
/** The Orca theme as it is now, for the browser window (which has no Orca tokens). */
function captureTheme() {
  const computedStyle = getComputedStyle(document.documentElement)
  /** @type {Record<string, string>} */
  const tokens = {}
  for (const token of viewLogic.ORCA_TOKENS) {
    const value = computedStyle.getPropertyValue(token).trim()
    if (value) tokens[token] = value
  }
  return { mode: document.documentElement.dataset.mode === 'dark' ? 'dark' : 'light', tokens }
}
function popMsg(/** @type {string} */ html) {
  getElement('#popMsg').innerHTML = html
  getElement('#popMsg').hidden = !html
  headerHeight()
}
function wirePopClose() {
  document.getElementById('popClose')?.addEventListener('click', () => popMsg(''))
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireSurfaces() {
  getElement('#vMap').onclick = () => setMainView('map')
  getElement('#vFlow').onclick = () => setMainView('flow')
  getElement('#popBtn').onclick = async () => {
    popMsg('<span class="spinner"></span>Opening a browser window…')
    const answer = await host.orca.plugin
      .request(
        'mr.popout.open',
        {
          workspaceId: state.load?.workspace?.id ?? state.workspaceId,
          mode: state.mode,
          mr: state.mode === 'mr' ? state.requestNumber : (state.model?.data.mr?.iid ?? null),
          theme: captureTheme()
        },
        { timeoutMs: 20000 }
      )
      .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
    if (!answer?.ok)
      return popMsg(`Could not pop out: ${viewLogic.escapeHtml(answer?.error?.message ?? 'no answer')} <a id="popClose">close</a>`)
    popMsg(
      `${answer.opened ? 'Opened in your browser.' : 'Open this link in your browser:'} The window is served by the plugin on 127.0.0.1 only, with a one-time token; it stops with the plugin. <input id="popUrl" readonly value="${viewLogic.escapeHtml(answer.url)}" aria-label="Pop-out link" /> <button class="small" id="popCopy">Copy link</button> <a id="popClose">close</a>`
    )
    const input = /** @type {HTMLInputElement} */ (getElement('#popUrl'))
    getElement('#popCopy').onclick = async () => {
      input.select()
      try {
        await navigator.clipboard.writeText(input.value)
        getElement('#popCopy').textContent = 'Copied'
      } catch {
        getElement('#popCopy').textContent = 'Press Cmd+C'
      }
    }
    wirePopClose()
  }
  getElement('#tabBtn').onclick = async () => {
    popMsg('<span class="spinner"></span>Opening an editor tab…')
    const answer = await host.orca.plugin
      .request(
        'mr.openTab',
        {
          workspaceId: state.load?.workspace?.id ?? state.workspaceId,
          mode: state.mode,
          mr: state.mode === 'mr' ? state.requestNumber : (state.model?.data.mr?.iid ?? null),
          baseRef: state.load?.target?.baseRef ?? null
        },
        { timeoutMs: 20000 }
      )
      .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
    popMsg(
      answer?.ok
        ? answer.opened
          ? ''
          : `${viewLogic.escapeHtml(answer.message ?? 'Could not open the tab.')} <a id="popClose">close</a>`
        : `Could not open a tab: ${viewLogic.escapeHtml(answer?.error?.message ?? 'no answer')} <a id="popClose">close</a>`
    )
    wirePopClose()
  }
}
