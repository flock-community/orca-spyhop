// @ts-check
// Spyhop panel: talks to the plugin worker through Orca's frame API (global `orca`). This entry
// wires the parts of the page (one module each, see docs/ARCHITECTURE.md) in page order and starts.
import * as viewLogic from './logic.js'
import * as resize from './resize.js'
import { getElement } from './dom.js'
import { host, state, storeGet } from './panel-state.js'
import { applyTheme, THEMES, wireTheme } from './theme.js'
import { busy, headerHeight, showError } from './header.js'
import { load } from './loading.js'
import { setSide, wireLists } from './lists.js'
import { fit, mapView, select, wireMap } from './map.js'
import { applyWidths, panelSizes, wirePanelWidths } from './panel-widths.js'
import { applyView, drawDetail, openFile, openSymbol, pickLine, setView, wireDrawer } from './drawer.js'
import { loadReview, wireReviewPanel } from './review-panel.js'
import { loadRisk, onRiskProgress, wireRiskPanel } from './risk-panel.js'
import {
  onFocus,
  refreshWorkspaces,
  renderPin,
  retryStart,
  selectWorkspace,
  wireWorkspacePicker,
  workspaceList
} from './workspace-picker.js'
import { checkHead, doUpdateCheckout, wireHeadCheck } from './head-check.js'
import { mainViewState, renderSurfaceButtons, setMainView, wireSurfaces } from './surfaces.js'
import { wireSourceControls } from './source-controls.js'

wireTheme()
wireLists()
wireMap()
wirePanelWidths()
wireDrawer()
wireReviewPanel()
wireRiskPanel()
wireSourceControls()
wireWorkspacePicker()
wireHeadCheck()
wireSurfaces()

// ---------- start ----------
async function waitForOrca() {
  for (let i = 0; i < 40; i++) {
    const candidate = /** @type {any} */ (globalThis).orca
    if (candidate?.plugin) return candidate
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  return null
}
async function start() {
  applyTheme()
  headerHeight()
  window.addEventListener('resize', headerHeight)
  if (matchMedia('(min-width: 761px)').matches) setSide(true)
  host.orca = await waitForOrca()
  if (!host.orca) {
    showError({ code: 'no_host', message: 'This page must run inside Orca as the Spyhop panel.' })
    return
  }
  state.theme = THEMES.includes(await storeGet('theme', 'auto')) ? await storeGet('theme', 'auto') : 'auto'
  applyTheme()
  try {
    host.orca.on('theme', applyTheme)
  } catch {
    // older hosts: the class on <html> still changes
  }
  try {
    host.orca.plugin.on('mr.progress', (/** @type {any} */ progress) => {
      if (getElement('#state').querySelector('.spinner')) busy(progress.stage + '…', progress.detail ?? '')
    })
    host.orca.plugin.on('mr.risk.progress', onRiskProgress)
  } catch {
    // progress is optional
  }
  const statusFilter = await storeGet('statusFilter', null)
  if (Array.isArray(statusFilter)) state.filters.statuses = new Set(statusFilter.filter((status) => viewLogic.STATUSES.includes(status)))
  const tagFilter = (await storeGet('tagFilter', null)) || {}
  for (const tagId of Array.isArray(tagFilter.only) ? tagFilter.only : []) state.filters.tagOnly.add(tagId)
  for (const tagId of Array.isArray(tagFilter.hide) ? tagFilter.hide : []) state.filters.tagHide.add(tagId)
  panelSizes.widths = (await storeGet('panelWidths', {})) || {}
  applyWidths()
  const diffView = await storeGet('diffView', null)
  if (diffView?.view === 'split' || diffView?.view === 'unified') state.diffView = diffView.view
  state.wide = diffView?.wide === true
  applyView()
  state.pinned = (await storeGet('pinned', false)) === true
  // where this page runs: the sidebar panel, an editor tab (a .spyhop pointer) or a pop-out window
  // Orca gives every frame of a plugin with a custom editor an `orca.document`, the sidebar panel too
  // (where it never answers), so the editor tab is told apart by its own entry page (src/tab.html).
  const tabPage = document.querySelector('meta[name="spyhop-surface"]')?.getAttribute('content') === 'tab'
  host.surface = host.orca.surface === 'popout' ? 'popout' : tabPage && host.orca.document ? 'tab' : 'panel'
  if (host.surface === 'popout') host.fixed = viewLogic.pointerFrom(/** @type {any} */ (globalThis).__spyhopBoot)
  if (host.surface === 'tab') {
    try {
      const doc = await Promise.race([
        host.orca.document.get(),
        new Promise((_resolve, reject) => setTimeout(() => reject(new Error('no document')), 10000))
      ])
      host.fixed = viewLogic.pointerFrom(doc?.content?.kind === 'text' ? doc.content.text : null)
    } catch {
      host.fixed = null
    }
    if (!host.fixed) showError({ code: 'bad_pointer', message: 'This .spyhop file does not say which workspace and MR to show.' })
  }
  if (host.surface !== 'panel') {
    state.pinned = true // stays on its MR; never written back, so the sidebar keeps its own choice
    getElement('#pinBtn').hidden = true
    document.documentElement.dataset.surface = host.surface
  }
  renderPin()
  void renderSurfaceButtons()
  const picked = host.surface === 'panel' ? await storeGet('pickedWorkspace', null) : host.fixed ? { id: host.fixed.workspaceId } : null
  try {
    // Fires once with the current context as we subscribe, then on every focus or terminal change.
    host.orca.on('workspace.changed', (/** @type {any} */ payload) => void onFocus(payload?.context?.workspaceId ?? null))
  } catch {
    // no workspace events: the picker still works
  }
  // Git workspaces first (fast), then their open MRs / PRs (one glab or gh list per project).
  await refreshWorkspaces(false)
  const early = viewLogic.findWorkspace(state.workspaces, picked)
  if (early) void selectWorkspace(early.id, false)
  else if (state.workspaces.length) busy('Looking for workspaces with an open merge or pull request…')
  await refreshWorkspaces(true)
  if (!state.workspaceId) {
    const id = viewLogic.chooseWorkspace(state.workspaces, { picked, focusedId: state.focusedId })
    if (id) void selectWorkspace(id, false)
    else if (workspaceList.error) showError(workspaceList.error, retryStart)
    else
      showError(
        {
          code: 'no_workspaces',
          message: 'No Git workspace found in Orca.',
          hint: 'The panel reviews workspaces whose folder is a Git repository on this machine.'
        },
        retryStart
      )
  }
}
void start()

// For the headless harness and debugging.
;/** @type {any} */ (globalThis).__spyhop = {
  S: state,
  checkHead,
  doUpdateCheckout,
  openFile,
  openSymbol,
  fit,
  load,
  selectWorkspace,
  onFocus,
  select,
  pickLine,
  setView,
  loadReview,
  loadRisk,
  drawDetail,
  state: () => ({ k: mapView.zoom, tx: mapView.panX, ty: mapView.panY }),
  setMainView,
  flow: () => mainViewState.flow?.debug() ?? null
}
