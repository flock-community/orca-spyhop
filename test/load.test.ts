// Finding the MR, the fallbacks, the TypeScript check and the cache, with a fake glab.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { makeRun, ReviewError } from '../src/core/exec.ts'
import {
  cacheKey,
  chunkCount,
  chunkOf,
  CHUNK_CHARS,
  gitlabRemote,
  findTypescript,
  loadTypescript,
  typescriptIn,
  ModelCache,
  parseRemoteUrl,
  resolveRepo,
  resolveTarget
} from '../src/core/load.ts'
import { execFileSync } from 'node:child_process'
import { fakeGlab, findTypescriptDir, makeFixtureRepo } from './fixture.ts'

test('parses GitLab remotes', () => {
  assert.deepEqual(parseRemoteUrl('git@gitlab.com:acme/web/Storefront.git'), { host: 'gitlab.com', projectPath: 'acme/web/Storefront' })
  assert.deepEqual(parseRemoteUrl('ssh://git@gitlab.example.com:2222/a/b/c.git'), { host: 'gitlab.example.com', projectPath: 'a/b/c' })
  assert.deepEqual(parseRemoteUrl('https://gitlab.example.com/group/proj'), { host: 'gitlab.example.com', projectPath: 'group/proj' })
  assert.deepEqual(parseRemoteUrl('https://oauth2:tok@gitlab.example.com/group/proj.git/'), {
    host: 'gitlab.example.com',
    projectPath: 'group/proj'
  })
  assert.equal(parseRemoteUrl('/some/local/path'), null)
})

const mrJson = (fixtureRepo: { base: string; head: string; branch: string }, iid = 7) => ({
  iid,
  title: 'Shop items',
  web_url: `https://gitlab.example.invalid/shop/web/-/merge_requests/${iid}`,
  source_branch: fixtureRepo.branch,
  target_branch: 'master',
  state: 'opened',
  draft: false,
  author: { username: 'dev' },
  project_id: 101,
  sha: fixtureRepo.head,
  diff_refs: { base_sha: fixtureRepo.base, head_sha: fixtureRepo.head, start_sha: fixtureRepo.base }
})

test('auto: finds the open MR for the branch and uses its diff_refs', () => {
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  try {
    const glab = fakeGlab(makeRun(), {
      'merge_requests?state=opened&source_branch=feat%2Fshop-items': [
        { iid: 7, title: 'Shop items', target_branch: 'master' },
        { iid: 5, title: 'Older', target_branch: 'release' }
      ],
      'merge_requests/7': mrJson(fixtureRepo)
    })
    const repo = resolveRepo(fixtureRepo.root, glab.run)
    const remote = gitlabRemote(repo.root, glab.run)
    assert.deepEqual(remote && { host: remote.host, projectPath: remote.projectPath }, {
      host: 'gitlab.example.invalid',
      projectPath: 'shop/web'
    })
    const target = resolveTarget({ mode: 'auto' }, repo, remote, glab.run)
    assert.equal(target.mode, 'mr')
    assert.equal(target.mr?.iid, 7)
    assert.equal(target.base, fixtureRepo.base)
    assert.equal(target.head, fixtureRepo.head)
    assert.deepEqual(target.alternatives, [{ iid: 5, title: 'Older', target: 'release' }])
    // only GETs through glab api, on the remote's host, project path URL-encoded
    for (const call of glab.calls) {
      assert.equal(call[0], 'api')
      assert.deepEqual(call.slice(1, 3), ['--hostname', 'gitlab.example.invalid'])
      assert.ok(!call.includes('-X') && !call.includes('--method'), 'never a write method')
    }
    assert.ok(glab.calls.some((call) => call[3].startsWith('projects/shop%2Fweb/')))
  } finally {
    fixtureRepo.dispose()
  }
})

test('auto: no open MR, or GitLab unreachable, falls back to branch vs origin/master', () => {
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  try {
    const none = fakeGlab(makeRun(), { 'merge_requests?state=opened': [] })
    const repo = resolveRepo(fixtureRepo.root, none.run)
    const target = resolveTarget({ mode: 'auto' }, repo, gitlabRemote(repo.root, none.run), none.run)
    assert.equal(target.mode, 'branch')
    assert.equal(target.baseRef, 'origin/master')
    assert.equal(target.base, fixtureRepo.base)
    assert.match(target.notes.join(' '), /No open MR for branch feat\/shop-items/)

    const down = fakeGlab(makeRun(), { merge_requests: new Error('glab: dial tcp: no route to host') })
    const target2 = resolveTarget({ mode: 'auto' }, repo, gitlabRemote(repo.root, down.run), down.run)
    assert.equal(target2.mode, 'branch')
    assert.match(target2.notes.join(' '), /Could not ask GitLab/)
  } finally {
    fixtureRepo.dispose()
  }
})

test('mr: a typed MR number; unknown commits and bad numbers give clear errors', () => {
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  try {
    const missing = {
      ...mrJson(fixtureRepo, 9),
      diff_refs: { base_sha: fixtureRepo.base, head_sha: 'f'.repeat(40), start_sha: fixtureRepo.base }
    }
    const glab = fakeGlab(makeRun(), { 'merge_requests/7': mrJson(fixtureRepo), 'merge_requests/9': missing })
    const repo = resolveRepo(fixtureRepo.root, glab.run)
    const remote = gitlabRemote(repo.root, glab.run)
    assert.equal(resolveTarget({ mode: 'mr', mr: 7 }, repo, remote, glab.run).mr?.iid, 7)
    const code = (action: () => unknown) => {
      try {
        action()
        return null
      } catch (error) {
        return (error as ReviewError).code
      }
    }
    assert.equal(
      code(() => resolveTarget({ mode: 'mr', mr: 9 }, repo, remote, glab.run)),
      'missing_commits'
    )
    assert.equal(
      code(() => resolveTarget({ mode: 'mr', mr: 404 }, repo, remote, glab.run)),
      'mr_not_found'
    )
    assert.equal(
      code(() => resolveTarget({ mode: 'mr', mr: null }, repo, remote, glab.run)),
      'bad_mr'
    )
  } finally {
    fixtureRepo.dispose()
  }
})

test('TypeScript must come from the workspace: a clear error when node_modules lacks it', () => {
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  try {
    assert.throws(
      () => loadTypescript(fixtureRepo.root),
      (error: unknown) =>
        (error as ReviewError).code === 'typescript_missing' &&
        /node_modules/.test((error as ReviewError).message) &&
        /npm ci/.test((error as ReviewError).hint ?? '')
    )
  } finally {
    fixtureRepo.dispose()
  }
})

test('cache: per project, base and head SHA, in memory and on disk; chunks reassemble', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-cache-'))
  try {
    const target = {
      mode: 'mr' as const,
      base: 'a'.repeat(40),
      head: 'b'.repeat(40),
      start: 'a'.repeat(40),
      mr: null,
      notes: [],
      alternatives: []
    }
    const remote = { name: 'origin', url: '', host: 'h', projectPath: 'g/p' }
    const key = cacheKey(remote, '/x', target)
    assert.notEqual(key, cacheKey(remote, '/x', { ...target, head: 'c'.repeat(40) }))
    const json = JSON.stringify({ big: 'é'.repeat(CHUNK_CHARS + 10) })
    new ModelCache(dir).set(key, json)
    const fresh = new ModelCache(dir) // a restarted worker reads it from disk
    const back = fresh.get(key)
    assert.equal(back, json)
    assert.equal(chunkCount(json), 2)
    assert.equal(chunkOf(json, 0) + chunkOf(json, 1), json)
    fresh.delete(key)
    assert.equal(new ModelCache(dir).get(key), null)
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('TypeScript lookup order: workspace, main checkout, other worktree, global; none -> null', () => {
  const tsDir = findTypescriptDir()
  if (!tsDir) {
    console.log('SKIP: no TypeScript found; set SPYHOP_TYPESCRIPT')
    return
  }
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  const extra = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-ts-'))
  try {
    const run = makeRun()
    const worktreeA = path.join(extra, 'wt-a')
    const worktreeB = path.join(extra, 'wt-b')
    execFileSync('git', ['-C', fixtureRepo.root, 'worktree', 'add', '-q', '--detach', worktreeA, 'HEAD'])
    execFileSync('git', ['-C', fixtureRepo.root, 'worktree', 'add', '-q', '--detach', worktreeB, 'HEAD'])
    const link = (dir: string) => {
      fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
      fs.symlinkSync(tsDir, path.join(dir, 'node_modules', 'typescript'), 'dir')
    }
    const realWt = fs.realpathSync(worktreeA)
    const realWt2 = fs.realpathSync(worktreeB)
    // nothing anywhere
    assert.equal(findTypescript(realWt, run, null), null)
    // a global npm root
    const globalModules = path.join(extra, 'global', 'lib', 'node_modules')
    link(path.join(extra, 'global', 'lib'))
    assert.equal(findTypescript(realWt, run, globalModules)?.source, 'global')
    // another worktree of the same repo wins over global
    link(realWt2)
    assert.deepEqual(
      [findTypescript(realWt, run, globalModules)?.source, findTypescript(realWt, run, globalModules)?.from],
      ['worktree', realWt2]
    )
    // the main checkout wins over other worktrees
    link(fixtureRepo.root)
    assert.deepEqual(
      [findTypescript(realWt, run, globalModules)?.source, findTypescript(realWt, run, globalModules)?.from],
      ['main checkout', fixtureRepo.root]
    )
    // the workspace's own wins over everything
    link(realWt)
    const own = findTypescript(realWt, run, globalModules)
    assert.equal(own?.source, 'workspace')
    assert.ok(own?.path.endsWith('.js'), 'resolved to the real main file')
    assert.ok(typescriptIn(path.join(realWt, 'node_modules')))
  } finally {
    fixtureRepo.dispose()
    fs.rmSync(extra, { recursive: true, force: true })
  }
})
