// The panel <-> worker contract. The panel is plain JavaScript (src/view), so this file types the
// worker side and documents what the panel sends and receives.
export {}

export type LoadInput = {
  /** The focused workspace's id from `workspace.changed` / `workspace.readContext`; omitted: ask Orca. */
  workspaceId?: string | null
  mode?: 'auto' | 'mr' | 'branch'
  mr?: number | null
  baseRef?: string | null
  /** Rebuild even when the model for this head SHA is cached. */
  force?: boolean
}

export type LoadError = { code: string; message: string; hint?: string }
export type MrRef = { workspaceId?: string | null; mr: number }
export type Answer<T> = ({ ok: true } & T) | { ok: false; error: LoadError }

export type LoadOutput =
  | {
      ok: true
      key: string
      chunks: number
      size: number
      cached: boolean
      ms: number
      workspace: { id: string | null; name: string; path: string; branch: string | null }
      repo: { root: string; branch: string | null; head: string }
      remote: { host: string; projectPath: string; provider: 'gitlab' | 'github' | null } | null
      target: { mode: 'mr' | 'branch'; base: string; head: string; mr: number | null; baseRef?: string }
      /** Which compiler built the symbols; null: files-only model. */
      typescript: { version: string; path: string; source: 'workspace' | 'main checkout' | 'worktree' | 'global'; from: string } | null
      notes: string[]
      /** What fetching before the load did; null: not fetched (no remote, or turned off). */
      fetch: { ok: boolean; ms: number; refs: string[]; error?: string; skipped?: boolean; what: string } | null
      /** The workspace is on the MR's branch but not at its head. */
      checkout: { behind: number; ahead: number; clean: boolean; upstream: string | null; canUpdate: boolean; why: string | null } | null
      alternatives: { iid: number; title: string; target: string }[]
    }
  | { ok: false; error: LoadError; workspace?: { id: string | null; name: string; path: string; branch: string | null } | null }

declare module 'orca' {
  interface PluginRequests {
    /** Resolves the workspace's MR (or the branch fallback) and builds or reuses its model. */
    'mr.load': { input: LoadInput; output: LoadOutput }
    /** The workspaces that are Git work trees on this machine, with their branch's open MR / PR when
     *  `withMrs` (one glab or gh list per project, cached two minutes). `focusedId` is the focused
     *  workspace when it is one of them, else null (a bot chat or a plain folder). */
    'mr.workspaces': {
      input: { withMrs?: boolean; refresh?: boolean }
      output: {
        workspaces: {
          id: string
          name: string
          project: string
          path: string
          branch: string | null
          lastActivityAt: number | null
          provider: 'gitlab' | 'github' | null
          mr: { iid: number; title: string; target: string } | null
        }[]
        focusedId: string | null
        mrsKnown: boolean
        mrFailed: string[]
      }
    }
    /** One slice of the model JSON (`chunks` from `mr.load`), so each answer stays under 1 MiB. */
    'mr.chunk': { input: { key: string; index: number }; output: { data: string } | { error: LoadError } }
    /** Opens a file of the workspace in Orca's editor. */
    'mr.openFile': {
      input: { workspaceId?: string | null; path: string; line?: number | null; head?: string | null }
      output: { opened: boolean; message?: string; code?: string; via?: 'orca-cli' | 'plugin-api'; line?: number | null }
    }
    // ----- review flow. GitLab (glab): writes only to this MR's draft notes, bulk publish and thread
    // resolve. GitHub (gh): only to the person's pending review of this PR, its submit, and resolving
    // threads. `mr` is the MR iid or PR number. -----
    /** The person's drafts, the request's threads and its current diff refs; `events`: how a review
     *  can be submitted (GitLab: COMMENT; GitHub: COMMENT, APPROVE, REQUEST_CHANGES). */
    'mr.review.state': {
      input: MrRef
      output: Answer<{
        drafts: unknown[]
        discussions: unknown[]
        draftsError: string | null
        refs: unknown
        provider: 'gitlab' | 'github'
        events: string[]
      }>
    }
    /** Creates (or with `draftId` edits) a draft note: on lines `start`..`end` ({hunk, line} indices
     *  into the model file's hunks), a whole file, the MR, or a reply to a thread. */
    'mr.draft.save': {
      input: MrRef & {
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
      output: Answer<{ draft: unknown; warning: string | null }>
    }
    'mr.draft.delete': { input: MrRef & { id: number }; output: Answer<object> }
    /** What Submit review would publish, read fresh, with warnings when the MR head moved. */
    'mr.review.preview': {
      input: MrRef & { key?: string }
      output: Answer<{
        items: { id: number; where: string; note: string; outdated: boolean; resolve: boolean }[]
        warnings: string[]
        head: string
        provider: 'gitlab' | 'github'
        events: string[]
      }>
    }
    /** Publishes all drafts, only when `ids` is exactly the set the confirmation showed. GitHub:
     *  submits the pending review with `event` (default COMMENT). */
    'mr.review.publish': {
      input: MrRef & { key?: string; ids: number[]; event?: 'COMMENT' | 'APPROVE' | 'REQUEST_CHANGES' }
      output: Answer<{ published: number; warnings: string[] }>
    }
    'mr.discussion.resolve': { input: MrRef & { discussionId: string; resolved: boolean }; output: Answer<object> }
    // ----- AI risk analysis (local `claude -p`, only on request) -----
    'mr.risk.get': {
      input: { key: string; workspaceId?: string | null }
      output: Answer<{ result: unknown; running: unknown; error: LoadError | null; plan: unknown; model: string; effort: string }>
    }
    /** Starts the analysis in the background; progress and the end arrive as `mr.risk.progress`. */
    'mr.risk.run': {
      input: { key: string; workspaceId?: string | null; force?: boolean }
      output: Answer<{ started: boolean; running?: boolean; cached?: boolean }>
    }
    /** The request's current head SHA (the panel's timer compares it with the loaded one). */
    'mr.headCheck': { input: MrRef; output: Answer<{ head: string; base: string }> }
    /** Fast-forwards the checkout to the request's head, only when clean and tracking its branch. */
    'mr.updateCheckout': { input: MrRef; output: Answer<{ updated: boolean; message: string }> }
    'mr.risk.cancel': { input: { key: string }; output: Answer<{ cancelled: boolean }> }
    // ----- Flow (alpha): the call graph of the loaded review, built in a worker thread -----
    /** The state of the Flow graph for a model key: off (setting), none, running, done (with chunks), failed, cancelled. */
    'flow.get': {
      input: { key: string }
      output: Answer<{
        enabled: boolean
        state: string
        fkey?: string
        chunks?: number
        size?: number
        cached?: boolean
        stage?: string
        detail?: string
        ms?: number
        error?: LoadError | null
        scope?: string
      }>
    }
    /** Starts building it (cached per head SHA and scope); progress arrives as `flow.progress`. */
    'flow.build': { input: { key: string; force?: boolean }; output: Answer<{ started: boolean; running?: boolean; cached?: boolean }> }
    'flow.cancel': { input: { key: string }; output: Answer<{ cancelled: boolean }> }
    /** One slice of the finished graph JSON. */
    'flow.chunk': { input: { fkey: string; index: number }; output: { data: string } | { error: LoadError } }
  }
  interface PluginPanelEvents {
    /** Where a running `mr.load` is. */
    'mr.progress': { stage: string; detail?: string }
    /** A risk analysis moved on: `state` running | done | failed | cancelled. */
    'mr.risk.progress': { key: string; state: string; stage: string; done: number; total: number; error?: LoadError }
    /** A Flow build moved on: `state` running | done | failed | cancelled. */
    'flow.progress': { key: string; state: string; stage?: string; detail?: string; ms?: number; error?: LoadError }
  }
}
