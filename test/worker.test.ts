// Runs src/worker.ts's activate(orca) over a mock host against the fixture repo, with a fake glab.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker.ts'
import { makeRun } from '../src/core/exec.ts'
import { fakeGlab, findTypescriptDir, makeFixtureRepo, shortstat } from './fixture.ts'

const hasTs = !!findTypescriptDir()

function hostFor(root: string, branch: string) {
  const id = `repo-1::${root}`
  return mockHost({
    results: {
      'workspace.readContext': { workspaceId: id, branch, displayName: 'fixture', terminals: [] },
      'workspace.list': { workspaces: [{ id, kind: 'worktree', name: 'fixture', path: root, branch, hostId: 'local' }], truncated: false },
      'editor.open': { opened: true },
      'workspace.open': { opened: true }
    }
  })
}

async function readModel(worker: Awaited<ReturnType<typeof mountWorker>>, key: string, chunks: number) {
  let text = ''
  for (let i = 0; i < chunks; i++) {
    const part = (await worker.request('mr.chunk', { key, index: i })) as { data?: string }
    assert.ok(typeof part.data === 'string')
    text += part.data
  }
  return JSON.parse(text)
}

test('mr.load: focused workspace -> open MR -> model in chunks; cached by head SHA; opens files', async () => {
  if (!hasTs) {
    console.log('SKIP: no TypeScript found; set SPYHOP_TYPESCRIPT')
    return
  }
  const fixtureRepo = makeFixtureRepo()
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-wcache-'))
  const glab = fakeGlab(makeRun(), {
    'merge_requests?state=opened': [{ iid: 7, title: 'Shop items', target_branch: 'master' }],
    'merge_requests/7': {
      iid: 7,
      title: 'Shop items',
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
  })
  main.deps.run = glab.run
  main.deps.cacheDir = cacheDir
  main.deps.orcaCli = {
    exe: null,
    run: () => {
      throw new Error('no CLI in tests')
    }
  } // plugin API path only
  const host = hostFor(fixtureRepo.root, fixtureRepo.branch)
  const worker = await mountWorker(main, { host })
  try {
    const answer = (await worker.request('mr.load', {})) as any
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.equal(answer.target.mode, 'mr')
    assert.equal(answer.target.mr, 7)
    assert.equal(answer.workspace.path, fixtureRepo.root)
    assert.equal(answer.cached, false)
    const model = await readModel(worker, answer.key, answer.chunks)
    const stat = shortstat(fixtureRepo.root, fixtureRepo.base, fixtureRepo.head)
    assert.deepEqual(model.totals, { files: stat.files, add: stat.add, del: stat.del })
    assert.equal(model.mr.iid, 7)
    assert.ok(worker.posts.some((post) => post.event === 'mr.progress'))
    // it fetched the MR branches first (fetch only, into remote-tracking refs) and said so
    assert.ok(glab.fetches.length >= 1)
    assert.ok(
      glab.fetches[0].includes(`+refs/heads/${fixtureRepo.branch}:refs/remotes/origin/${fixtureRepo.branch}`) &&
        glab.fetches[0].includes('--no-tags')
    )
    assert.ok(worker.posts.some((post) => post.event === 'mr.progress' && (post.payload as any).stage === 'Fetching the MR branches'))
    assert.equal(answer.fetch.ok, true)

    // same head SHA: served from the cache; force rebuilds
    const again = (await worker.request('mr.load', { workspaceId: answer.workspace.id })) as any
    assert.equal(again.cached, true)
    assert.equal(again.key, answer.key)
    const forced = (await worker.request('mr.load', { force: true })) as any
    assert.equal(forced.cached, false)

    // branch fallback and typed MR number
    const branch = (await worker.request('mr.load', { mode: 'branch' })) as any
    assert.equal(branch.target.mode, 'branch')
    assert.equal(branch.target.baseRef, 'origin/master')
    assert.notEqual(branch.key, answer.key)
    const typed = (await worker.request('mr.load', { mode: 'mr', mr: 7 })) as any
    assert.equal(typed.key, answer.key)

    // open in editor: a path relative to the workspace folder
    const opened = (await worker.request('mr.openFile', { path: 'libs/shop/models/src/lib/item.ts', line: 4 })) as any
    assert.equal(opened.opened, true, opened.message)
    assert.match(opened.message, /line 4/)
    assert.deepEqual(host.callsOf('workspace.open'), [{ workspaceId: `repo-1::${fixtureRepo.root}` }], 'shows the workspace first')
    assert.deepEqual(host.callsOf('editor.open'), [
      { workspaceId: `repo-1::${fixtureRepo.root}`, path: 'libs/shop/models/src/lib/item.ts' }
    ])

    // unknown chunk key after a cache wipe
    const gone = (await worker.request('mr.chunk', { key: 'nope', index: 0 })) as any
    assert.equal(gone.error.code, 'expired')
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    main.deps.run = null
    main.deps.cacheDir = undefined
    main.deps.orcaCli = undefined
    fixtureRepo.dispose()
    fs.rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('mr.load: no TypeScript gives a files-only model; installing it is picked up by the same worker', async () => {
  const tsDir = findTypescriptDir()
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  main.deps.run = fakeGlab(makeRun(), { 'merge_requests?state=opened': [] }).run
  main.deps.cacheDir = null
  main.deps.globalTsRoot = null // no global compiler in this test
  const worker = await mountWorker(main, { host: hostFor(fixtureRepo.root, fixtureRepo.branch) })
  try {
    // 1) missing: not an error, a files-only model with a note on how to install
    const answer = (await worker.request('mr.load', {})) as any
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.equal(answer.typescript, null)
    assert.match(answer.notes.join(' '), /Files only: no TypeScript compiler found/)
    assert.match(answer.notes.join(' '), /npm ci/)
    const model = await readModel(worker, answer.key, answer.chunks)
    assert.equal(model.symbols, false)
    assert.ok(model.files.length > 0)
    assert.ok(model.files.every((file: any) => file.symbols.length === 0))
    const stat = shortstat(fixtureRepo.root, fixtureRepo.base, fixtureRepo.head)
    assert.deepEqual(model.totals, { files: stat.files, add: stat.add, del: stat.del })
    if (!tsDir) {
      console.log('SKIP (install step): no TypeScript found; set SPYHOP_TYPESCRIPT')
      return
    }
    // 2) installed while the worker keeps running (pnpm-style symlink)
    fs.mkdirSync(path.join(fixtureRepo.root, 'node_modules'), { recursive: true })
    fs.symlinkSync(tsDir, path.join(fixtureRepo.root, 'node_modules', 'typescript'), 'dir')
    // 3) found on the next load, without restarting the worker
    const after = (await worker.request('mr.load', {})) as any
    assert.equal(after.ok, true)
    assert.equal(after.typescript?.source, 'workspace')
    assert.notEqual(after.key, answer.key)
    const full = await readModel(worker, after.key, after.chunks)
    assert.equal(full.symbols, true)
    assert.ok(full.files.some((file: any) => file.symbols.length > 0))
  } finally {
    await worker.deactivate()
  }
  const none = await mountWorker(main, {
    host: mockHost({ results: { 'workspace.readContext': null, 'workspace.list': { workspaces: [], truncated: false } } })
  })
  try {
    const answer = (await none.request('mr.load', {})) as any
    assert.equal(answer.ok, false)
    assert.equal(answer.error.code, 'no_workspace')
  } finally {
    await none.deactivate()
    main.deps.run = null
    main.deps.cacheDir = undefined
    main.deps.globalTsRoot = undefined
    fixtureRepo.dispose()
  }
})

test('mr.workspaces: only Git workspaces, grouped data with their open MR; a focused bot home is not one', async () => {
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  const bot = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-bot-'))
  const glab = fakeGlab(makeRun(), {
    'merge_requests?state=opened&per_page=100&page=1': [
      { iid: 7, title: 'Shop items', source_branch: fixtureRepo.branch, target_branch: 'master' },
      { iid: 3, title: 'Old', source_branch: fixtureRepo.branch, target_branch: 'master' }
    ]
  })
  main.deps.run = glab.run
  main.deps.cacheDir = null
  const id = `repo-1::${fixtureRepo.root}`
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: `bot::${bot}`, branch: '', displayName: 'chat-home', terminals: [] },
      'workspace.list': {
        workspaces: [
          {
            id,
            kind: 'worktree',
            name: 'fixture',
            project: 'shop',
            path: fixtureRepo.root,
            branch: fixtureRepo.branch,
            hostId: 'local',
            status: { state: 'inactive', unread: false, terminalCount: 0, lastActivityAt: 5 }
          },
          { id: `bot::${bot}`, kind: 'folder', name: 'chat-home', path: bot, branch: null, hostId: null },
          { id: 'gone::/nope', kind: 'folder', name: 'gone', path: '/nope/does-not-exist', branch: null, hostId: null },
          { id: 'ssh::x', kind: 'worktree', name: 'remote', path: fixtureRepo.root, branch: fixtureRepo.branch, hostId: 'ssh:box' }
        ],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })
  try {
    const quick = (await worker.request('mr.workspaces', {})) as any
    assert.deepEqual(
      quick.workspaces.map((workspace: any) => workspace.id),
      [id]
    )
    assert.equal(quick.workspaces[0].mr, null)
    assert.equal(quick.mrsKnown, false)
    assert.equal(quick.focusedId, null, 'a bot home is never the focused Git workspace')
    const full = (await worker.request('mr.workspaces', { withMrs: true })) as any
    assert.deepEqual(full.workspaces[0], {
      id,
      name: 'fixture',
      project: 'shop',
      path: fixtureRepo.root,
      branch: fixtureRepo.branch,
      lastActivityAt: 5,
      provider: 'gitlab',
      mr: { iid: 7, title: 'Shop items', target: 'master' }
    })
    assert.equal(full.mrsKnown, true)
    assert.ok(glab.calls.every((call) => call[0] === 'api' && !call.includes('-X')))
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    main.deps.run = null
    main.deps.cacheDir = undefined
    fixtureRepo.dispose()
    fs.rmSync(bot, { recursive: true, force: true })
  }
})
