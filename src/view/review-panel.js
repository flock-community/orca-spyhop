// @ts-check
// The Review tab: drafts and threads from GitLab or GitHub, the comment composer, publish.
import * as viewLogic from './logic.js'
import * as reviewView from './review.js'
import { getElement } from './dom.js'
import { host, state } from './panel-state.js'
import { provider, requestWords } from './header.js'
import { markListSelection, setSide } from './lists.js'
import { focusNode, render, select } from './map.js'
import { composerHtml, drawDetail, focusComposer, openFile, threadVisible, threadsHtml } from './drawer.js'
import { confirmModal } from './modal.js'

// ---------- review: drafts and threads from GitLab or GitHub ----------
const mrRef = () => ({ workspaceId: state.load?.workspace?.id ?? state.workspaceId, mr: state.model?.data.mr?.iid })
/** Reads the drafts and threads of the request and redraws the Review tab and the drawer. */
export async function loadReview() {
  if (!state.model?.data.mr) {
    state.review = null
    state.threadCounts = new Map()
    renderReview()
    return
  }
  const key = state.modelKey
  try {
    const answer = await host.orca.plugin.request('mr.review.state', mrRef(), { timeoutMs: 60000 })
    if (key !== state.modelKey) return
    if (!answer?.ok) throw Object.assign(new Error(answer?.error?.message ?? 'no answer'), { code: answer?.error?.code })
    state.review = {
      drafts: answer.drafts,
      discussions: answer.discussions,
      refs: answer.refs,
      draftsError: answer.draftsError,
      events: answer.events ?? ['COMMENT']
    }
    state.reviewError = null
  } catch (error) {
    if (key !== state.modelKey) return
    state.reviewError = String(/** @type {Error} */ (error).message ?? error)
  }
  state.threadCounts = state.review ? reviewView.threadCounts(state.model.files, state.review.discussions) : new Map()
  renderReview()
  render()
  drawDetail()
}
function reviewMsg(/** @type {string} */ text, /** @type {'ok'|'err'|''} */ kind = '') {
  getElement('#reviewMsg').innerHTML = text
    ? `<div class="note ${kind === 'err' ? 'err-note' : kind === 'ok' ? 'ok-note' : ''}">${viewLogic.escapeHtml(text)}</div>`
    : ''
}
function draftWhere(/** @type {any} */ draft) {
  if (draft.replyTo) return 'Reply to a thread'
  const position = draft.position
  if (!position) return draft.id < 0 && provider() === 'github' ? 'General comment (review summary)' : 'General comment'
  const file = position.new_path ?? position.old_path
  if (position.position_type === 'file') return `${file} (whole file)`
  return `${file}:${position.new_line ?? `${position.old_line} (old)`}`
}
/** Draws the Review tab: drafts, the general comment, threads per file and the conversation. */
export function renderReview() {
  const review = state.review
  const draftCount = review?.drafts.length ?? 0
  const has = !!state.model?.data.mr
  getElement('#draftCount').textContent = !has
    ? 'Comments need a merge or pull request.'
    : state.reviewError
      ? ''
      : `${draftCount} draft${draftCount === 1 ? '' : 's'} pending`
  getElement('#reviewHint').innerHTML =
    provider() === 'github'
      ? 'Comments go into your <b>pending review</b> on GitHub: only you see them until you submit the review (GitHub keeps one pending review per person and PR, also the one you started on github.com). Click a line number in a diff to comment on it (Shift-click: a range).'
      : 'Comments are saved as GitLab <b>draft notes</b>: only you see them until you submit the review. Click a line number in a diff to comment on it (Shift-click: a range).'
  getElement('#submitReview').title = `Publish all your draft comments on ${requestWords().host} (asks first)`
  getElement('#reviewRefresh').title = `Reload drafts and threads from ${requestWords().host}`
  ;/** @type {HTMLButtonElement} */ (getElement('#submitReview')).disabled = !draftCount
  getElement('#submitReview').textContent = draftCount ? `Submit review (${draftCount})` : 'Submit review'
  getElement('#reviewBtn').textContent = draftCount ? `💬 Review (${draftCount})` : '💬 Review'
  getElement('#reviewTab').textContent = draftCount ? `Review (${draftCount})` : 'Review'
  if (!has) {
    getElement('#draftList').innerHTML = ''
    getElement('#threadList').innerHTML = ''
    return
  }
  if (state.reviewError) {
    getElement('#draftList').innerHTML = `<div class="note err-note">${viewLogic.escapeHtml(state.reviewError)}</div>`
    getElement('#threadList').innerHTML = ''
    return
  }
  if (!review) {
    getElement('#draftList').innerHTML = '<p class="hint">Loading…</p>'
    return
  }
  const byPath = new Map((state.model?.files ?? []).map((/** @type {any} */ file) => [file.path, file]))
  getElement('#draftList').innerHTML =
    (review.draftsError ? `<div class="note err-note">${viewLogic.escapeHtml(review.draftsError)}</div>` : '') +
    (draftCount
      ? review.drafts
          .map((draft) => {
            const file = draft.position ? (byPath.get(draft.position.new_path) ?? byPath.get(draft.position.old_path)) : null
            return `<div class="draft-row"><div class="hint">${file ? `<a data-goto-file="${viewLogic.escapeHtml(file.id)}">${viewLogic.escapeHtml(draftWhere(draft))}</a>` : viewLogic.escapeHtml(draftWhere(draft))}</div>${state.composer?.draftId === draft.id && state.composer.place === 'tab' ? composerHtml('tab') : reviewView.draftHtml(draft)}</div>`
          })
          .join('')
      : '<p class="hint">No drafts. Click a line number in a file diff to start one.</p>')
  getElement('#generalBox').innerHTML =
    state.composer?.kind === 'general'
      ? composerHtml('tab')
      : `<button id="generalBtn" ${has ? '' : 'disabled'}>${provider() === 'github' ? 'Write a general comment (review summary)…' : `Write a comment on the ${requestWords().short}…`}</button>`
  const generalButton = document.getElementById('generalBtn')
  if (generalButton)
    generalButton.onclick = () => {
      state.composer = { kind: 'general', place: 'tab', label: `General comment on the ${requestWords().short}`, text: '' }
      renderReview()
      focusComposer()
    }
  const threads = review.discussions.filter(threadVisible)
  const general = threads.filter((thread) => !thread.position)
  const onFiles = threads.filter((thread) => thread.position)
  const resolved = review.discussions.filter((discussion) => discussion.resolved).length
  const open = review.discussions.filter((discussion) => discussion.resolvable && !discussion.resolved).length
  let html = `<div class="hint">${open} open, ${resolved} resolved${!state.showResolved && resolved ? ' (resolved hidden)' : ''}</div>`
  if (general.length) html += `<h3 class="sub">On the ${requestWords().short}</h3>${threadsHtml(general, 'tab')}`
  if (onFiles.length) {
    html += '<h3 class="sub">On files</h3>'
    for (const thread of onFiles) {
      const position = thread.position
      const file = byPath.get(position.new_path) ?? byPath.get(position.old_path)
      html += `<div class="thread-ref">${file ? `<a data-goto-file="${viewLogic.escapeHtml(file.id)}" data-goto-thread="${viewLogic.escapeHtml(thread.id)}">${viewLogic.escapeHtml(position.new_path ?? position.old_path)}:${position.new_line ?? position.old_line ?? ''}</a>` : `<code>${viewLogic.escapeHtml(position.new_path ?? position.old_path)}</code> <span class="hint">(not in this diff)</span>`} ${thread.resolved ? '<span class="badge ok">resolved</span>' : thread.resolvable ? '<span class="badge warn">open</span>' : ''} <span class="hint">${viewLogic.escapeHtml(thread.notes[0].author ?? '')}: ${viewLogic.escapeHtml(viewLogic.truncate(thread.notes[0].body.replace(/\s+/g, ' '), 90))}</span></div>`
    }
  }
  if (!threads.length) html += '<p class="hint">No threads.</p>'
  getElement('#threadList').innerHTML = html
  markListSelection(false)
  const page = /** @type {HTMLElement} */ (getElement('[data-page="review"]'))
  page.querySelectorAll('[data-goto-file]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      const id = /** @type {string} */ (/** @type {HTMLElement} */ (link).dataset.gotoFile)
      select(id)
      openFile(id)
      focusNode(id)
      const tid = /** @type {HTMLElement} */ (link).dataset.gotoThread
      if (tid)
        requestAnimationFrame(() =>
          getElement('#pBody')
            .querySelector(`[data-thread="${CSS.escape(tid)}"]`)
            ?.scrollIntoView({ block: 'center' })
        )
    }
  })
  wireThreads(page, 'tab', null)
  wireComposer(page)
}
/** Reply / resolve on threads and edit / delete on drafts, in the drawer or the Review tab. */
export function wireThreads(/** @type {Element} */ root, /** @type {string} */ place, /** @type {any} */ file) {
  root.querySelectorAll('[data-reply]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => {
      state.composer = {
        kind: 'reply',
        place,
        discussionId: /** @type {HTMLElement} */ (button).dataset.reply,
        label: 'Reply (draft)',
        text: ''
      }
      redrawComments()
      focusComposer()
    }
  })
  root.querySelectorAll('[data-resolve]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () =>
      void resolveThread(
        /** @type {string} */ (/** @type {HTMLElement} */ (button).dataset.resolve),
        /** @type {HTMLElement} */ (button).dataset.to === '1'
      )
  })
  root.querySelectorAll('[data-edit-draft]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => {
      const id = Number(/** @type {HTMLElement} */ (button).dataset.editDraft)
      const draft = state.review?.drafts.find((candidate) => candidate.id === id)
      if (!draft) return
      state.composer = {
        kind: 'edit',
        place,
        draftId: id,
        discussionId: draft.replyTo ?? undefined,
        fileId: file?.id,
        label: `Edit draft · ${draftWhere(draft)}`,
        text: draft.note
      }
      if (draft.position && place === 'drawer' && file) {
        const at = reviewView.placeOnFile(file, [], [draft], state.model?.data.refs.head ?? '')
        if (!at.at.size) state.composer.place = 'tab' // a file-level draft: edit it in the Review tab
      }
      redrawComments()
      focusComposer()
    }
  })
  root.querySelectorAll('[data-del-draft]').forEach((button) => {
    ;/** @type {HTMLElement} */ (button).onclick = () => void deleteDraft(Number(/** @type {HTMLElement} */ (button).dataset.delDraft))
  })
  root.querySelectorAll('.md a[data-href]').forEach((link) => {
    ;/** @type {HTMLElement} */ (link).onclick = () => {
      const url = /** @type {HTMLElement} */ (link).dataset.href
      if (url && host.orca?.shell?.openExternal) void host.orca.shell.openExternal(url).catch(() => {})
    }
  })
}
function redrawComments() {
  drawDetail()
  renderReview()
}
/** Wires a comment box: write / preview tabs, Cmd+Enter, save, cancel. */
export function wireComposer(/** @type {Element} */ root) {
  const box = root.querySelector('[data-composer]')
  if (!box || !state.composer) return
  const textarea = /** @type {HTMLTextAreaElement} */ (box.querySelector('[data-cm-text]'))
  const preview = /** @type {HTMLElement} */ (box.querySelector('[data-cm-preview]'))
  textarea.oninput = () => {
    if (state.composer) state.composer.text = textarea.value
  }
  textarea.onkeydown = (event) => {
    if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') /** @type {HTMLElement} */ (box.querySelector('[data-cm-save]')).click()
  }
  box.querySelectorAll('[data-cm-tab]').forEach((tab) => {
    ;/** @type {HTMLElement} */ (tab).onclick = () => {
      const showPreview = /** @type {HTMLElement} */ (tab).dataset.cmTab === 'preview'
      box.querySelectorAll('[data-cm-tab]').forEach((other) => other.classList.toggle('sel', other === tab))
      preview.innerHTML = showPreview ? reviewView.markdownHtml(textarea.value) || '<p class="hint">Nothing to preview.</p>' : ''
      preview.hidden = !showPreview
      textarea.hidden = showPreview
    }
  })
  ;/** @type {HTMLElement} */ (box.querySelector('[data-cm-cancel]')).onclick = () => {
    state.composer = null
    state.lineSelection = null
    redrawComments()
  }
  ;/** @type {HTMLElement} */ (box.querySelector('[data-cm-save]')).onclick = () =>
    void saveComment(/** @type {HTMLInputElement|null} */ (box.querySelector('[data-cm-resolve]'))?.checked ?? false)
}
async function saveComment(/** @type {boolean} */ resolve) {
  const composer = state.composer
  if (!composer || composer.busy) return
  if (!composer.text?.trim()) {
    composer.error = 'Write a comment first.'
    redrawComments()
    return
  }
  composer.busy = true
  composer.error = ''
  redrawComments()
  /** @type {any} */
  const input = { ...mrRef(), key: state.modelKey, note: composer.text, kind: composer.kind === 'edit' ? 'general' : composer.kind }
  if (composer.draftId) input.draftId = composer.draftId
  if (composer.kind === 'line') Object.assign(input, { fileId: composer.fileId, start: composer.a, end: composer.b })
  if (composer.kind === 'file') input.fileId = composer.fileId
  if (composer.kind === 'reply') Object.assign(input, { discussionId: composer.discussionId, resolve })
  try {
    const answer = await host.orca.plugin.request('mr.draft.save', input, { timeoutMs: 60000 })
    if (!answer?.ok) {
      composer.busy = false
      composer.error = `${answer?.error?.message ?? 'Not saved.'}${answer?.error?.hint ? ` ${answer.error.hint}` : ''}`
      redrawComments()
      return
    }
    state.composer = null
    state.lineSelection = null
    reviewMsg(
      answer.warning ? `Draft saved. ${answer.warning}` : 'Draft saved (only you see it until you submit the review).',
      answer.warning ? '' : 'ok'
    )
    if (answer.warning) getElement('#pMsg').textContent = answer.warning
    await loadReview()
  } catch (error) {
    composer.busy = false
    composer.error = String(/** @type {Error} */ (error).message ?? error)
    redrawComments()
  }
}
async function deleteDraft(/** @type {number} */ id) {
  const draft = state.review?.drafts.find((candidate) => candidate.id === id)
  if (!draft) return
  if (
    !(await confirmModal(
      `<b>Delete this draft?</b><div class="md quote">${reviewView.markdownHtml(draft.note)}</div>`,
      'Delete draft',
      true
    ))
  )
    return
  const answer = await host.orca.plugin
    .request('mr.draft.delete', { ...mrRef(), id }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  reviewMsg(answer?.ok ? 'Draft deleted.' : `Could not delete: ${answer?.error?.message}`, answer?.ok ? 'ok' : 'err')
  await loadReview()
}
async function resolveThread(/** @type {string} */ id, /** @type {boolean} */ resolved) {
  const thread = state.review?.discussions.find((candidate) => candidate.id === id)
  const first = thread?.notes[0]
  const ok = await confirmModal(
    `<b>${resolved ? 'Resolve' : 'Reopen'} this thread on ${requestWords().host} now?</b><p>This is not part of your draft review: it changes the thread for everyone at once.</p>${first ? `<div class="quote"><b>${viewLogic.escapeHtml(first.authorName ?? first.author ?? '')}</b>: ${viewLogic.escapeHtml(viewLogic.truncate(first.body, 300))}</div>` : ''}`,
    resolved ? 'Resolve thread' : 'Reopen thread'
  )
  if (!ok) return
  const answer = await host.orca.plugin
    .request('mr.discussion.resolve', { ...mrRef(), discussionId: id, resolved }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  const message = answer?.ok ? `Thread ${resolved ? 'resolved' : 'reopened'}.` : `Could not change the thread: ${answer?.error?.message}`
  reviewMsg(message, answer?.ok ? 'ok' : 'err')
  getElement('#pMsg').textContent = message
  await loadReview()
}
async function submitReview() {
  if (!state.model?.data.mr) return
  const pre = await host.orca.plugin
    .request('mr.review.preview', { ...mrRef(), key: state.modelKey }, { timeoutMs: 60000 })
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  if (!pre?.ok) return reviewMsg(`Could not read your drafts: ${pre?.error?.message}`, 'err')
  if (!pre.items.length) return reviewMsg('No drafts to publish.')
  const words = requestWords()
  const html = `<b>Publish ${pre.items.length} comment${pre.items.length > 1 ? 's' : ''} on ${words.short} ${viewLogic.requestRef(provider(), state.model.data.mr.iid)}?</b><p class="hint">Everyone on the ${words.short} will see ${pre.items.length > 1 ? 'them' : 'it'} and get notified. This is exactly what will be posted:</p>${pre.warnings.map((/** @type {string} */ warning) => `<div class="note">${viewLogic.escapeHtml(warning)}</div>`).join('')}<ol class="publish-list">${pre.items
    .map(
      (/** @type {any} */ i) =>
        `<li><div class="hint">${viewLogic.escapeHtml(i.where)}${i.outdated ? ' · <b>outdated position</b>' : ''}${i.resolve ? ' · resolves the thread' : ''}</div><div class="md quote">${reviewView.markdownHtml(i.note)}</div></li>`
    )
    .join('')}</ol>${reviewView.submitEventHtml(pre.events ?? ['COMMENT'])}`
  if (!(await confirmModal(html, `Publish ${pre.items.length} comment${pre.items.length > 1 ? 's' : ''}`))) return
  const event =
    /** @type {HTMLInputElement|null} */ (getElement('#modalBody').querySelector('[name="reviewEvent"]:checked'))?.value ?? 'COMMENT'
  getElement('#submitReview').setAttribute('disabled', '')
  const answer = await host.orca.plugin
    .request(
      'mr.review.publish',
      { ...mrRef(), key: state.modelKey, ids: pre.items.map((/** @type {any} */ i) => i.id), event },
      { timeoutMs: 120000 }
    )
    .catch((/** @type {any} */ error) => ({ ok: false, error: { message: error.message } }))
  const outcome = event === 'APPROVE' ? ' and approved' : event === 'REQUEST_CHANGES' ? ', requesting changes' : ''
  reviewMsg(
    answer?.ok
      ? `Published ${answer.published} comment${answer.published > 1 ? 's' : ''} on ${words.host}${outcome}.${(answer.warnings ?? []).length ? ` ${answer.warnings.join(' ')}` : ''}`
      : `Not published: ${answer?.error?.message}`,
    answer?.ok ? ((answer.warnings ?? []).length ? 'err' : 'ok') : 'err'
  )
  await loadReview()
}
function showTab(/** @type {string} */ tab) {
  setSide(true)
  document
    .querySelectorAll('.tab')
    .forEach((tabButton) => tabButton.classList.toggle('sel', /** @type {HTMLElement} */ (tabButton).dataset.tab === tab))
  document.querySelectorAll('.tabpage').forEach((page) => {
    const element = /** @type {HTMLElement} */ (page)
    element.hidden = element.dataset.page !== tab
  })
}

/** Wires this part's controls (called once by main.js, in page order). */
export function wireReviewPanel() {
  getElement('#submitReview').onclick = () => void submitReview()
  getElement('#reviewRefresh').onclick = () => void loadReview()
  getElement('#showResolved').onchange = (event) => {
    state.showResolved = /** @type {HTMLInputElement} */ (event.target).checked
    redrawComments()
  }
  getElement('#reviewBtn').onclick = () => showTab('review')
  getElement('#riskBtn').onclick = () => showTab('risks')
}
