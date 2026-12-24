// @ts-check
// Widths of the two resizable side panels: the left lists and the right diff drawer. Pure: the
// panel (main.js) feeds it sizes and events; tested in Node.

/** Limits per panel: px minimum, a fraction of the container as maximum, and the default. */
export const PANELS = {
  /** the left lists; container = the whole panel width */
  side: { min: 200, maxFrac: 0.5, def: (/** @type {number} */ total) => Math.min(300, Math.max(200, total * 0.5)) },
  /** the diff drawer; container = the map area (main) width */
  drawer: { min: 320, maxFrac: 0.85, def: (/** @type {number} */ total) => Math.min(760, total * 0.62) }
}
/** @typedef {keyof typeof PANELS} PanelId */

/** The usable range for a container width; when the container is too small for the minimum,
 *  the maximum wins (the panel never overflows its container). @param {PanelId} id @param {number} total */
export function limits(id, total) {
  const p = PANELS[id]
  const max = Math.max(0, Math.floor(total * p.maxFrac))
  return { min: Math.min(p.min, max), max }
}

/** @param {PanelId} id @param {number} w @param {number} total */
export function clampWidth(id, w, total) {
  const { min, max } = limits(id, total)
  return Math.round(Math.min(max, Math.max(min, Number.isFinite(w) ? w : PANELS[id].def(total))))
}

/** The width to use: the stored one (clamped to today's container) or the default. @param {PanelId} id @param {number|null|undefined} stored @param {number} total */
export function effectiveWidth(id, stored, total) {
  return clampWidth(id, typeof stored === 'number' ? stored : PANELS[id].def(total), total)
}

/**
 * A drag from `startX` to `x`. The side panel grows to the right, the drawer to the left.
 * @param {PanelId} id @param {number} startWidth @param {number} startX @param {number} x @param {number} total
 */
export function dragWidth(id, startWidth, startX, x, total) {
  const dx = x - startX
  return clampWidth(id, id === 'side' ? startWidth + dx : startWidth - dx, total)
}

/**
 * Keyboard on a focused handle: arrows move by 16 px (Shift: 64) in the direction the edge moves,
 * Home / End go to the minimum / maximum, Enter resets. null: not a resize key.
 * @param {PanelId} id @param {number} w @param {{key:string, shiftKey?:boolean}} e @param {number} total
 * @returns {number|'reset'|null}
 */
export function keyWidth(id, w, e, total) {
  const step = e.shiftKey ? 64 : 16
  const grow = id === 'side' ? 1 : -1 // ArrowRight moves the edge right: the lists grow, the drawer shrinks
  const { min, max } = limits(id, total)
  if (e.key === 'ArrowRight') return clampWidth(id, w + grow * step, total)
  if (e.key === 'ArrowLeft') return clampWidth(id, w - grow * step, total)
  if (e.key === 'Home') return min
  if (e.key === 'End') return max
  if (e.key === 'Enter') return 'reset'
  return null
}

/** What the plugin storage keeps: { side?: px, drawer?: px }; a reset removes the entry.
 * @param {Record<string, number>|null|undefined} saved @param {PanelId} id @param {number|null} w */
export function storeWidth(saved, id, w) {
  const next = { ...(saved && typeof saved === 'object' ? saved : {}) }
  if (w == null) delete next[id]
  else next[id] = Math.round(w)
  return next
}

/** The map's horizontal offset after the lists changed width by `delta`, so the drawing stays put on screen. @param {number} tx @param {number} delta */
export const keepView = (tx, delta) => tx - delta
