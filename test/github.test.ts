// GitHub support: provider detection from remotes, PR lookup, merge-base diff refs, fork fetches,
// the pending review (create, reuse, add, edit, delete, submit), LEFT / RIGHT sides and ranges,
// file comments, threads (list, reply, resolve) and a moved head. gh is a fake (test/github.ts):
// nothing here talks to GitHub.
import fs from 'node:fs'
import os from 'node:os'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker.ts'
import { makeRun } from '../src/core/exec.ts'
import { findRemote, parseRemoteUrl, providerFor, resolveRepo, resolveTarget } from '../src/core/load.ts'
import { detectProvider, ghLoggedInHosts, hostMapFrom, refText } from '../src/core/provider.ts'
import { commentPosition, makeGh, resetGithubState, sideOf, SUMMARY_ID } from '../src/core/github.ts'
import { openMrsByProject, gitWorkspaces } from '../src/core/workspaces.ts'
import * as viewLogic from '../src/view/logic.js'
import * as reviewView from '../src/view/review.js'
import { makeFixtureRepo } from './fixture.ts'
import { mockGithub } from './github.ts'

const none = new Set<string>()

test('provider detection: gitlab.com, self-managed GitLab, github.com, GitHub Enterprise; ssh and https remotes', () => {
  const kind = (url: string, hosts = new Map(), loggedIn: Set<string> = none) => detectProvider(parseRemoteUrl(url)!.host, hosts, loggedIn)
  assert.equal(kind('git@gitlab.com:acme/web.git'), 'gitlab')
  assert.equal(kind('https://gitlab.com/acme/sub/web.git'), 'gitlab')
  assert.equal(kind('git@git.example.invalid:team/app.git'), 'gitlab', 'an unknown host stays GitLab (self-managed), as before')
  assert.equal(kind('ssh://git@gitlab.example.invalid:2222/team/app.git'), 'gitlab')
  assert.equal(kind('git@github.com:acme/web.git'), 'github')
  assert.equal(kind('https://github.com/acme/web'), 'github')
  assert.equal(kind('https://x-access-token:secret@github.com/acme/web.git'), 'github')
  assert.equal(kind('ssh://git@ssh.github.com:443/acme/web.git'), 'github')
  assert.equal(kind('git@acme.ghe.com:acme/web.git'), 'github', 'GitHub Enterprise Cloud with data residency')
  assert.equal(kind('git@github.example.invalid:team/app.git'), 'github', 'a host named github')
  assert.equal(
    kind('git@git.example.invalid:team/app.git', new Map(), new Set(['git.example.invalid'])),
    'github',
    'a host gh is logged in to (GHE Server)'
  )
  assert.equal(
    kind('git@code.example.invalid:team/app.git', hostMapFrom('code.example.invalid=github').map),
    'github',
    'mapped in the settings'
  )
  assert.equal(
    kind('git@github.example.invalid:team/app.git', hostMapFrom('github.example.invalid=gitlab').map),
    'gitlab',
    'the setting wins'
  )
  assert.equal(kind('git@bitbucket.org:acme/web.git'), null)
  assert.equal(kind('git@ssh.dev.azure.com:v3/acme/web/web'), null)
  // the setting: lines, commas, JSON; bad entries warned about
  const hostMap = hostMapFrom('# comment\nA.example.invalid = github\nb.example.invalid: gitlab, c.example.invalid=bitbucket')
  assert.deepEqual(
    [...hostMap.map],
    [
      ['a.example.invalid', 'github'],
      ['b.example.invalid', 'gitlab']
    ]
  )
  assert.equal(hostMap.warnings.length, 1)
  assert.deepEqual([...hostMapFrom('{"x.example.invalid":"GitHub"}').map], [['x.example.invalid', 'github']])
  assert.equal(hostMapFrom('{nope').warnings.length, 1)
  assert.equal(hostMapFrom('').map.size, 0)
  // gh's hosts.yml: top-level keys only
  const hostsFile = `${fs.mkdtempSync(`${os.tmpdir()}/spyhop-gh-`)}/hosts.yml`
  fs.writeFileSync(hostsFile, 'github.com:\n    user: me\n    git_protocol: ssh\nghe.example.invalid:\n    user: me\n')
  assert.deepEqual([...ghLoggedInHosts(hostsFile)], ['github.com', 'ghe.example.invalid'])
  assert.equal(ghLoggedInHosts('/nope/hosts.yml').size, 0)
  fs.rmSync(hostsFile.slice(0, hostsFile.lastIndexOf('/')), { recursive: true, force: true })
  // words
  assert.equal(refText('github', 7), 'PR #7')
  assert.equal(refText('gitlab', 7), 'MR !7')
  assert.equal(viewLogic.requestRef('github', 7), '#7')
  assert.equal(viewLogic.requestRef(undefined, 7), '!7', 'models cached before 0.8 are GitLab')
  assert.equal(viewLogic.hostWords('github').request, 'pull request')
})

const gitIn =
  (root: string) =>
  (...args: string[]) =>
    makeRun()('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], root).trim()

test('remotes: origin on GitHub; with an upstream remote (fork set-up) the PR is looked up there for both owners', () => {
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  try {
    const git = gitIn(fixtureRepo.root)
    git('remote', 'set-url', 'origin', 'git@github.com:me/web.git')
    const run = makeRun()
    const solo = findRemote(fixtureRepo.root, run, { ghHosts: none })!
    assert.deepEqual(
      [solo.name, solo.host, solo.projectPath, solo.provider, solo.headOwners],
      ['origin', 'github.com', 'me/web', 'github', undefined]
    )
    git('remote', 'add', 'upstream', 'https://github.com/shop/web.git')
    const remote = findRemote(fixtureRepo.root, run, { ghHosts: none })!
    assert.deepEqual([remote.name, remote.projectPath, remote.headOwners], ['upstream', 'shop/web', ['me', 'shop']])
    const github = mockGithub(run, {
      number: 9,
      title: 'From my fork',
      state: 'open',
      head: {
        ref: fixtureRepo.branch,
        sha: fixtureRepo.head,
        label: `me:${fixtureRepo.branch}`,
        repo: { full_name: 'me/web', owner: { login: 'me' } }
      },
      base: { ref: 'master', sha: fixtureRepo.base, repo: { id: 1, full_name: 'shop/web' } }
    })
    const provider = providerFor(remote, github.run, fixtureRepo.root)!
    assert.deepEqual(provider.openForBranch(fixtureRepo.branch), [{ iid: 9, title: 'From my fork', target: 'master' }])
    assert.deepEqual(
      github.calls.map((call) => call.endpoint),
      [
        `repos/shop/web/pulls?head=me%3A${encodeURIComponent(fixtureRepo.branch)}&state=open&per_page=20`,
        `repos/shop/web/pulls?head=shop%3A${encodeURIComponent(fixtureRepo.branch)}&state=open&per_page=20`
      ]
    )
    // GitLab with an upstream stays on origin
    git('remote', 'set-url', 'origin', 'git@gitlab.example.invalid:me/web.git')
    git('remote', 'set-url', 'upstream', 'git@gitlab.example.invalid:shop/web.git')
    assert.equal(findRemote(fixtureRepo.root, run, { ghHosts: none })!.name, 'origin')
    // Bitbucket: a remote without a provider; the load compares the branch
    git('remote', 'remove', 'upstream')
    git('remote', 'set-url', 'origin', 'git@bitbucket.org:shop/web.git')
    const otherRemote = findRemote(fixtureRepo.root, run, { ghHosts: none })!
    assert.equal(otherRemote.provider, null)
    const target = resolveTarget({ mode: 'auto' }, resolveRepo(fixtureRepo.root, run), otherRemote, run, { ghHosts: none })
    assert.equal(target.mode, 'branch')
    assert.match(target.notes[0], /neither GitLab nor GitHub/)
    assert.throws(
      () => resolveTarget({ mode: 'mr', mr: 3 }, resolveRepo(fixtureRepo.root, run), otherRemote, run),
      (error: any) => error.code === 'no_provider'
    )
  } finally {
    fixtureRepo.dispose()
  }
})

test('gh writes: body through a private temp file, only the pending review endpoints and fixed GraphQL operations', () => {
  const seen: { args: string[]; body: string | null; mode: number | null }[] = []
  const ghApi = makeGh(
    (cmd, args) => {
      const i = args.indexOf('--input')
      const inputStat = i >= 0 ? fs.statSync(args[i + 1]) : null
      seen.push({ args, body: i >= 0 ? fs.readFileSync(args[i + 1], 'utf8') : null, mode: inputStat ? inputStat.mode & 0o777 : null })
      return '{"data":{"ok":true}}'
    },
    '/tmp',
    'ghe.example.invalid'
  )
  ghApi.send('POST', 'repos/a/b/pulls/7/reviews', { commit_id: 'c', body: 'hi "there"' })
  assert.deepEqual(seen[0].args.slice(0, 5), ['api', '--hostname', 'ghe.example.invalid', '-X', 'POST'])
  assert.equal(seen[0].args[seen[0].args.length - 1], 'repos/a/b/pulls/7/reviews')
  assert.equal(seen[0].mode, 0o600)
  assert.ok(!fs.existsSync(seen[0].args[seen[0].args.indexOf('--input') + 1]), 'temp body removed')
  assert.ok(!seen[0].args.some((arg) => arg.includes('there')), 'the text never goes on the command line')
  ghApi.send('PUT', 'repos/a/b/pulls/7/reviews/12', { body: 'x' })
  ghApi.send('POST', 'repos/a/b/pulls/7/reviews/12/events', { event: 'COMMENT' })
  ghApi.send('DELETE', 'repos/a/b/pulls/7/reviews/12')
  for (const [method, bad] of [
    ['POST', 'repos/a/b/pulls/7/comments'],
    ['POST', 'repos/a/b/issues/7/comments'],
    ['PUT', 'repos/a/b/pulls/7/merge'],
    ['POST', 'repos/a/b/pulls/7/reviews/12/dismissals'],
    ['DELETE', 'repos/a/b/pulls/7/reviews'],
    ['PUT', 'repos/a/b/pulls/7/reviews/12/events'],
    ['POST', 'repos/a/../b/pulls/7/reviews']
  ] as const) {
    assert.throws(() => ghApi.send(method, bad, {}), /Refusing/)
  }
  assert.throws(() => ghApi.get('graphql'), /Refusing/)
  assert.throws(() => ghApi.graphql('mergePullRequest' as never, {}), /Refusing/)
  const data = ghApi.graphql('resolve', { input: { threadId: 'PRRT_x' } })
  assert.deepEqual(data, { ok: true })
  const query = JSON.parse(seen[seen.length - 1].body!)
  assert.match(query.query, /^mutation\(\$input:ResolveReviewThreadInput!\)\{resolveReviewThread/)
  assert.deepEqual(seen[seen.length - 1].args.slice(0, 4), ['api', 'graphql', '--hostname', 'ghe.example.invalid'])
  // GraphQL errors come back with HTTP 200: still an error
  const bad = makeGh(() => '{"errors":[{"message":"Something went wrong"}]}', '/tmp', 'github.com')
  assert.throws(() => bad.graphql('resolve', { input: { threadId: 'x' } }), /GraphQL: Something went wrong/)
})

test('GitHub positions: removed lines LEFT, added and context RIGHT; ranges with start_line / start_side; file comments', () => {
  const ref = (type: 'old' | 'new' | 'context', oldLine: number | null, newLine: number | null) => ({
    type,
    oldLine,
    newLine,
    oldPos: 0,
    newPos: 0,
    text: ''
  })
  assert.deepEqual(sideOf(ref('old', 11, null)), { side: 'LEFT', line: 11 })
  assert.deepEqual(sideOf(ref('new', null, 12)), { side: 'RIGHT', line: 12 })
  assert.deepEqual(sideOf(ref('context', 10, 10)), { side: 'RIGHT', line: 10 })
  const base = { id: 1, node_id: 'n', body: '', path: 'src/a.ts', commit_id: 'h'.repeat(40) }
  const right = commentPosition({ ...base, line: 12, side: 'RIGHT' })!
  assert.deepEqual(right, { position_type: 'text', old_path: 'src/a.ts', new_path: 'src/a.ts', head_sha: 'h'.repeat(40), new_line: 12 })
  const left = commentPosition({ ...base, line: 11, side: 'LEFT' })!
  assert.equal(left.old_line, 11)
  assert.equal(left.new_line, undefined)
  const range = commentPosition({ ...base, line: 12, side: 'RIGHT', start_line: 11, start_side: 'LEFT' })!
  assert.deepEqual(range.line_range, { start: { old_line: 11, new_line: null } })
  assert.equal(commentPosition({ ...base, subject_type: 'file' })!.position_type, 'file')
  // the panel places them like GitLab positions
  const file = {
    path: 'src/a.ts',
    oldPath: null,
    status: 'changed',
    hunks: [
      {
        header: '@@ -10,3 +10,4 @@',
        lines: [
          [' ', 10, 10, 'keep'],
          ['-', 11, null, 'old'],
          ['+', null, 11, 'new'],
          ['+', null, 12, 'added'],
          [' ', 12, 13, 'tail']
        ]
      }
    ]
  }
  const placed = reviewView.placeOnFile(
    file,
    [
      { id: 'PRRT_1', position: right, outdated: false, notes: [] },
      { id: 'PRRT_2', position: { ...left }, outdated: true, notes: [] }
    ],
    [{ id: 1, position: left }],
    'h'.repeat(40)
  )
  assert.deepEqual([...placed.at.keys()].sort(), ['0:1', '0:3'])
  assert.equal(placed.at.get('0:1')!.threads[0].outdated, true, "GitHub's own outdated flag wins")
  // conversation comments: no reply button
  assert.ok(
    !reviewView
      .threadHtml({ id: 'issue:1', canReply: false, resolvable: false, notes: [{ body: 'x', author: 'a', createdAt: '' }] })
      .includes('data-reply')
  )
  assert.ok(
    reviewView.threadHtml({ id: 'PRRT_1', resolvable: true, notes: [{ body: 'x', author: 'a', createdAt: '' }] }).includes('data-reply')
  )
  assert.equal(reviewView.submitEventHtml(['COMMENT']), '')
  assert.match(
    reviewView.submitEventHtml(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']),
    /value="COMMENT" checked.*value="APPROVE" .*value="REQUEST_CHANGES"/s
  )
})

// ---------- PR lookup, diff refs and fetching on the fixture repo ----------

/** The fixture on github.com/shop/web, with master moved on after the branch (merge-base ≠ base tip). */
function githubFixture(options: { fork?: boolean } = {}) {
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  const git = gitIn(fixtureRepo.root)
  git('remote', 'set-url', 'origin', 'git@github.com:shop/web.git')
  git('checkout', '-q', 'master')
  fs.writeFileSync(`${fixtureRepo.root}/CHANGELOG.md`, '# later on master\n')
  git('add', '-A')
  git('commit', '-qm', 'master moves on')
  const tip = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/master', tip)
  git('checkout', '-q', fixtureRepo.branch)
  const pull = {
    number: 7,
    title: 'Shop items',
    body: 'Adds items.',
    html_url: 'https://github.com/shop/web/pull/7',
    state: 'open',
    draft: false,
    user: { login: 'dev' },
    node_id: 'PR_7',
    head: {
      ref: fixtureRepo.branch,
      sha: fixtureRepo.head,
      label: `${options.fork ? 'someone' : 'shop'}:${fixtureRepo.branch}`,
      repo: { full_name: options.fork ? 'someone/web' : 'shop/web', owner: { login: options.fork ? 'someone' : 'shop' } }
    },
    base: { ref: 'master', sha: tip, repo: { id: 55, full_name: 'shop/web' } }
  }
  return { fx: fixtureRepo, git, tip, pr: pull }
}

test('PR lookup: pulls?head=owner:branch, merge-base diff refs, branch fetch; a fork PR fetches refs/pull/<n>/head', () => {
  const { fx: fixtureRepo, tip, pr: pull } = githubFixture()
  try {
    resetGithubState()
    const github = mockGithub(makeRun(), pull)
    const repo = resolveRepo(fixtureRepo.root, github.run)
    const remote = findRemote(fixtureRepo.root, github.run, { ghHosts: none })!
    const stages: string[] = []
    const target = resolveTarget({ mode: 'auto' }, repo, remote, github.run, {
      fetch: true,
      ghHosts: none,
      onStage: (stage) => stages.push(stage)
    })
    assert.equal(target.mode, 'mr')
    assert.equal(target.mr!.iid, 7)
    assert.equal(target.mr!.provider, 'github')
    assert.equal(target.mr!.url, 'https://github.com/shop/web/pull/7')
    assert.equal(target.head, fixtureRepo.head)
    assert.equal(target.base, fixtureRepo.base, 'base = merge-base(base.sha, head.sha), as "Files changed" shows')
    assert.notEqual(target.base, tip)
    assert.deepEqual(stages, ['Fetching the PR branches'])
    assert.equal(
      github.calls[0].endpoint,
      `repos/shop/web/pulls?head=shop%3A${encodeURIComponent(fixtureRepo.branch)}&state=open&per_page=20`
    )
    assert.ok(github.calls.every((call) => call.host === 'github.com' && call.method === 'GET'))
    assert.ok(
      github.fetches[0].includes(`+refs/heads/${fixtureRepo.branch}:refs/remotes/origin/${fixtureRepo.branch}`) &&
        github.fetches[0].includes('+refs/heads/master:refs/remotes/origin/master')
    )
    assert.ok(!github.fetches[0].some((arg) => arg.includes('refs/pull/')), 'a same-repo PR needs only its branches')
    // typed number; a missing PR
    assert.equal(resolveTarget({ mode: 'mr', mr: 7 }, repo, remote, github.run).mr!.title, 'Shop items')
    assert.throws(
      () => resolveTarget({ mode: 'mr', mr: 8 }, repo, remote, github.run),
      (error: any) => error.code === 'mr_not_found' && /PR #8 was not found in shop\/web/.test(error.message)
    )
    assert.throws(
      () => resolveTarget({ mode: 'mr', mr: 0 }, repo, remote, github.run),
      (error: any) => error.code === 'bad_mr' && /PR number/.test(error.message)
    )
    // no open PR: the branch comparison
    github.state.pr.state = 'closed'
    const target2 = resolveTarget({ mode: 'auto' }, repo, remote, github.run)
    assert.equal(target2.mode, 'branch')
    assert.match(target2.notes[0], /No open PR for branch/)
  } finally {
    fixtureRepo.dispose()
  }
  const forkFixture = githubFixture({ fork: true })
  try {
    resetGithubState()
    const github = mockGithub(makeRun(), forkFixture.pr)
    const target = resolveTarget(
      { mode: 'mr', mr: 7 },
      resolveRepo(forkFixture.fx.root, github.run),
      findRemote(forkFixture.fx.root, github.run, { ghHosts: none }),
      github.run,
      { fetch: true }
    )
    assert.equal(target.mode, 'mr')
    assert.deepEqual(
      github.fetches[0].filter((arg) => arg.startsWith('+')),
      ['+refs/heads/master:refs/remotes/origin/master', '+refs/pull/7/head:refs/remotes/origin/pull/7']
    )
  } finally {
    forkFixture.fx.dispose()
  }
})

test('merge-base: from the clone, else GitHub compare when the commits are not here yet', () => {
  resetGithubState()
  const shaA = 'a'.repeat(40)
  const shaB = 'b'.repeat(40)
  const github = mockGithub(
    (cmd) => {
      if (cmd === 'git') throw new Error('fatal: Not a valid commit name')
      return ''
    },
    {
      number: 3,
      title: 't',
      state: 'open',
      head: { ref: 'x', sha: shaB, label: 'o:x', repo: { full_name: 'o/r' } },
      base: { ref: 'main', sha: shaA, repo: { full_name: 'o/r' } }
    },
    { compare: { [`${shaA}...${shaB}`]: 'c'.repeat(40) } }
  )
  const provider = providerFor({ name: 'origin', url: '', host: 'github.com', projectPath: 'o/r', provider: 'github' }, github.run, '/tmp')!
  assert.deepEqual(provider.currentRefs(3), { base_sha: 'c'.repeat(40), start_sha: 'c'.repeat(40), head_sha: shaB })
  provider.currentRefs(3)
  assert.equal(github.calls.filter((call) => call.endpoint.includes('/compare/')).length, 1, 'remembered per base...head')
})

test('picker: open PRs of the workspace branches by gh, other hosts left out', () => {
  const { fx: fixtureRepo, pr: pull } = githubFixture()
  try {
    resetGithubState()
    const github = mockGithub(makeRun(), pull)
    const list = gitWorkspaces(
      [{ id: 'w1', name: 'fixture', path: fixtureRepo.root, branch: fixtureRepo.branch, hostId: 'local' }],
      github.run,
      {
        ghHosts: none
      }
    )
    assert.equal(list[0].remote!.provider, 'github')
    const { byKey, failed } = openMrsByProject(list, github.run)
    assert.deepEqual(failed, [])
    assert.deepEqual(byKey.get('github.com/shop/web')!.get(fixtureRepo.branch), { iid: 7, title: 'Shop items', target: 'master' })
    assert.equal(github.calls[0].endpoint, 'repos/shop/web/pulls?state=open&per_page=100&page=1')
    assert.match(
      viewLogic.workspaceMenuHtml(
        [
          {
            id: 'w1',
            name: 'fixture',
            project: 'web',
            path: fixtureRepo.root,
            branch: fixtureRepo.branch,
            lastActivityAt: 1,
            provider: 'github',
            mr: { iid: 7, title: 'Shop items', target: 'master' }
          }
        ],
        '#7',
        null,
        null
      ),
      />#7</
    )
  } finally {
    fixtureRepo.dispose()
  }
})

// ---------- the worker's review handlers against a mocked GitHub ----------

const thread = (fxPath: string) => ({
  id: 'PRRT_kwDOAbc123',
  isResolved: false,
  isOutdated: false,
  path: fxPath,
  line: 3,
  startLine: null,
  diffSide: 'RIGHT',
  startDiffSide: null,
  subjectType: 'LINE',
  comments: {
    nodes: [
      {
        id: 'PRRC_1',
        databaseId: 101,
        body: 'Why nullable?',
        createdAt: '2026-12-01T10:00:00Z',
        state: 'SUBMITTED',
        author: { login: 'rev', name: 'Rev' }
      }
    ]
  }
})

function setup(options: Parameters<typeof mockGithub>[2] & { fork?: boolean } = {}) {
  const fixture = githubFixture(options)
  resetGithubState()
  const github = mockGithub(makeRun(), fixture.pr, {
    threads: [thread('libs/shop/models/src/lib/item.ts')],
    issueComments: [{ id: 301, body: 'Thanks!', created_at: '2026-12-02T10:00:00Z', user: { login: 'dev' } }],
    ...options
  })
  main.deps.run = github.run
  main.deps.cacheDir = null
  main.deps.globalTsRoot = null
  main.deps.ghHosts = none
  const id = `repo-1::${fixture.fx.root}`
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: id, branch: fixture.fx.branch, displayName: 'fixture', terminals: [] },
      'workspace.list': {
        workspaces: [{ id, kind: 'worktree', name: 'fixture', path: fixture.fx.root, branch: fixture.fx.branch, hostId: 'local' }],
        truncated: false
      }
    }
  })
  return {
    ...fixture,
    gh: github,
    host,
    done: () => {
      main.deps.run = null
      main.deps.cacheDir = undefined
      main.deps.globalTsRoot = undefined
      main.deps.ghHosts = undefined
      fixture.fx.dispose()
    }
  }
}
async function loadModel(worker: Awaited<ReturnType<typeof mountWorker>>) {
  const answer = (await worker.request('mr.load', {})) as any
  assert.equal(answer.ok, true, JSON.stringify(answer.error))
  let text = ''
  for (let i = 0; i < answer.chunks; i++) text += ((await worker.request('mr.chunk', { key: answer.key, index: i })) as any).data
  return { answer, key: answer.key, model: JSON.parse(text) }
}
const at = (file: any, sign: string, nth = 0) => {
  let count = 0
  for (let hunkIndex = 0; hunkIndex < file.hunks.length; hunkIndex++)
    for (let i = 0; i < file.hunks[hunkIndex].lines.length; i++)
      if (file.hunks[hunkIndex].lines[i][0] === sign && count++ === nth) return { h: hunkIndex, i }
  throw new Error(`no ${sign} line in ${file.path}`)
}

test('mr.load and review state on GitHub: PR #7, threads (pending ones dropped), conversation comments, provider words', async () => {
  const env = setup()
  const worker = await mountWorker(main, { host: env.host })
  try {
    const { answer, model } = await loadModel(worker)
    assert.deepEqual(answer.remote, { host: 'github.com', projectPath: 'shop/web', provider: 'github' })
    assert.equal(answer.target.mr, 7)
    assert.equal(model.mr.provider, 'github')
    assert.equal(model.refs.base, env.fx.base)
    assert.ok(!model.files.some((file: any) => file.path === 'CHANGELOG.md'), "master's later commit is not in the PR diff")
    assert.ok(
      worker.posts.some((post) => post.event === 'mr.progress' && (post.payload as any).stage === 'Asking GitHub for the pull request')
    )
    const reviewState = (await worker.request('mr.review.state', { mr: 7 })) as any
    assert.equal(reviewState.ok, true, JSON.stringify(reviewState.error))
    assert.equal(reviewState.provider, 'github')
    assert.deepEqual(reviewState.events, ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'])
    assert.deepEqual(reviewState.drafts, [])
    const [thread, issueComment] = reviewState.discussions
    assert.deepEqual(
      [
        thread.id,
        thread.resolvable,
        thread.resolved,
        thread.outdated,
        thread.position.new_line,
        thread.notes[0].author,
        thread.notes[0].authorName
      ],
      ['PRRT_kwDOAbc123', true, false, false, 3, 'rev', 'Rev']
    )
    assert.deepEqual(
      [issueComment.id, issueComment.resolvable, issueComment.canReply, issueComment.position, issueComment.notes[0].body],
      ['issue:301', false, false, null, 'Thanks!']
    )
    assert.equal(reviewState.refs.head_sha, env.fx.head)
    assert.ok(env.gh.writes().length === 0, 'reading writes nothing')
  } finally {
    await worker.deactivate()
    env.done()
  }
})

test('pending review: created once on the head, reused; RIGHT / LEFT / range / file / general / reply; edit, delete; submit as COMMENT', async () => {
  const env = setup()
  const worker = await mountWorker(main, { host: env.host })
  try {
    const { key, model } = await loadModel(worker)
    const ref = { mr: 7, key }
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
    const posts = env.gh.calls.filter((call) => call.method === 'POST' && call.endpoint === 'repos/shop/web/pulls/7/reviews')
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].body, { commit_id: env.fx.head }, 'pending: no event, on the PR head')
    const thread1 = env.gh.ops('addPullRequestReviewThread')[0].vars.input
    assert.deepEqual(
      { ...thread1, line: typeof thread1.line },
      { pullRequestReviewId: env.gh.state.reviews[0].node_id, path: item.path, body: 'On an added line', line: 'number', side: 'RIGHT' }
    )
    // a removed line: LEFT
    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: item.id, start: at(item, '-'), note: 'On a removed line' })
    const thread2 = env.gh.ops('addPullRequestReviewThread')[1].vars.input
    assert.equal(thread2.side, 'LEFT')
    // context: RIGHT with its new line number
    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: item.id, start: at(item, ' '), note: 'On context' })
    assert.equal(env.gh.ops('addPullRequestReviewThread')[2].vars.input.side, 'RIGHT')
    // a range from the removed line to the added one below it: start LEFT, end RIGHT
    const removedLine = at(item, '-')
    await worker.request('mr.draft.save', {
      ...ref,
      kind: 'line',
      fileId: item.id,
      start: removedLine,
      end: { h: removedLine.h, i: removedLine.i + 1 },
      note: 'Range'
    })
    const thread4 = env.gh.ops('addPullRequestReviewThread')[3].vars.input
    assert.deepEqual([thread4.startSide, thread4.side, typeof thread4.startLine], ['LEFT', 'RIGHT', 'number'])
    // a renamed file: the comment goes on the new path
    const money = model.files.find((file: any) => file.status === 'renamed')
    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: money.id, start: at(money, '-'), note: 'Old side of a rename' })
    const thread5 = env.gh.ops('addPullRequestReviewThread')[4].vars.input
    assert.deepEqual([thread5.path, thread5.side], [money.path, 'LEFT'])
    // whole file
    const file = (await worker.request('mr.draft.save', { ...ref, kind: 'file', fileId: item.id, note: 'Whole file' })) as any
    assert.equal(file.ok, true, JSON.stringify(file.error))
    const thread6 = env.gh.ops('addPullRequestReviewThread')[5].vars.input
    assert.deepEqual([thread6.subjectType, thread6.line, thread6.side], ['FILE', undefined, undefined])
    // general: the review summary, kept by Spyhop until submit (GitHub refuses a body on a pending
    // review started without one); a second one is added to it
    const general1 = (await worker.request('mr.draft.save', { ...ref, kind: 'general', note: 'Looks good overall' })) as any
    assert.equal(general1.ok, true, JSON.stringify(general1.error))
    assert.equal(general1.draft.id, SUMMARY_ID)
    assert.match(general1.warning, /only with the submit/)
    const general2 = (await worker.request('mr.draft.save', { ...ref, kind: 'general', note: 'One more thing' })) as any
    assert.match(general2.warning, /one summary per review/)
    assert.equal(general2.draft.note, 'Looks good overall\n\nOne more thing')
    assert.equal(env.gh.state.reviews[0].body, '', 'nothing sent to GitHub yet')
    assert.ok(!env.gh.calls.some((call) => call.method === 'PUT'))
    // reply to the thread, resolving it after submit
    const reply = (await worker.request('mr.draft.save', {
      ...ref,
      kind: 'reply',
      discussionId: 'PRRT_kwDOAbc123',
      resolve: true,
      note: 'Fixed'
    })) as any
    assert.equal(reply.ok, true, JSON.stringify(reply.error))
    assert.match(reply.warning, /resolves the thread right after you submit/)
    assert.deepEqual(env.gh.ops('addPullRequestReviewThreadReply')[0].vars.input, {
      pullRequestReviewId: env.gh.state.reviews[0].node_id,
      pullRequestReviewThreadId: 'PRRT_kwDOAbc123',
      body: 'Fixed'
    })
    assert.equal(
      env.gh.calls.filter((call) => call.method === 'POST' && call.endpoint.endsWith('/reviews')).length,
      1,
      'one pending review, reused'
    )
    // the drafts as the panel sees them
    const reviewState = (await worker.request('mr.review.state', { mr: 7 })) as any
    assert.equal(reviewState.drafts.length, 8)
    assert.equal(reviewState.drafts[0].id, SUMMARY_ID)
    const replyDraft = reviewState.drafts.find((draft: any) => draft.replyTo)
    assert.deepEqual([replyDraft.replyTo, replyDraft.resolveDiscussion, replyDraft.position], ['PRRT_kwDOAbc123', true, null])
    assert.equal(reviewState.drafts.find((draft: any) => draft.note === 'On a removed line').position.old_line != null, true)
    assert.equal(reviewState.drafts.find((draft: any) => draft.note === 'Whole file').position.position_type, 'file')
    assert.ok(
      reviewState.discussions.every((discussion: any) => !discussion.id.startsWith('PRRT_pending')),
      'pending comments are drafts, not threads'
    )
    // edit a comment and the summary, delete one
    const edited = (await worker.request('mr.draft.save', { ...ref, kind: 'line', draftId: add.draft.id, note: 'Edited' })) as any
    assert.equal(edited.ok, true, JSON.stringify(edited.error))
    assert.equal(env.gh.ops('updatePullRequestReviewComment')[0].vars.input.pullRequestReviewCommentId, `PRRC_${add.draft.id}`)
    assert.equal(env.gh.state.comments.find((comment) => comment.id === add.draft.id).body, 'Edited')
    await worker.request('mr.draft.save', { ...ref, kind: 'general', draftId: SUMMARY_ID, note: 'Summary, edited' })
    assert.equal(((await worker.request('mr.review.state', { mr: 7 })) as any).drafts[0].note, 'Summary, edited')
    const del = (await worker.request('mr.draft.delete', { mr: 7, id: file.draft.id })) as any
    assert.equal(del.ok, true, JSON.stringify(del.error))
    assert.equal(env.gh.ops('deletePullRequestReviewComment').length, 1)
    // not one of the person's pending comments: refused before any write
    const writeCount = env.gh.writes().length
    assert.equal(((await worker.request('mr.draft.delete', { mr: 7, id: 101 })) as any).error.code, 'bad_draft')
    assert.equal(
      ((await worker.request('mr.draft.save', { ...ref, kind: 'reply', discussionId: 'x y', note: 'x' })) as any).error.code,
      'bad_discussion'
    )
    assert.equal(env.gh.writes().length, writeCount)
    // preview and submit, exactly the confirmed set
    const pre = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    assert.equal(pre.ok, true, JSON.stringify(pre.error))
    assert.equal(pre.items.length, 7)
    assert.equal(pre.items[0].where, 'review summary (general comment)')
    assert.ok(pre.items.some((i: any) => i.where === 'reply to a thread' && i.resolve))
    assert.deepEqual(pre.events, ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'])
    const stale = (await worker.request('mr.review.publish', { mr: 7, key, ids: pre.items.slice(1).map((i: any) => i.id) })) as any
    assert.equal(stale.error.code, 'conflict')
    const pub = (await worker.request('mr.review.publish', { mr: 7, key, ids: pre.items.map((i: any) => i.id) })) as any
    assert.equal(pub.ok, true, JSON.stringify(pub.error))
    assert.equal(pub.published, 7)
    assert.deepEqual(pub.warnings, [])
    assert.deepEqual(env.gh.state.submitted, [{ id: env.gh.state.reviews[0].id, event: 'COMMENT', body: 'Summary, edited', comments: 6 }])
    assert.deepEqual(env.gh.state.resolved, [['PRRT_kwDOAbc123', true]], 'the reply asked to resolve its thread')
    // nothing else was ever written
    const allowed =
      /^(POST repos\/shop\/web\/pulls\/7\/reviews(\/\d+\/events)?|PUT repos\/shop\/web\/pulls\/7\/reviews\/\d+|graphql (addPullRequestReviewThread|addPullRequestReviewThreadReply|updatePullRequestReviewComment|deletePullRequestReviewComment|resolveReviewThread))$/
    for (const write of env.gh.writes())
      assert.match(write.kind === 'rest' ? `${write.method} ${write.endpoint}` : `graphql ${write.op}`, allowed)
  } finally {
    await worker.deactivate()
    env.done()
  }
})

test('submit: APPROVE and REQUEST_CHANGES only when chosen; request changes needs a summary; resolve / reopen threads', async () => {
  const env = setup()
  const worker = await mountWorker(main, { host: env.host })
  try {
    const { key, model } = await loadModel(worker)
    const item = model.files.find((file: any) => file.path.endsWith('models/src/lib/item.ts'))
    await worker.request('mr.draft.save', { mr: 7, key, kind: 'line', fileId: item.id, start: at(item, '+'), note: 'nit' })
    let pre = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    const ids = pre.items.map((i: any) => i.id)
    const requestChanges = (await worker.request('mr.review.publish', { mr: 7, key, ids, event: 'REQUEST_CHANGES' })) as any
    assert.equal(requestChanges.error.code, 'needs_summary')
    assert.equal(((await worker.request('mr.review.publish', { mr: 7, key, ids, event: 'MERGE' as never })) as any).error.code, 'bad_event')
    assert.equal(env.gh.state.submitted.length, 0)
    await worker.request('mr.draft.save', { mr: 7, key, kind: 'general', note: 'Please fix the nit.' })
    pre = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    const ok = (await worker.request('mr.review.publish', {
      mr: 7,
      key,
      ids: pre.items.map((i: any) => i.id),
      event: 'REQUEST_CHANGES'
    })) as any
    assert.equal(ok.ok, true, JSON.stringify(ok.error))
    assert.equal(env.gh.state.submitted[0].event, 'REQUEST_CHANGES')
    // the next review is a new pending one; an approval with one comment
    await worker.request('mr.draft.save', { mr: 7, key, kind: 'line', fileId: item.id, start: at(item, '+'), note: 'ok now' })
    pre = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    const approved = (await worker.request('mr.review.publish', {
      mr: 7,
      key,
      ids: pre.items.map((i: any) => i.id),
      event: 'APPROVE'
    })) as any
    assert.equal(approved.ok, true, JSON.stringify(approved.error))
    assert.deepEqual(
      env.gh.state.submitted.map((submitted) => submitted.event),
      ['REQUEST_CHANGES', 'APPROVE']
    )
    assert.equal(env.gh.state.reviews.filter((review) => review.state === 'PENDING').length, 0)
    // the submitted reviews show as general entries
    const reviewState = (await worker.request('mr.review.state', { mr: 7 })) as any
    assert.ok(
      reviewState.discussions.some(
        (discussion: any) => discussion.id.startsWith('review:') && /^\*\*Requested changes\*\*/.test(discussion.notes[0].body)
      )
    )
    assert.ok(
      reviewState.discussions.some(
        (discussion: any) => discussion.id.startsWith('review:') && /^\*\*Approved\*\*/.test(discussion.notes[0].body)
      )
    )
    // threads
    const resolved = (await worker.request('mr.discussion.resolve', { mr: 7, discussionId: 'PRRT_kwDOAbc123', resolved: true })) as any
    const reopened = (await worker.request('mr.discussion.resolve', { mr: 7, discussionId: 'PRRT_kwDOAbc123', resolved: false })) as any
    assert.ok(resolved.ok && reopened.ok)
    assert.deepEqual(env.gh.state.resolved, [
      ['PRRT_kwDOAbc123', true],
      ['PRRT_kwDOAbc123', false]
    ])
    assert.equal(
      ((await worker.request('mr.discussion.resolve', { mr: 7, discussionId: 'issue:301', resolved: true })) as any).error.code,
      'bad_discussion',
      'a conversation comment is no thread'
    )
  } finally {
    await worker.deactivate()
    env.done()
  }
})

test('head moved: refused when the line changed; a pending review started on an older commit takes only unchanged lines', async () => {
  const env = setup()
  const worker = await mountWorker(main, { host: env.host })
  try {
    const first = await loadModel(worker)
    const item = first.model.files.find((file: any) => file.path.endsWith('models/src/lib/item.ts'))
    // start the pending review on the first head
    const one = (await worker.request('mr.draft.save', {
      mr: 7,
      key: first.key,
      kind: 'line',
      fileId: item.id,
      start: at(item, '+'),
      note: 'first'
    })) as any
    assert.equal(one.ok, true, JSON.stringify(one.error))
    // a new head that changes the line just commented on
    const plus = at(item, '+')
    const newLine = item.hunks[plus.h].lines[plus.i][2]
    const filePath = `${env.fx.root}/${item.path}`
    const lines = fs.readFileSync(filePath, 'utf8').split('\n')
    lines[newLine - 1] = `${lines[newLine - 1]} // edited`
    fs.writeFileSync(filePath, lines.join('\n'))
    env.git('commit', '-qam', 'edit')
    const head2 = env.git('rev-parse', 'HEAD')
    env.gh.state.pr.head.sha = head2
    // the panel still shows the first head: the same check as on GitLab
    const gone = (await worker.request('mr.draft.save', {
      mr: 7,
      key: first.key,
      kind: 'line',
      fileId: item.id,
      start: plus,
      note: 'moved'
    })) as any
    assert.equal(gone.error.code, 'head_moved')
    assert.match(gone.error.message, /The PR changed since the panel loaded/)
    const headCheck = (await worker.request('mr.headCheck', { mr: 7 })) as any
    assert.equal(headCheck.head, head2)
    // reloaded on the new head, but the pending review is still on the first: changed lines are refused there
    const second = await loadModel(worker)
    const item2 = second.model.files.find((file: any) => file.path.endsWith('models/src/lib/item.ts'))
    const lineIndex = item2.hunks
      .flatMap((hunk: any, hunkIndex: number) => hunk.lines.map((line: any, i: number) => ({ l: line, at: { h: hunkIndex, i } })))
      .find((entry: any) => entry.l[0] === '+' && entry.l[2] === newLine).at
    const refused = (await worker.request('mr.draft.save', {
      mr: 7,
      key: second.key,
      kind: 'line',
      fileId: item2.id,
      start: lineIndex,
      note: 'on the edit'
    })) as any
    assert.equal(refused.error.code, 'head_moved')
    assert.match(refused.error.message, /pending review on GitHub was started on commit/)
    const other = item2.hunks
      .flatMap((hunk: any, hunkIndex: number) => hunk.lines.map((line: any, i: number) => ({ l: line, at: { h: hunkIndex, i } })))
      .find((entry: any) => entry.l[0] === '+' && entry.l[2] !== newLine).at
    const okOld = (await worker.request('mr.draft.save', {
      mr: 7,
      key: second.key,
      kind: 'line',
      fileId: item2.id,
      start: other,
      note: 'unchanged line'
    })) as any
    assert.equal(okOld.ok, true, JSON.stringify(okOld.error))
    assert.match(okOld.warning, /started on an older commit/)
    // the preview says both drafts sit on an older version
    const pre = (await worker.request('mr.review.preview', { mr: 7, key: second.key })) as any
    assert.ok(pre.items.every((i: any) => i.outdated))
    assert.ok(pre.warnings.some((warning: string) => /older version of the PR; GitHub will show/.test(warning)))
  } finally {
    await worker.deactivate()
    env.done()
  }
})

test('older GitHub Enterprise: no subjectType on threads, no file comments (into the summary, naming the file)', async () => {
  const env = setup({ legacyThreads: true, noFileComments: true })
  const worker = await mountWorker(main, { host: env.host })
  try {
    const { key, model } = await loadModel(worker)
    const reviewState = (await worker.request('mr.review.state', { mr: 7 })) as any
    assert.equal(reviewState.ok, true, JSON.stringify(reviewState.error))
    assert.equal(reviewState.discussions[0].id, 'PRRT_kwDOAbc123')
    assert.ok(
      env.gh.calls.some((call) => call.kind === 'graphql' && !call.body.query.includes('subjectType')),
      'retried without subjectType'
    )
    const file = model.files[0]
    const answer = (await worker.request('mr.draft.save', { mr: 7, key, kind: 'file', fileId: file.id, note: 'About this file' })) as any
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.match(answer.warning, /does not take whole-file comments/)
    assert.equal(answer.draft.id, SUMMARY_ID)
    assert.ok(answer.draft.note.includes(file.path) && answer.draft.note.includes('About this file'))
    assert.equal(env.gh.state.reviews.length, 0, 'the pending review started for it was empty and is discarded')
    // a summary alone: the review is started at submit and gets it as its body
    let pre = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    assert.deepEqual(
      pre.items.map((i: any) => i.id),
      [SUMMARY_ID]
    )
    const pub = (await worker.request('mr.review.publish', { mr: 7, key, ids: [SUMMARY_ID] })) as any
    assert.equal(pub.ok, true, JSON.stringify(pub.error))
    assert.ok(env.gh.state.submitted[0].body!.includes('About this file'))
    pre = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    assert.deepEqual(pre.items, [], 'the summary is gone after the submit')
    // deleting a summary
    await worker.request('mr.draft.save', { mr: 7, key, kind: 'general', note: 'again' })
    const del = (await worker.request('mr.draft.delete', { mr: 7, id: SUMMARY_ID })) as any
    assert.equal(del.ok, true, JSON.stringify(del.error))
    assert.equal(((await worker.request('mr.review.state', { mr: 7 })) as any).drafts.length, 0)
  } finally {
    await worker.deactivate()
    env.done()
  }
})
