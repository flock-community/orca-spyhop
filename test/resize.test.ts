// Resizable lists and diff drawer: drag, min / max clamps, keyboard, reset, what is stored, and
// keeping the map still when the lists change width. Pure logic from src/view/resize.js; the
// pointer handling in the panel is exercised by tools/render.mjs --resize.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, test } from 'orca/testing'
import * as resize from '../src/view/resize.js'

test('resize: drag both panels, clamped to their min and max', () => {
  // lists: 200 px .. 50 % of the panel; drag right grows them
  assert.equal(resize.dragWidth('side', 300, 300, 400, 1400), 400)
  assert.equal(resize.dragWidth('side', 300, 300, 100, 1400), 200, 'min 200')
  assert.equal(resize.dragWidth('side', 300, 300, 1300, 1400), 700, 'max 50 %')
  // drawer: 320 px .. 85 % of the map area; dragging its left edge left grows it
  assert.equal(resize.dragWidth('drawer', 700, 500, 400, 1100), 800)
  assert.equal(resize.dragWidth('drawer', 700, 500, 1000, 1100), 320, 'min 320')
  assert.equal(resize.dragWidth('drawer', 700, 500, 0, 1100), 935, 'max 85 %')
  // a container too small for the minimum: the maximum wins, never wider than allowed
  assert.deepEqual(resize.limits('drawer', 300), { min: 255, max: 255 })
  assert.equal(resize.clampWidth('side', NaN, 1400), 300, 'garbage falls back to the default')
})

test('resize: defaults, stored widths re-clamped to the window, reset removes the entry', () => {
  assert.equal(resize.effectiveWidth('side', null, 1400), 300)
  assert.equal(resize.effectiveWidth('drawer', undefined, 1100), 682, '62 % of the map area')
  assert.equal(resize.effectiveWidth('drawer', undefined, 2000), 760, 'at most 760 by default')
  assert.equal(resize.effectiveWidth('side', 650, 1400), 650)
  assert.equal(resize.effectiveWidth('side', 650, 900), 450, 'a narrower window shrinks a stored width')
  let saved = resize.storeWidth(null, 'side', 412.4)
  saved = resize.storeWidth(saved, 'drawer', 900)
  assert.deepEqual(saved, { side: 412, drawer: 900 })
  assert.deepEqual(resize.storeWidth(saved, 'side', null), { drawer: 900 }, 'double-click reset forgets the width')
  assert.deepEqual(saved, { side: 412, drawer: 900 }, 'not mutated')
})

test('resize: keyboard on the handle', () => {
  assert.equal(resize.keyWidth('side', 300, { key: 'ArrowRight' }, 1400), 316)
  assert.equal(resize.keyWidth('side', 300, { key: 'ArrowLeft', shiftKey: true }, 1400), 236)
  assert.equal(resize.keyWidth('drawer', 700, { key: 'ArrowLeft' }, 1100), 716, 'left moves the drawer edge left: wider')
  assert.equal(resize.keyWidth('drawer', 700, { key: 'ArrowRight' }, 1100), 684)
  assert.equal(resize.keyWidth('side', 300, { key: 'Home' }, 1400), 200)
  assert.equal(resize.keyWidth('side', 300, { key: 'End' }, 1400), 700)
  assert.equal(resize.keyWidth('side', 210, { key: 'ArrowLeft', shiftKey: true }, 1400), 200, 'clamped')
  assert.equal(resize.keyWidth('side', 300, { key: 'Enter' }, 1400), 'reset')
  assert.equal(resize.keyWidth('side', 300, { key: 'a' }, 1400), null)
})

test('resize: the map keeps its place; the handles are focusable separators', () => {
  // lists 100 px wider: the map area starts 100 px further right, so the drawing moves back 100
  assert.equal(resize.keepView(20, 100), -80)
  const html = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src', 'panel.html'), 'utf8')
  for (const id of ['sideHandle', 'panelHandle']) {
    const tag = new RegExp(`<div id="${id}"[^>]*>`).exec(html)?.[0] ?? ''
    assert.match(tag, /role="separator"/)
    assert.match(tag, /aria-orientation="vertical"/)
    assert.match(tag, /tabindex="0"/)
  }
})
