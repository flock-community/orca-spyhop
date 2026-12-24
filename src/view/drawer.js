// @ts-check
// The detail drawer: a file or symbol with its diff (unified or split), threads, drafts, risk markers, change-kind chips and the comment box.
import * as viewLogic from './logic.js'
import * as reviewView from './review.js'
import * as tagView from './tags.js'
import { getElement } from './dom.js'
import { host, state, storeSet } from './panel-state.js'
import { requestWords } from './header.js'
import { setSide } from './lists.js'
import { focusNode, renderSelNote, selectionEvent } from './map.js'
import { updateOccupy } from './panel-widths.js'
import { renderReview, wireComposer, wireThreads } from './review-panel.js'

// ---------- detail drawer ----------
const panel = getElement('#panel')
/** Closes the drawer and forgets the open file, symbol and line selection. */
export function closeDetail() {
  panel.classList.remove('open')
  setTimeout(updateOccupy, 0)
  panel.setAttribute('aria-hidden', 'true')
  state.detail = null
}
function openDrawer() {
  panel.classList.add('open')
  setTimeout(updateOccupy, 0)
  panel.setAttribute('aria-hidden', 'false')
  getElement('#pMsg').textContent = ''
  if (matchMedia('(max-width: 760px)').matches) setSide(false)
}
function setOpenButton(/** @type {any} */ file, /** @type {number|null} */ line) {
  const button = /** @type {HTMLButtonElement} */ (getElement('#pOpen'))
  const can = file.status !== 'deleted'
  button.disabled = !can
  button.title = can
    ? `Open ${file.path}${line ? ` at line ${line}` : ''} in Orca's editor`
    : `The file is deleted in this ${requestWords().short}`
  button.textContent = line ? `Open in editor · L${line}` : 'Open in editor'
  button.onclick = () => void openInEditor(file, line)
}
async function openInEditor(/** @type {any} */ file, /** @type {number|null} */ line) {
  const message = getElement('#pMsg')
  message.classList.remove('err')
  message.textContent = 'Opening…'
  try {
    const answer = await host.orca.plugin.request(
      'mr.openFile',
      {
        workspaceId: state.load?.workspace?.id ?? state.workspaceId,
        path: file.path,
        line: line ?? null,
        head: state.load?.target?.head ?? null
      },
      { timeoutMs: 20000 }
    )
    message.textContent = answer?.opened
      ? (answer.message ?? `Opened ${file.path}.`)
      : `Could not open the file: ${answer?.message ?? 'no answer'}${answer?.code ? ` (${answer.code})` : ''}`
    message.classList.toggle('err', !answer?.opened)
  } catch (error) {
    const err = /** @type {any} */ (error)
    message.textContent = `Could not open the file: ${err?.message ?? error}${err?.code ? ` (${err.code})` : ''}`
    message.classList.add('err')
  }
}
/** Shows a file in the drawer. */
export function openFile(/** @type {string} */ id) {
  if (!state.model) return
  const file = state.model.byId.get(id)
  if (!file) return
  if (state.detail?.fileId !== id) state.lineSelection = null
  state.detail = { fileId: id }
  drawDetail(true)
  openDrawer()
}
/** Shows one symbol of a file in the drawer. */
export function openSymbol(/** @type {string} */ fileId, /** @type {string} */ name) {
  if (!state.model) return
  const file = state.model.byId.get(fileId)
  const symbol = file?.symbols.find((/** @type {any} */ candidate) => candidate.name === name)
  if (!file || !symbol) return
  if (state.detail?.fileId !== fileId) state.lineSelection = null
  state.detail = { fileId, symbolName: name }
  drawDetail(true)
  openDrawer()
}
// ---------- the drawer's diff with threads, drafts, risk markers and the comment box ----------
const lineKey = (/** @type {number} */ hunkIndex, /** @type {number} */ i) => `${hunkIndex}:${i}`
/** The keys of the picked line range (same hunk). */
function selectedLineKeys(/** @type {string} */ fileId) {
  const sel = state.lineSelection
  /** @type {Set<string>} */
  const out = new Set()
  if (!sel || sel.fileId !== fileId) return out
  const low = Math.min(sel.a.i, sel.b.i)
  const high = Math.max(sel.a.i, sel.b.i)
  for (let i = low; i <= high; i++) out.add(lineKey(sel.a.h, i))
  return out
}
/** The comment box at a place in the drawer or the Review tab, when it is open there. */
export function composerHtml(/** @type {string} */ place) {
  const composer = state.composer
  return composer && composer.place === place
    ? reviewView.composerHtml({
        label: composer.label,
        text: composer.text,
        editing: !!composer.draftId,
        reply: composer.kind === 'reply' && !composer.draftId,
        error: composer.error,
        warning: composer.warning,
        busy: composer.busy
      })
    : ''
}
/** Whether a thread is shown: open threads, resolved ones when asked, and the one being answered. */
export const threadVisible = (/** @type {any} */ thread) =>
  state.showResolved || !thread.resolved || state.composer?.discussionId === thread.id
/** The threads of a place, with their reply boxes. */
export function threadsHtml(/** @type {any[]} */ list, /** @type {string} */ place) {
  return list
    .filter(threadVisible)
    .map(
      (thread) =>
        reviewView.threadHtml(thread, { drafts: state.review?.drafts ?? [] }) +
        (state.composer?.kind === 'reply' && state.composer.discussionId === thread.id ? composerHtml(place) : '')
    )
    .join('')
}
function diffOptions(/** @type {any} */ file) {
  const head = state.model?.data.refs.head
  const place = state.review
    ? reviewView.placeOnFile(
        file,
        state.review.discussions,
        state.review.drafts.filter((draft) => !draft.replyTo),
        head
      )
    : null
  const fileRisk = state.riskMap.get(file.path)
  // each finding once: its box after the last line of its range, a bar over all its lines
  const placed = /** @type {any[]} */ (reviewView.placeFindings(file, fileRisk))
  /** @type {Map<string, string>} */
  const markCls = new Map()
  for (const placedFinding of [...placed].reverse())
    for (const key of placedFinding.keys) markCls.set(key, `risk-mark risk-${placedFinding.finding.severity}`)
  /** @type {Map<string, any[]>} */
  const boxesAt = new Map()
  for (const placedFinding of placed)
    if (placedFinding.anchor)
      boxesAt.set(lineKey(placedFinding.anchor.h, placedFinding.anchor.i), [
        ...(boxesAt.get(lineKey(placedFinding.anchor.h, placedFinding.anchor.i)) ?? []),
        placedFinding
      ])
  const sel = selectedLineKeys(file.id)
  const cmKey =
    state.composer?.kind === 'line' && state.composer.fileId === file.id && state.composer.place === 'drawer'
      ? lineKey(state.composer.b.h, state.composer.b.i)
      : null
  const effectiveTags = file.tagsEff ?? tagView.effectiveTags(file, fileRisk)
  const lineTags = tagView.lineTags(effectiveTags)
  const folded = tagView.collapsedHunks(effectiveTags, state.filters.tagHide)
  const resolvedHidden = place
    ? [...place.at.values()].reduce((sum, slot) => sum + slot.threads.filter((thread) => !threadVisible(thread)).length, 0) +
      place.fileThreads.filter((fileThread) => !threadVisible(fileThread)).length
    : 0
  let top = ''
  if (fileRisk) {
    // an overview with links; the full boxes sit on their lines (or here, when not on a line of this diff)
    top += `<div class="risk-box risk-${fileRisk.risk}"><div><span class="risk-pill risk-${fileRisk.risk}">${fileRisk.risk} risk</span> <span class="hint">AI analysis (${viewLogic.escapeHtml(state.risk?.model ?? '')}), may be wrong</span></div>${
      placed.length
        ? `<ul class="fd-index">${placed.map((placed) => `<li><span class="risk-pill risk-${placed.finding.severity}">${placed.finding.severity[0].toUpperCase()}</span> ${placed.anchor ? `<a data-goto-line="${placed.anchor.h}:${placed.anchor.i}">${viewLogic.escapeHtml(placed.finding.title)}</a>` : viewLogic.escapeHtml(placed.finding.title)} <span class="hint">${reviewView.linesLabel(placed.range ?? (placed.finding.runs[0] ? { start: placed.finding.runs[0][0], end: placed.finding.runs[0][1] } : null), placed.side)}${placed.anchor ? '' : placed.finding.runs.length ? ' (not in this diff)' : ''}</span></li>`).join('')}</ul>${placed
            .filter((placed) => !placed.anchor)
            .map((placed) => reviewView.findingHtml(placed))
            .join('')}`
        : '<div class="hint">No findings for this file.</div>'
    }</div>`
  }
  if (place) {
    const fileThreadsHtml = threadsHtml(place.fileThreads, 'drawer')
    const fileDraftsHtml = place.fileDrafts.map(reviewView.draftHtml).join('')
    if (fileThreadsHtml || fileDraftsHtml)
      top += `<div class="file-threads"><div class="hint">On this file (not on a line of this diff)</div>${fileThreadsHtml}${fileDraftsHtml}</div>`
  }
  if (state.composer?.kind === 'file' && state.composer.fileId === file.id) top += composerHtml('drawer')
  if (resolvedHidden)
    top += `<div class="hint">${resolvedHidden} resolved thread${resolvedHidden > 1 ? 's' : ''} hidden · <a data-show-resolved>show</a></div>`
  if (state.reviewError && state.model?.data.mr)
    top += `<div class="hint">Threads not loaded: ${viewLogic.escapeHtml(state.reviewError)}</div>`
  if (effectiveTags.fileTags.length)
    top += `<div class="file-tags">${tagView.chipsHtml(effectiveTags.fileTags)} <span class="hint">${viewLogic.escapeHtml(tagView.whyText(effectiveTags.fileTags))}</span></div>`
  return {
    view: state.diffView,
    top,
    chip: (/** @type {number} */ hunkIndex, /** @type {number} */ i) => {
      const lineTag = lineTags.get(lineKey(hunkIndex, i))
      return lineTag?.first
        ? `<span class="tchips" data-why="${viewLogic.escapeHtml(tagView.whyText(lineTag.tags))}">${tagView.chipsHtml(lineTag.tags.filter((tag) => !effectiveTags.fileTags.includes(tag)).length ? lineTag.tags.filter((tag) => !effectiveTags.fileTags.includes(tag)) : lineTag.tags)}</span>`
        : ''
    },
    gut: (/** @type {number} */ hunkIndex, /** @type {number} */ i) => {
      const lineTag = lineTags.get(lineKey(hunkIndex, i))
      return lineTag ? `tg tg-${lineTag.primary}${lineTag.first ? ' tg-first' : ''}` : ''
    },
    collapse: (/** @type {number} */ hunkIndex) => {
      const tags = folded.get(hunkIndex)
      if (!tags || state.showHunks.has(`${file.id}:${hunkIndex}`)) return null
      const changedCount = file.hunks[hunkIndex].lines.filter((/** @type {any[]} */ line) => line[0] === '+' || line[0] === '-').length
      return `${tags.map((tagId) => tagView.chipHtml(tagId, [{ tag: tagId, why: 'hidden by the change-kind filter', source: 'rule' }])).join('')} <span class="hint">${changedCount} changed line${changedCount === 1 ? '' : 's'} hidden (${tags.map((tagId) => tagView.TAG_NAME[tagId]).join(', ')} only)</span> <a data-show-hunk="${hunkIndex}">show anyway</a>`
    },
    cls: (/** @type {number} */ hunkIndex, /** @type {number} */ i) => {
      const key = lineKey(hunkIndex, i)
      return [markCls.get(key) ?? '', sel.has(key) ? 'lsel' : ''].filter(Boolean).join(' ')
    },
    after: (/** @type {number} */ hunkIndex, /** @type {number} */ i) => {
      const key = lineKey(hunkIndex, i)
      let html = ''
      const at = place?.at.get(key)
      if (at)
        html +=
          threadsHtml(at.threads, 'drawer') +
          at.drafts.map((draft) => (state.composer?.draftId === draft.id ? composerHtml('drawer') : reviewView.draftHtml(draft))).join('')
      if (cmKey === key && !state.composer.draftId) html += composerHtml('drawer')
      // findings on the side their lines are on (split view: not across both sides)
      const findingBoxes = boxesAt.get(key) ?? []
      const left = findingBoxes
        .filter((placed) => placed.side === 'old')
        .map(reviewView.findingHtml)
        .join('')
      const right = findingBoxes
        .filter((placed) => placed.side !== 'old')
        .map(reviewView.findingHtml)
        .join('')
      return left || right ? { full: html, left, right } : html
    }
  }
}
/** Re-draws the open file or symbol drawer (after a change in drafts, threads, risk or the view). */
export function drawDetail(/** @type {boolean} */ fresh = false) {
  if (!state.model || !state.detail) return
  const file = state.model.byId.get(state.detail.fileId)
  if (!file) return
  const scroll = getElement('#pBody').scrollTop
  const symbol = state.detail.symbolName
    ? file.symbols.find((/** @type {any} */ candidate) => candidate.name === state.detail?.symbolName)
    : null
  getElement('#pTitle').innerHTML = viewLogic.fileHeadHtml(state.model, file)
  setOpenButton(
    file,
    file.status === 'unchanged'
      ? null
      : symbol
        ? symbol.status === 'removed'
          ? viewLogic.changedLine(file)
          : viewLogic.changedLine(file, symbol)
        : viewLogic.changedLine(file)
  )
  const options = diffOptions(file)
  getElement('#pBody').innerHTML = symbol
    ? viewLogic.symbolBodyHtml(file, symbol, options)
    : viewLogic.fileBodyHtml(state.model, file, options)
  getElement('#pBody').scrollTop = fresh ? 0 : scroll
  ;/** @type {HTMLButtonElement} */ (getElement('#pComment')).disabled = !state.model.data.mr || file.status === 'unchanged'
  getElement('#pComment').title = state.model.data.mr
    ? 'Comment on the whole file (a draft until you submit the review)'
    : 'Comments need a merge or pull request (not the branch comparison)'
  renderSelNote()
  wireDetail(file, symbol)
}
function wireDetail(/** @type {any} */ file, /** @type {any} */ symbol) {
  const body = getElement('#pBody')
  body.querySelectorAll('[data-open]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      const id = /** @type {string} */ (/** @type {HTMLElement} */ (link).dataset.open)
      openFile(id)
      focusNode(id)
    }
  })
  body.querySelectorAll('tr[data-sym]').forEach((row) => {
    ;/** @type {HTMLElement} */ (row).onclick = () =>
      openSymbol(file.id, /** @type {string} */ (/** @type {HTMLElement} */ (row).dataset.sym))
  })
  if (symbol) {
    body.querySelectorAll('[data-mh],[data-mb]').forEach((element) => {
      ;/** @type {HTMLElement} */ (element).onclick = () => {
        const parseRange = (/** @type {string|undefined} */ value) => (value ? value.split(',').map(Number) : null)
        const element2 = /** @type {HTMLElement} */ (element)
        getElement('#symDiff').innerHTML =
          `<div class="crumbs"><a id="backSym">← whole symbol</a></div>` +
          viewLogic.diffTable(
            file,
            viewLogic.keepInRanges(parseRange(element2.dataset.mh), parseRange(element2.dataset.mb)),
            diffOptions(file)
          )
        getElement('#backSym').onclick = () => openSymbol(file.id, symbol.name)
        wireLines(file)
      }
    })
  }
  body.querySelectorAll('[data-show-resolved]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      state.showResolved = true
      ;/** @type {HTMLInputElement} */ (getElement('#showResolved')).checked = true
      drawDetail()
      renderReview()
    }
  })
  body.querySelectorAll('[data-risk-comment]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => riskComment(file, Number(/** @type {HTMLElement} */ (button).dataset.riskComment))
  })
  body.querySelectorAll('[data-goto-line]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => {
      const [hunkIndex, i] = String(/** @type {HTMLElement} */ (button).dataset.gotoLine)
        .split(':')
        .map(Number)
      scrollToLine({ h: hunkIndex, i })
    }
  })
  body.querySelectorAll('[data-show-hunk]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      state.showHunks.add(`${file.id}:${/** @type {HTMLElement} */ (link).dataset.showHunk}`)
      drawDetail()
    }
  })
  body.querySelectorAll('.tchips').forEach((chips) => {
    ;/** @type {HTMLElement} */ (chips).onclick = (event) => {
      event.stopPropagation()
      getElement('#pMsg').classList.remove('err')
      getElement('#pMsg').textContent = /** @type {HTMLElement} */ (chips).dataset.why ?? ''
    }
  })
  wireLines(file)
  wireThreads(body, 'drawer', file)
  wireComposer(body)
}
function scrollToLine(/** @type {{h:number,i:number}} */ at) {
  const row = /** @type {HTMLElement|null} */ (
    getElement('#pBody').querySelector(
      `tr[data-h="${at.h}"][data-i="${at.i}"], tr[data-h="${at.h}"][data-l="${at.i}"], tr[data-h="${at.h}"][data-r="${at.i}"]`
    )
  )
  row?.scrollIntoView({ block: 'center' })
  row?.classList.add('flash')
  setTimeout(() => row?.classList.remove('flash'), 1200)
}
/** Line numbers pick lines for a comment; Shift extends within the hunk. */
function wireLines(/** @type {any} */ file) {
  getElement('#pBody')
    .querySelectorAll('table.diff td.ln')
    .forEach((tableCell) => {
      const cell = /** @type {HTMLElement} */ (tableCell)
      const row = /** @type {HTMLElement} */ (cell.parentElement)
      if (!row.dataset.h || cell.classList.contains('fill')) return
      const hunkIndex = Number(row.dataset.h)
      const i = Number(cell.dataset.side === 'l' ? row.dataset.l : cell.dataset.side === 'r' ? row.dataset.r : row.dataset.i)
      if (!Number.isInteger(i)) return
      cell.onclick = (event) => pickLine(file, { h: hunkIndex, i }, event.shiftKey)
    })
}
/** Picks a line for a comment; with `extend`, the range from the first picked line. */
export function pickLine(/** @type {any} */ file, /** @type {{h:number,i:number}} */ at, /** @type {boolean} */ extend) {
  if (!state.model?.data.mr) {
    getElement('#pMsg').textContent = 'Comments need a merge or pull request: this view compares a branch.'
    return
  }
  const line = file.hunks[at.h].lines[at.i]
  if (line[0] === '\\') return
  const previous = state.lineSelection
  if (extend && previous && previous.fileId === file.id && previous.a.h === at.h)
    state.lineSelection = { fileId: file.id, a: previous.a, b: at }
  else state.lineSelection = { fileId: file.id, a: at, b: at }
  const sel = /** @type {{fileId:string, a:{h:number,i:number}, b:{h:number,i:number}}} */ (state.lineSelection)
  const [first, last] = sel.a.i <= sel.b.i ? [sel.a, sel.b] : [sel.b, sel.a]
  const text =
    state.composer && state.composer.kind === 'line' && state.composer.fileId === file.id
      ? state.composer.text
      : (state.composer?.prefill ?? '')
  state.composer = {
    kind: 'line',
    place: 'drawer',
    fileId: file.id,
    a: first,
    b: last,
    label: `Comment on ${lineLabel(file, first, last)}`,
    text
  }
  drawDetail()
  focusComposer()
}
function lineLabel(/** @type {any} */ file, /** @type {{h:number,i:number}} */ first, /** @type {{h:number,i:number}} */ last) {
  const one = (/** @type {{h:number,i:number}} */ at) => {
    const line = file.hunks[at.h].lines[at.i]
    return line[0] === '-' ? `old ${line[1]}` : `${line[2]}`
  }
  return `${viewLogic.baseName(file.path)} line${first.i === last.i ? '' : 's'} ${one(first)}${first.i === last.i ? '' : `–${one(last)}`}`
}
function riskComment(/** @type {any} */ file, /** @type {number} */ findingIndex) {
  const placed = reviewView.placeFindings(file, state.riskMap.get(file.path))[findingIndex]
  if (!placed || !state.model?.data.mr) return
  const finding = placed.finding
  const prefill = [`**${finding.title}**`, finding.risk, finding.check ? `Please check: ${finding.check}` : ''].filter(Boolean).join('\n\n')
  // the whole range (one hunk) as one comment (GitLab line_range, GitHub start_line..line)
  const range = placed.commentRange
  const at = range ? range.b : null
  if (state.detail?.fileId !== file.id) openFile(file.id)
  if (range) {
    state.lineSelection = { fileId: file.id, a: range.a, b: range.b }
    state.composer = {
      kind: 'line',
      place: 'drawer',
      fileId: file.id,
      a: range.a,
      b: range.b,
      label: `Comment on ${lineLabel(file, range.a, range.b)} (from the risk analysis)`,
      text: prefill
    }
  } else
    state.composer = {
      kind: 'file',
      place: 'drawer',
      fileId: file.id,
      label: `Comment on ${viewLogic.baseName(file.path)} (whole file, from the risk analysis)`,
      text: prefill
    }
  drawDetail()
  if (at) scrollToLine(at)
  focusComposer()
}
/** "Make comment" on a changed function in the Flow tab: its changed lines in one hunk, as a draft. */
export function flowComment(
  /** @type {string} */ filePath,
  /** @type {{h:number,a:number,b:number}} */ commentAt,
  /** @type {string} */ what
) {
  const file = state.model?.files.find((/** @type {any} */ candidate) => candidate.path === filePath)
  if (!file || !state.model?.data.mr || !file.hunks?.[commentAt.h]) return
  const first = { h: commentAt.h, i: commentAt.a }
  const last = { h: commentAt.h, i: commentAt.b }
  if (state.detail?.fileId !== file.id) openFile(file.id)
  else openDrawer()
  state.lineSelection = { fileId: file.id, a: first, b: last }
  state.composer = {
    kind: 'line',
    place: 'drawer',
    fileId: file.id,
    a: first,
    b: last,
    label: `Comment on ${lineLabel(file, first, last)} (${what}, from Flow)`,
    text: ''
  }
  drawDetail()
  scrollToLine(last)
  focusComposer()
}
/** Scrolls the comment box into view and focuses its text. */
export function focusComposer() {
  const textarea = /** @type {HTMLTextAreaElement|null} */ (document.querySelector('[data-composer] textarea'))
  if (!textarea) return
  textarea.focus()
  textarea.setSelectionRange(textarea.value.length, textarea.value.length)
  textarea.scrollIntoView({ block: 'nearest' })
}
// ---------- diff view: unified / side by side, wide ----------
/** Applies the diff view (unified or split) and the wide drawer to the page. */
export function applyView() {
  getElement('#vUnified').setAttribute('aria-pressed', String(state.diffView === 'unified'))
  getElement('#vSplit').setAttribute('aria-pressed', String(state.diffView === 'split'))
  getElement('#pWide').setAttribute('aria-pressed', String(state.wide))
  getElement('#pWide').title = state.wide ? 'Back to the normal width' : 'Widen the diff panel to the full width'
  panel.classList.toggle('wide', state.wide)
  updateOccupy()
}
/** Switches the diff view and keeps the choice. */
export function setView(/** @type {'unified'|'split'} */ view) {
  state.diffView = view
  if (view === 'split' && !state.wide && panel.offsetWidth < 900) state.wide = true // side by side needs the room
  applyView()
  void storeSet('diffView', { view: state.diffView, wide: state.wide })
  drawDetail()
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireDrawer() {
  getElement('#pClose').onclick = () => closeDetail()
  document.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape') return
    if (!getElement('#modal').hidden) return void getElement('#modalCancel').click()
    const target = /** @type {HTMLElement} */ (event.target)
    if (target?.matches?.('textarea, input')) return // Escape in the comment box keeps the text
    if (panel.classList.contains('open')) closeDetail()
    selectionEvent({ type: 'escape' })
  })
  getElement('#pComment').onclick = () => {
    const file = state.detail ? state.model?.byId.get(state.detail.fileId) : null
    if (!file || !state.model?.data.mr) return
    state.composer = {
      kind: 'file',
      place: 'drawer',
      fileId: file.id,
      label: `Comment on ${viewLogic.baseName(file.path)} (whole file)`,
      text: state.composer?.kind === 'file' && state.composer.fileId === file.id ? state.composer.text : ''
    }
    drawDetail()
    focusComposer()
  }
  getElement('#vUnified').onclick = () => setView('unified')
  getElement('#vSplit').onclick = () => setView('split')
  getElement('#pWide').onclick = () => {
    state.wide = !state.wide
    applyView()
    void storeSet('diffView', { view: state.diffView, wide: state.wide })
  }
}
