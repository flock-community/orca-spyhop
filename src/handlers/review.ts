// Worker handlers for the review: the person's drafts and the request's threads on GitLab (draft
// notes) or GitHub (the pending review), saving, deleting and publishing drafts, resolving threads,
// the head check and fast-forwarding the checkout. Writes go only through the providers' allowlists.
import type { OrcaWorkerApi } from 'orca/worker'
import { ReviewError } from '../core/exec.ts'
import * as gitlab from '../core/gitlab.ts'
import type { SubmitEvent } from '../core/provider.ts'
import { updateCheckout } from '../core/fetch.ts'
import type { ReviewModel } from '../core/types.ts'
import type { HandlerKit, MrRef } from './context.ts'

/** Registers the review handlers: state, draft save / delete, preview, publish, resolve, head check and update checkout. */
export function registerReviewHandlers(orca: OrcaWorkerApi, kit: HandlerKit) {
  const { hostFor, saveSummaries, modelFor, fileOf, wrap } = kit
  // ---------- review: read ----------
  orca.panels.handle(
    'mr.review.state',
    wrap(async (input: MrRef) => {
      const target = await hostFor(input)
      let discussions: gitlab.Discussion[]
      try {
        discussions = target.provider.listThreads(target.iid)
      } catch (error) {
        throw target.provider.error(error, `Could not read the ${target.words.short} threads`)
      }
      let drafts: gitlab.Draft[] = []
      let draftsError: string | null = null
      try {
        drafts = target.provider.listDrafts(target.iid, discussions)
      } catch (error) {
        draftsError = target.provider.error(error, 'Could not read your draft comments').message
      }
      return {
        drafts,
        discussions,
        draftsError,
        refs: target.provider.currentRefs(target.iid),
        provider: target.provider.kind,
        events: target.provider.events
      }
    }) as never
  )

  // ---------- review: drafts ----------
  type SaveInput = MrRef & {
    key: string
    kind: 'line' | 'file' | 'general' | 'reply'
    fileId?: string
    start?: { h: number; i: number }
    end?: { h: number; i: number }
    discussionId?: string
    resolve?: boolean
    note: string
    draftId?: number
  }
  orca.panels.handle(
    'mr.draft.save',
    wrap(async (input: SaveInput) => {
      const note = String(input.note ?? '').trim()
      if (!note) throw new ReviewError('empty', 'Write a comment first.')
      const target = await hostFor(input)
      const max = target.provider.kind === 'github' ? 65_536 : 100_000
      if (note.length > max)
        throw new ReviewError(
          'too_long',
          `The comment is longer than ${target.words.host} allows (${max.toLocaleString('en')} characters).`
        )
      const what = `${target.words.host} refused the draft comment`
      if (input.draftId != null) {
        if (!Number.isInteger(input.draftId)) throw new ReviewError('bad_draft', 'Not a draft id.')
        try {
          return { draft: target.provider.updateDraft(target.iid, input.draftId, note), warning: null }
        } catch (error) {
          throw target.provider.error(error, 'Could not save the draft')
        } finally {
          await saveSummaries(target.provider)
        }
      }
      if (input.kind === 'general' || input.kind === 'reply') {
        if (input.kind === 'reply' && (!input.discussionId || !target.provider.validThreadId(input.discussionId)))
          throw new ReviewError('bad_discussion', 'Not a discussion id.')
        try {
          return input.kind === 'general'
            ? target.provider.createDraft(target.iid, { kind: 'general', note })
            : target.provider.createDraft(target.iid, { kind: 'reply', note, threadId: input.discussionId!, resolve: !!input.resolve })
        } catch (error) {
          throw target.provider.error(error, what)
        } finally {
          await saveSummaries(target.provider)
        }
      }
      const model = modelFor(input.key)
      const modelFile = fileOf(model, String(input.fileId))
      const paths = gitlab.pathsOf(modelFile)
      // positions need the request's current diff refs: read them now, not from when the panel loaded
      const now = target.provider.currentRefs(target.iid)
      const moved = !gitlab.sameRefs(now, model.refs)
      const show = (rev: string, file: string) => {
        try {
          return target.run('git', ['show', `${rev}:${file}`], target.repo.root)
        } catch {
          return null
        }
      }
      const changed = `The ${target.words.short} changed since the panel loaded (head ${model.refs.head.slice(0, 8)} → ${now.head_sha.slice(0, 8)})`
      const join = (left: string | null, right: string | null) => [left, right].filter(Boolean).join(' ') || null
      if (input.kind === 'file') {
        const warning = moved ? `${changed}; the comment is on the file in the new version.` : null
        try {
          const created = target.provider.createDraft(target.iid, { kind: 'file', note, refs: now, paths })
          return { draft: created.draft, warning: join(warning, created.warning) }
        } catch (error) {
          throw target.provider.error(error, what)
        } finally {
          await saveSummaries(target.provider)
        }
      }
      if (!input.start) throw new ReviewError('bad_line', 'Pick a line first.')
      const startLine = gitlab.lineAt(modelFile, input.start)
      const endLine =
        input.end && (input.end.h !== input.start.h || input.end.i !== input.start.i) ? gitlab.lineAt(modelFile, input.end) : startLine
      if (input.end && input.end.h !== input.start.h) throw new ReviewError('bad_range', 'A comment range must stay inside one hunk.')
      let warning: string | null = null
      if (moved) {
        const gone = [startLine, endLine].filter((lineRef) => !gitlab.lineStillThere(show, now, paths, lineRef))
        if (gone.length) {
          const lineRef = gone[0]
          throw new ReviewError(
            'head_moved',
            `${changed} and ${paths.new_path} line ${lineRef.type === 'old' ? `${lineRef.oldLine} (old)` : lineRef.newLine} is no longer the same there.`,
            'Refresh the panel (⟳; fetch first if the commits are missing) and comment on the new version. Your text is kept in the box.'
          )
        }
        warning = `${changed}; the line is unchanged, so the comment is placed on the new version.`
      }
      try {
        const created = target.provider.createDraft(target.iid, { kind: 'line', note, refs: now, paths, start: startLine, end: endLine })
        return { draft: created.draft, warning: join(warning, created.warning) }
      } catch (error) {
        throw target.provider.error(error, what)
      }
    }) as never
  )

  orca.panels.handle(
    'mr.draft.delete',
    wrap(async (input: MrRef & { id: number }) => {
      if (!Number.isInteger(input.id)) throw new ReviewError('bad_draft', 'Not a draft id.')
      const target = await hostFor(input)
      try {
        target.provider.deleteDraft(target.iid, input.id)
      } catch (error) {
        throw target.provider.error(error, 'Could not delete the draft')
      } finally {
        await saveSummaries(target.provider)
      }
      return {}
    }) as never
  )

  /** What "Submit review" would publish, read fresh from the host, with outdated-position warnings. */
  async function preview(input: MrRef & { key?: string }) {
    const target = await hostFor(input)
    let drafts: gitlab.Draft[]
    let refs: gitlab.DiffRefs
    try {
      drafts = target.provider.listDrafts(target.iid)
      refs = target.provider.currentRefs(target.iid)
    } catch (error) {
      throw target.provider.error(error, 'Could not read your drafts')
    }
    let model: ReviewModel | null
    try {
      model = input.key ? modelFor(input.key) : null
    } catch {
      model = null
    }
    const warnings: string[] = []
    if (model && !gitlab.sameRefs(refs, model.refs))
      warnings.push(
        `The ${target.words.short} changed since the panel loaded (head ${model.refs.head.slice(0, 8)} → ${refs.head_sha.slice(0, 8)}). Refresh to see the new diff.`
      )
    const items = drafts.map((draft) => {
      const outdated = !!draft.position?.head_sha && draft.position.head_sha !== refs.head_sha
      return {
        id: draft.id,
        where:
          draft.id < 0 && target.provider.kind === 'github'
            ? 'review summary (general comment)'
            : gitlab.whereText(draft.position, draft.replyTo),
        note: draft.note,
        outdated,
        resolve: draft.resolveDiscussion
      }
    })
    const old = items.filter((i) => i.outdated).length
    if (old)
      warnings.push(
        `${old} draft${old > 1 ? 's were' : ' was'} written on an older version of the ${target.words.short}; ${target.words.host} will show ${old > 1 ? 'them' : 'it'} on that version (outdated).`
      )
    return { x: target, items, refs, warnings }
  }
  orca.panels.handle(
    'mr.review.preview',
    wrap(async (input: MrRef & { key?: string }) => {
      const previewed = await preview(input)
      return {
        items: previewed.items,
        warnings: previewed.warnings,
        head: previewed.refs.head_sha,
        provider: previewed.x.provider.kind,
        events: previewed.x.provider.events
      }
    }) as never
  )
  orca.panels.handle(
    'mr.review.publish',
    wrap(async (input: MrRef & { key?: string; ids: number[]; event?: SubmitEvent }) => {
      const previewed = await preview(input)
      const event: SubmitEvent = input.event ?? 'COMMENT'
      if (!previewed.x.provider.events.includes(event))
        throw new ReviewError(
          'bad_event',
          `${previewed.x.words.host} reviews here can only be submitted as ${previewed.x.provider.events.join(', ')}.`
        )
      const want = [...(input.ids ?? [])].sort((left, right) => left - right).join(',')
      const have = previewed.items
        .map((i) => i.id)
        .sort((left, right) => left - right)
        .join(',')
      // an approval may go without comments; anything else needs exactly the confirmed drafts
      if (!(event === 'APPROVE' && !want && !have) && (!want || want !== have))
        throw new ReviewError(
          'conflict',
          'Your drafts changed since the confirmation was shown. Nothing was published; check the list and submit again.'
        )
      let warnings: string[]
      try {
        warnings = previewed.x.provider.submit(previewed.x.iid, event).warnings
      } catch (error) {
        throw previewed.x.provider.error(error, `${previewed.x.words.host} did not publish the review`)
      } finally {
        await saveSummaries(previewed.x.provider)
      }
      orca.log(`published ${previewed.items.length} drafts on ${previewed.x.label}${event !== 'COMMENT' ? ` (${event})` : ''}`)
      return { published: previewed.items.length, warnings }
    }) as never
  )
  orca.panels.handle(
    'mr.discussion.resolve',
    wrap(async (input: MrRef & { discussionId: string; resolved: boolean }) => {
      const target = await hostFor(input)
      const id = String(input.discussionId)
      if (!target.provider.validThreadId(id)) throw new ReviewError('bad_discussion', 'Not a discussion id.')
      try {
        target.provider.setResolved(target.iid, id, !!input.resolved)
      } catch (error) {
        throw target.provider.error(error, `Could not ${input.resolved ? 'resolve' : 'reopen'} the thread`)
      }
      return {}
    }) as never
  )

  // ---------- request head: timer check and fast-forward ----------
  orca.panels.handle(
    'mr.headCheck',
    wrap(async (input: MrRef) => {
      const target = await hostFor(input)
      const diffRefs = target.provider.currentRefs(target.iid)
      return { head: diffRefs.head_sha, base: diffRefs.base_sha }
    }) as never
  )
  orca.panels.handle(
    'mr.updateCheckout',
    wrap(async (input: MrRef) => {
      const target = await hostFor(input)
      const info = target.provider.getRequest(target.iid)
      const head = info.refs.head_sha
      if (!head || !info.source) throw new ReviewError('no_diff_refs', `${target.words.host} did not give the ${target.words.short} head.`)
      if (target.repo.branch !== info.source)
        return {
          updated: false,
          message: `Not updated: the workspace is on ${target.repo.branch ?? 'a detached HEAD'}, not the ${target.words.short} branch ${info.source}.`
        }
      const result = updateCheckout(
        target.run,
        target.repo.root,
        target.repo.branch,
        head,
        info.fork ? null : `${target.remote.name}/${info.source}`
      )
      orca.log(`mr.updateCheckout: ${result.message}`)
      return { updated: result.ok, message: result.message }
    }) as never
  )
}
