// @ts-check
// Theme: follow Orca's light / dark tokens, or a forced light or dark mode (kept in the plugin's storage).
import { getElement } from './dom.js'
import { state, storeSet } from './panel-state.js'

// ---------- theme ----------
export const THEMES = ['auto', 'light', 'dark']
function orcaMode() {
  const classes = document.documentElement.classList
  if (classes.contains('dark')) return 'dark'
  if (classes.contains('light')) return 'light'
  return null
}
/** Applies the theme: Orca's tokens when following Orca, else the forced light or dark set. */
export function applyTheme() {
  const orcaTheme = orcaMode()
  const sys = matchMedia('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
  const mode = state.theme === 'auto' ? (orcaTheme ?? sys) : state.theme
  const root = document.documentElement
  root.dataset.mode = mode
  // Orca's tokens describe its current mode; use them unless the person forced the other one.
  if (orcaTheme && (state.theme === 'auto' || state.theme === orcaTheme)) root.dataset.tokens = 'orca'
  else delete root.dataset.tokens
  const btn = getElement('#themeBtn')
  btn.title =
    state.theme === 'auto'
      ? `Theme: follows Orca (${mode}). Click for light.`
      : `Theme: ${state.theme}. Click for ${state.theme === 'light' ? 'dark' : 'follow Orca'}.`
  btn.textContent = state.theme === 'auto' ? '◐' : state.theme === 'light' ? '☀' : '☾'
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireTheme() {
  getElement('#themeBtn').onclick = () => {
    state.theme = THEMES[(THEMES.indexOf(state.theme) + 1) % THEMES.length]
    applyTheme()
    void storeSet('theme', state.theme)
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener?.('change', applyTheme)
}
