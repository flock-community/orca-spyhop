// @ts-check
// The panel's state, Orca's frame API (host) and the plugin's own storage (sandboxed frames block the browser's).
import * as viewLogic from './logic.js'

/** Orca's frame API and which surface this page is. */
export const host = {
  /** Orca's frame API (global `orca`, or the pop-out's shim). @type {any} */
  orca: null,
  /** @type {'panel'|'tab'|'popout'} */
  surface: 'panel',
  /** The workspace / MR an editor tab or pop-out shows. @type {{workspaceId:string, mode:string, mr:number|null}|null} */
  fixed: null
}
// ---------- state ----------
export const state = {
  /** @type {string|null} */ workspaceId: null,
  /** @type {string|null} */ workspaceName: null,
  mode: 'auto',
  /** @type {number|null} */ requestNumber: null,
  /** @type {string|null} */ modelKey: null,
  /** @type {any} */ load: null,
  /** @type {ReturnType<typeof viewLogic.prepare>|null} */ model: null,
  filters: viewLogic.defaultFilters(),
  /** @type {Set<string>} */ collapsed: new Set(),
  /** @type {any} */ layout: null,
  /** @type {string|null} */ selected: null,
  /** @type {{fileId:string, symbolName?:string}|null} */ detail: null,
  loadSeq: 0,
  theme: 'auto',
  /** @type {any[]} */ workspaces: [],
  /** @type {string|null} */ focusedId: null,
  /** @type {string|null|undefined} */ lastFocusRaw: undefined,
  mrsKnown: false,
  /** @type {string[]} */ mrFailed: [],
  pinned: false,
  /** The MR head the timer saw when it differs from the loaded one. @type {string|null} */ newHead: null,
  // ----- review comments -----
  /** @type {{drafts:any[], discussions:any[], refs:any, draftsError:string|null, events?:string[]}|null} */ review: null,
  /** @type {string|null} */ reviewError: null,
  /** @type {Map<string,{open:number,resolved:number}>} */ threadCounts: new Map(),
  /** The open comment box. @type {any} */ composer: null,
  /** Lines picked for a comment. @type {{fileId:string, a:{h:number,i:number}, b:{h:number,i:number}}|null} */ lineSelection: null,
  showResolved: false,
  // ----- diff view -----
  /** @type {'unified'|'split'} */ diffView: 'unified',
  wide: false,
  // ----- risk -----
  /** @type {any} */ risk: null,
  /** @type {Map<string, any>} */ riskMap: new Map(),
  /** @type {any} */ riskRunning: null,
  /** @type {any} */ riskError: null,
  /** @type {any} */ riskPlan: null,
  onlyRisk: false,
  // ----- sticky selection -----
  /** @type {string|null} */ hover: null,
  /** @type {any[]} */ edges: [],
  // ----- change kinds -----
  /** Hunks opened with "show anyway": `fileId:h`. @type {Set<string>} */ showHunks: new Set()
}
// ---------- storage: the plugin's own (orca.storage); sandboxed frames block the browser's ----------
/** Reads a value from the plugin's own storage; `fallback` when it is missing or refused. */
export async function storeGet(/** @type {string} */ key, /** @type {any} */ fallback) {
  try {
    const value = await host.orca?.storage?.get(key)
    return value ?? fallback
  } catch {
    return fallback
  }
}
/** Writes a value to the plugin's own storage (a tab or pop-out keeps its own workspace choice and pin). */
export async function storeSet(/** @type {string} */ key, /** @type {any} */ value) {
  // a tab or pop-out shares the panel's settings and filters, but not its workspace choice / pin
  if (host.surface !== 'panel' && ['pinned', 'pickedWorkspace', 'sourceByWorkspace'].includes(key)) return
  try {
    await host.orca?.storage?.set(key, value)
  } catch {
    // storage is a convenience; ignore refusals
  }
}
