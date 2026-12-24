// Review comments: GitLab positions for added / removed / context lines and renamed files, the
// glab write guard, and the worker's draft / publish / resolve handlers against a mocked GitLab.
// Nothing here talks to a real GitLab: glab is a fake (test/gitlab.ts).
import fs from 'node:fs'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker.ts'
import * as gitlab from '../src/core/gitlab.ts'
import { makeRun } from '../src/core/exec.ts'
import { makeFixtureRepo } from './fixture.ts'
import { mockGitlab } from './gitlab.ts'

const refs = { base_sha: 'b'.repeat(40), start_sha: 's'.repeat(40), head_sha: 'h'.repeat(40) }
const hunk = {
  header: '@@ -10,4 +10,5 @@ class X',
  lines: [
    [' ', 10, 10, 'keep'],
    ['-', 11, null, 'old line'],
    ['+', null, 11, 'new line'],
    ['+', null, 12, 'added line'],
    [' ', 12, 13, 'tail'],
    ['\\', null, null, '\\ No newline at end of file']
  ] as any
}

test('positions: GitLab counters, added / removed / context lines, ranges and line codes', () => {
  const lineRefs = gitlab.hunkLineRefs(hunk)
  assert.deepEqual(
    lineRefs.map((lineRef) => lineRef && [lineRef.type, lineRef.oldLine, lineRef.newLine, lineRef.oldPos, lineRef.newPos]),
    [
      ['context', 10, 10, 10, 10],
      ['old', 11, null, 11, 11],
      ['new', null, 11, 12, 11],
      ['new', null, 12, 12, 12],
      ['context', 12, 13, 12, 13],
      null
    ]
  )
  const paths = { old_path: 'src/a.ts', new_path: 'src/a.ts' }
  const added = gitlab.textPosition(refs, paths, lineRefs[2]!)
  assert.deepEqual(added, { ...refs, position_type: 'text', old_path: 'src/a.ts', new_path: 'src/a.ts', new_line: 11 })
  const removed = gitlab.textPosition(refs, paths, lineRefs[1]!)
  assert.equal(removed.old_line, 11)
  assert.equal('new_line' in removed, false)
  const contextPosition = gitlab.textPosition(refs, paths, lineRefs[0]!)
  assert.equal(contextPosition.old_line, 10)
  assert.equal(contextPosition.new_line, 10)
  // a range is anchored on its last line and carries line codes sha1(path)_old_new
  const range = gitlab.textPosition(refs, paths, lineRefs[1]!, lineRefs[3]!) as any
  assert.equal(range.new_line, 12)
  assert.equal(range.old_line, undefined)
  assert.match(range.line_range.start.line_code, /^[0-9a-f]{40}_11_11$/)
  assert.deepEqual({ ...range.line_range.start, line_code: 'x' }, { line_code: 'x', type: 'old', old_line: 11, new_line: null })
  assert.deepEqual({ ...range.line_range.end, line_code: 'x' }, { line_code: 'x', type: 'new', old_line: null, new_line: 12 })
  assert.equal(gitlab.lineCode('src/a.ts', lineRefs[4]!).split('_').slice(1).join('_'), '12_13')
  // renamed file: old_path stays the old name
  assert.deepEqual(gitlab.pathsOf({ path: 'lib/money.util.ts', oldPath: 'lib/price.util.ts' }), {
    old_path: 'lib/price.util.ts',
    new_path: 'lib/money.util.ts'
  })
  assert.deepEqual(gitlab.pathsOf({ path: 'lib/new.ts', oldPath: null }), { old_path: 'lib/new.ts', new_path: 'lib/new.ts' })
  assert.deepEqual(gitlab.filePosition(refs, paths), { ...refs, position_type: 'file', ...paths })
  // the confirmation text
  assert.equal(gitlab.whereText(range), 'src/a.ts:11-12')
  assert.equal(gitlab.whereText(removed), 'src/a.ts:11 (old)')
  assert.equal(gitlab.whereText(null), 'general comment')
  assert.equal(gitlab.whereText(null, 'abc'), 'reply to a thread')
})

test('head moved: a line keeps its place only when the same text is there in the new refs', () => {
  const lineRefs = gitlab.hunkLineRefs(hunk)
  const paths = { old_path: 'a.ts', new_path: 'a.ts' }
  const files: Record<string, string> = {
    [`${refs.head_sha}:a.ts`]: Array.from({ length: 12 }, (_, i) => (i === 10 ? 'new line' : `l${i + 1}`)).join('\n'),
    [`${refs.base_sha}:a.ts`]: Array.from({ length: 12 }, (_, i) => (i === 10 ? 'old line' : `l${i + 1}`)).join('\n')
  }
  const show = (rev: string, filePath: string) => files[`${rev}:${filePath}`] ?? null
  assert.equal(gitlab.lineStillThere(show, refs, paths, lineRefs[2]!), true)
  assert.equal(gitlab.lineStillThere(show, refs, paths, lineRefs[3]!), false, 'line 12 now says l12')
  assert.equal(gitlab.lineStillThere(show, refs, paths, lineRefs[1]!), true, 'old side is read at the base')
  assert.equal(
    gitlab.lineStillThere(() => null, refs, paths, lineRefs[2]!),
    false,
    'missing commit'
  )
})

test("glab writes: body through a private temp file, only this MR's review endpoints", () => {
  const seen: { args: string[]; body: string | null; mode: number | null }[] = []
  const glab = gitlab.makeGlab(
    (cmd, args) => {
      const i = args.indexOf('--input')
      const inputStat = i >= 0 ? fs.statSync(args[i + 1]) : null
      seen.push({ args, body: i >= 0 ? fs.readFileSync(args[i + 1], 'utf8') : null, mode: inputStat ? inputStat.mode & 0o777 : null })
      return '{"id":1}'
    },
    '/tmp',
    'gitlab.example.invalid'
  )
  glab.send('POST', 'projects/a%2Fb/merge_requests/7/draft_notes', { note: 'hi "there"' })
  assert.deepEqual(seen[0].args.slice(0, 5), ['api', '--hostname', 'gitlab.example.invalid', '-X', 'POST'])
  assert.equal(seen[0].args[seen[0].args.length - 1], 'projects/a%2Fb/merge_requests/7/draft_notes')
  assert.equal(seen[0].body, '{"note":"hi \\"there\\""}')
  assert.equal(seen[0].mode, 0o600)
  assert.ok(!fs.existsSync(seen[0].args[seen[0].args.indexOf('--input') + 1]), 'temp body removed')
  assert.ok(!seen[0].args.some((arg) => arg.includes('there')), 'the text never goes on the command line')
  for (const bad of [
    'projects/a%2Fb/merge_requests/7/notes',
    'projects/a%2Fb/merge_requests/7',
    'projects/a%2Fb/issues/1/notes',
    'projects/a%2Fb/merge_requests/7/approve',
    'projects/a%2Fb/merge_requests/7/discussions/xyz!'
  ]) {
    assert.throws(() => glab.send('POST', bad, {}), /Refusing/)
  }
  glab.send('PUT', 'projects/a%2Fb/merge_requests/7/discussions/0123abcd', { resolved: true })
  glab.send('DELETE', 'projects/a%2Fb/merge_requests/7/draft_notes/9')
  glab.send('POST', 'projects/a%2Fb/merge_requests/7/draft_notes/bulk_publish')
  assert.equal(seen.length, 4)
})

// ---------- the worker's handlers on the fixture repo ----------
function setup(options: { discussions?: unknown[]; rejectFilePositions?: boolean } = {}) {
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  const mergeRequest = {
    iid: 7,
    title: 'Shop items',
    description: 'Adds items.',
    web_url: 'https://gitlab.example.invalid/shop/web/-/merge_requests/7',
    source_branch: fixtureRepo.branch,
    target_branch: 'master',
    state: 'opened',
    draft: false,
    author: { username: 'dev' },
    project_id: 101,
    sha: fixtureRepo.head,
    diff_refs: { base_sha: fixtureRepo.base, head_sha: fixtureRepo.head, start_sha: fixtureRepo.base }
  }
  const mockedGitlab = mockGitlab(makeRun(), mergeRequest, options)
  const real = mockedGitlab.run
  // the panel's branch lookup goes through the same fake
  mockedGitlab.state.mr = mergeRequest
  const run = (cmd: string, args: string[], cwd: string) =>
    cmd === 'glab' && args[args.length - 1].includes('merge_requests?state=opened')
      ? JSON.stringify([{ iid: 7, title: 'Shop items', target_branch: 'master' }])
      : real(cmd, args, cwd)
  main.deps.run = run
  main.deps.cacheDir = null
  main.deps.globalTsRoot = null
  const id = `repo-1::${fixtureRepo.root}`
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: id, branch: fixtureRepo.branch, displayName: 'fixture', terminals: [] },
      'workspace.list': {
        workspaces: [{ id, kind: 'worktree', name: 'fixture', path: fixtureRepo.root, branch: fixtureRepo.branch, hostId: 'local' }],
        truncated: false
      }
    }
  })
  return {
    fx: fixtureRepo,
    gl: mockedGitlab,
    host,
    mr: mergeRequest,
    done: () => {
      main.deps.run = null
      main.deps.cacheDir = undefined
      main.deps.globalTsRoot = undefined
      fixtureRepo.dispose()
    }
  }
}

async function loadModel(worker: Awaited<ReturnType<typeof mountWorker>>) {
  const answer = (await worker.request('mr.load', {})) as any
  assert.equal(answer.ok, true, JSON.stringify(answer.error))
  let text = ''
  for (let i = 0; i < answer.chunks; i++) text += ((await worker.request('mr.chunk', { key: answer.key, index: i })) as any).data
  return { key: answer.key, model: JSON.parse(text) }
}
const at = (file: any, sign: string) => {
  for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++) {
    const i = file.hunks[hunkIndex].lines.findIndex((line: any) => line[0] === sign)
    if (i >= 0) return { h: hunkIndex, i }
  }
  throw new Error(`no ${sign} line in ${file.path}`)
}

test('drafts: added, removed, context lines and a renamed file get the right positions; file, general, reply, edit, delete', async () => {
  const thread = {
    id: 'abc123',
    notes: [
      {
        id: 1,
        body: 'Why?',
        author: { username: 'rev', name: 'Rev' },
        created_at: '2026-12-01T10:00:00Z',
        system: false,
        resolvable: true,
        resolved: false,
        position: { new_path: 'libs/shop/models/src/lib/item.ts', old_path: 'libs/shop/models/src/lib/item.ts', new_line: 3, head_sha: 'x' }
      },
      { id: 2, body: 'merged', system: true, author: {}, created_at: '' }
    ]
  }
  const env = setup({
    discussions: [thread, { id: 'sys1', notes: [{ id: 3, body: 'added 1 commit', system: true, author: {}, created_at: '' }] }]
  })
  const worker = await mountWorker(main, { host: env.host })
  try {
    const { key, model } = await loadModel(worker)
    const ref = { mr: 7, key }
    const reviewState = (await worker.request('mr.review.state', { mr: 7 })) as any
    assert.equal(reviewState.ok, true, JSON.stringify(reviewState.error))
    assert.equal(reviewState.discussions.length, 1, 'system-only discussions are left out')
    assert.equal(reviewState.discussions[0].notes.length, 1, 'system notes are left out')
    assert.equal(reviewState.discussions[0].resolved, false)
    assert.ok(
      env.gl.calls.some((call) => call.endpoint.includes('/discussions') && call.paginate),
      'discussions are paginated'
    )

    const item = model.files.find((file: any) => file.path.endsWith('models/src/lib/item.ts'))
    const add = (await worker.request('mr.draft.save', {
      ...ref,
      kind: 'line',
      fileId: item.id,
      start: at(item, '+'),
      note: 'On an added line'
    })) as any
    assert.equal(add.ok, true, JSON.stringify(add.error))
    assert.equal(add.warning, null)
    const position1 = env.gl.writes()[0].body.position
    assert.deepEqual(
      [position1.position_type, position1.base_sha, position1.head_sha, position1.start_sha],
      ['text', env.fx.base, env.fx.head, env.fx.base]
    )
    assert.equal(typeof position1.new_line, 'number')
    assert.equal(position1.old_line, undefined)

    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: item.id, start: at(item, '-'), note: 'On a removed line' })
    const position2 = env.gl.writes()[1].body.position
    assert.equal(typeof position2.old_line, 'number')
    assert.equal(position2.new_line, undefined)

    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: item.id, start: at(item, ' '), note: 'On context' })
    const position3 = env.gl.writes()[2].body.position
    assert.ok(typeof position3.old_line === 'number' && typeof position3.new_line === 'number', 'context lines carry both')

    const money = model.files.find((file: any) => file.status === 'renamed')
    assert.ok(money, 'the fixture has a renamed file')
    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: money.id, start: at(money, '+'), note: 'Renamed file' })
    const position4 = env.gl.writes()[3].body.position
    assert.equal(position4.old_path, money.oldPath)
    assert.equal(position4.new_path, money.path)
    assert.notEqual(position4.old_path, position4.new_path)

    // a range inside one hunk: anchored on its end, with line_range
    const removedLine = at(item, '-')
    await worker.request('mr.draft.save', {
      ...ref,
      kind: 'line',
      fileId: item.id,
      start: removedLine,
      end: { h: removedLine.h, i: removedLine.i + 1 },
      note: 'Range'
    })
    assert.ok(env.gl.writes()[4].body.position.line_range)

    const file = (await worker.request('mr.draft.save', { ...ref, kind: 'file', fileId: item.id, note: 'Whole file' })) as any
    assert.equal(file.ok, true)
    assert.equal(env.gl.writes()[5].body.position.position_type, 'file')
    const general = (await worker.request('mr.draft.save', { ...ref, kind: 'general', note: 'Looks good overall' })) as any
    assert.equal(general.ok, true)
    assert.equal(env.gl.writes()[6].body.position, undefined)
    const reply = (await worker.request('mr.draft.save', {
      ...ref,
      kind: 'reply',
      discussionId: 'abc123',
      resolve: true,
      note: 'Fixed'
    })) as any
    assert.equal(reply.ok, true)
    assert.deepEqual(env.gl.writes()[7].body, { note: 'Fixed', in_reply_to_discussion_id: 'abc123', resolve_discussion: true })
    const edit = (await worker.request('mr.draft.save', { ...ref, kind: 'general', draftId: add.draft.id, note: 'Edited' })) as any
    assert.equal(edit.ok, true)
    assert.equal(env.gl.writes()[8].method, 'PUT')
    assert.equal(env.gl.state.drafts.find((draft) => draft.id === add.draft.id).note, 'Edited')
    const del = (await worker.request('mr.draft.delete', { mr: 7, id: general.draft.id })) as any
    assert.equal(del.ok, true)
    assert.equal(env.gl.state.drafts.length, 7)
    // refusals
    assert.equal(((await worker.request('mr.draft.save', { ...ref, kind: 'general', note: '   ' })) as any).error.code, 'empty')
    assert.equal(
      ((await worker.request('mr.draft.save', { ...ref, kind: 'reply', discussionId: '../x', note: 'x' })) as any).error.code,
      'bad_discussion'
    )
    assert.equal(((await worker.request('mr.draft.save', { mr: 0, key, kind: 'general', note: 'x' })) as any).error.code, 'no_mr')
    // only draft_notes were written; nothing was published
    assert.ok(env.gl.writes().every((call) => call.endpoint.includes('/draft_notes')))
    assert.equal(env.gl.state.published, 0)
  } finally {
    await worker.deactivate()
    env.done()
  }
})

test('drafts: GitLab without file positions falls back to a general comment naming the file', async () => {
  const env = setup({ rejectFilePositions: true })
  const worker = await mountWorker(main, { host: env.host })
  try {
    const { key, model } = await loadModel(worker)
    const file = model.files[0]
    const answer = (await worker.request('mr.draft.save', { mr: 7, key, kind: 'file', fileId: file.id, note: 'About this file' })) as any
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.warning, /general comment/)
    const last = env.gl.writes().pop()!
    assert.equal(last.body.position, undefined)
    assert.match(last.body.note, new RegExp(file.path.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')))
  } finally {
    await worker.deactivate()
    env.done()
  }
})

test('head moved: refetched diff_refs; same line text → new refs with a warning, changed → refused', async () => {
  const env = setup()
  const worker = await mountWorker(main, { host: env.host })
  try {
    const { key, model } = await loadModel(worker)
    const item = model.files.find((file: any) => file.path.endsWith('models/src/lib/item.ts'))
    // a new head commit where item.ts is unchanged but another file changed
    const git = (...args: string[]) => makeRun()('git', args, env.fx.root).trim()
    fs.appendFileSync(`${env.fx.root}/libs/shop/store/src/lib/item.selectors.ts`, '// more\n')
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'more')
    const head2 = git('rev-parse', 'HEAD')
    env.gl.state.mr = { ...env.mr, sha: head2, diff_refs: { base_sha: env.fx.base, head_sha: head2, start_sha: env.fx.base } }
    const ok = (await worker.request('mr.draft.save', {
      mr: 7,
      key,
      kind: 'line',
      fileId: item.id,
      start: at(item, '+'),
      note: 'Still there'
    })) as any
    assert.equal(ok.ok, true, JSON.stringify(ok.error))
    assert.match(ok.warning, /MR changed since the panel loaded/)
    assert.equal(env.gl.writes()[0].body.position.head_sha, head2, 'the current diff_refs are used')
    // now change the commented line itself
    const filePath = `${env.fx.root}/${item.path}`
    const plus = at(item, '+')
    const newLine = item.hunks[plus.h].lines[plus.i][2]
    const lines = fs.readFileSync(filePath, 'utf8').split('\n')
    lines[newLine - 1] = `${lines[newLine - 1]} // edited`
    fs.writeFileSync(filePath, lines.join('\n'))
    git('-c', 'user.name=t', '-c', 'user.email=t@example.invalid', 'commit', '-qam', 'edit')
    const head3 = git('rev-parse', 'HEAD')
    env.gl.state.mr = { ...env.mr, sha: head3, diff_refs: { base_sha: env.fx.base, head_sha: head3, start_sha: env.fx.base } }
    const gone = (await worker.request('mr.draft.save', { mr: 7, key, kind: 'line', fileId: item.id, start: plus, note: 'Moved' })) as any
    assert.equal(gone.ok, false)
    assert.equal(gone.error.code, 'head_moved')
    assert.match(gone.error.message, new RegExp(`line ${newLine}`))
    assert.equal(env.gl.writes().length, 1, 'nothing written for the moved line')
    // the preview warns before publishing
    const pre = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    assert.equal(pre.ok, true)
    assert.ok(pre.warnings.some((warning: string) => /changed since the panel loaded/.test(warning)))
    assert.ok(
      pre.warnings.some((warning: string) => /older version/.test(warning)),
      'the draft made on head2 is outdated at head3'
    )
    assert.equal(pre.items[0].outdated, true)
  } finally {
    await worker.deactivate()
    env.done()
  }
})

test('publish: only exactly the confirmed drafts; resolve and reopen threads', async () => {
  const env = setup()
  const worker = await mountWorker(main, { host: env.host })
  try {
    const { key } = await loadModel(worker)
    for (const note of ['one', 'two']) await worker.request('mr.draft.save', { mr: 7, key, kind: 'general', note })
    const pre = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    assert.deepEqual(
      pre.items.map((i: any) => [i.where, i.note]),
      [
        ['general comment', 'one'],
        ['general comment', 'two']
      ]
    )
    assert.deepEqual(pre.warnings, [])
    // a draft added after the confirmation was shown: refused, nothing published
    await worker.request('mr.draft.save', { mr: 7, key, kind: 'general', note: 'three' })
    const stale = (await worker.request('mr.review.publish', { mr: 7, key, ids: pre.items.map((i: any) => i.id) })) as any
    assert.equal(stale.ok, false)
    assert.equal(stale.error.code, 'conflict')
    assert.equal(env.gl.state.published, 0)
    assert.equal(((await worker.request('mr.review.publish', { mr: 7, key, ids: [] })) as any).error.code, 'conflict')
    const pre2 = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    const pub = (await worker.request('mr.review.publish', { mr: 7, key, ids: pre2.items.map((i: any) => i.id) })) as any
    assert.equal(pub.ok, true, JSON.stringify(pub.error))
    assert.equal(pub.published, 3)
    assert.equal(env.gl.state.published, 3)
    assert.equal(env.gl.writes().filter((call) => call.endpoint.endsWith('/bulk_publish')).length, 1)
    const resolved = (await worker.request('mr.discussion.resolve', { mr: 7, discussionId: 'abc123', resolved: true })) as any
    const reopened = (await worker.request('mr.discussion.resolve', { mr: 7, discussionId: 'abc123', resolved: false })) as any
    assert.ok(resolved.ok && reopened.ok)
    assert.deepEqual(env.gl.state.resolved, [
      ['abc123', true],
      ['abc123', false]
    ])
    assert.equal(((await worker.request('mr.discussion.resolve', { mr: 7, discussionId: 'x/../y', resolved: true })) as any).ok, false)
  } finally {
    await worker.deactivate()
    env.done()
  }
})
