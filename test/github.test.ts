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
import * as V from '../src/view/logic.js'
import * as R from '../src/view/review.js'
import { makeFixtureRepo } from './fixture.ts'
import { mockGithub } from './github.ts'

const none = new Set<string>()

test('provider detection: gitlab.com, self-managed GitLab, github.com, GitHub Enterprise; ssh and https remotes', () => {
  const kind = (url: string, hosts = new Map(), gh: Set<string> = none) => detectProvider(parseRemoteUrl(url)!.host, hosts, gh)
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
  const m = hostMapFrom('# comment\nA.example.invalid = github\nb.example.invalid: gitlab, c.example.invalid=bitbucket')
  assert.deepEqual(
    [...m.map],
    [
      ['a.example.invalid', 'github'],
      ['b.example.invalid', 'gitlab']
    ]
  )
  assert.equal(m.warnings.length, 1)
  assert.deepEqual([...hostMapFrom('{"x.example.invalid":"GitHub"}').map], [['x.example.invalid', 'github']])
  assert.equal(hostMapFrom('{nope').warnings.length, 1)
  assert.equal(hostMapFrom('').map.size, 0)
  // gh's hosts.yml: top-level keys only
  const f = `${fs.mkdtempSync(`${os.tmpdir()}/spyhop-gh-`)}/hosts.yml`
  fs.writeFileSync(f, 'github.com:\n    user: me\n    git_protocol: ssh\nghe.example.invalid:\n    user: me\n')
  assert.deepEqual([...ghLoggedInHosts(f)], ['github.com', 'ghe.example.invalid'])
  assert.equal(ghLoggedInHosts('/nope/hosts.yml').size, 0)
  fs.rmSync(f.slice(0, f.lastIndexOf('/')), { recursive: true, force: true })
  // words
  assert.equal(refText('github', 7), 'PR #7')
  assert.equal(refText('gitlab', 7), 'MR !7')
  assert.equal(V.requestRef('github', 7), '#7')
  assert.equal(V.requestRef(undefined, 7), '!7', 'models cached before 0.8 are GitLab')
  assert.equal(V.hostWords('github').request, 'pull request')
})

const gitIn =
  (root: string) =>
  (...a: string[]) =>
    makeRun()('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...a], root).trim()

test('remotes: origin on GitHub; with an upstream remote (fork set-up) the PR is looked up there for both owners', () => {
  const fx = makeFixtureRepo({ typescript: false })
  try {
    const git = gitIn(fx.root)
    git('remote', 'set-url', 'origin', 'git@github.com:me/web.git')
    const run = makeRun()
    const solo = findRemote(fx.root, run, { ghHosts: none })!
    assert.deepEqual(
      [solo.name, solo.host, solo.projectPath, solo.provider, solo.headOwners],
      ['origin', 'github.com', 'me/web', 'github', undefined]
    )
    git('remote', 'add', 'upstream', 'https://github.com/shop/web.git')
    const up = findRemote(fx.root, run, { ghHosts: none })!
    assert.deepEqual([up.name, up.projectPath, up.headOwners], ['upstream', 'shop/web', ['me', 'shop']])
    const gh = mockGithub(run, {
      number: 9,
      title: 'From my fork',
      state: 'open',
      head: { ref: fx.branch, sha: fx.head, label: `me:${fx.branch}`, repo: { full_name: 'me/web', owner: { login: 'me' } } },
      base: { ref: 'master', sha: fx.base, repo: { id: 1, full_name: 'shop/web' } }
    })
    const p = providerFor(up, gh.run, fx.root)!
    assert.deepEqual(p.openForBranch(fx.branch), [{ iid: 9, title: 'From my fork', target: 'master' }])
    assert.deepEqual(
      gh.calls.map((c) => c.endpoint),
      [
        `repos/shop/web/pulls?head=me%3A${encodeURIComponent(fx.branch)}&state=open&per_page=20`,
        `repos/shop/web/pulls?head=shop%3A${encodeURIComponent(fx.branch)}&state=open&per_page=20`
      ]
    )
    // GitLab with an upstream stays on origin
    git('remote', 'set-url', 'origin', 'git@gitlab.example.invalid:me/web.git')
    git('remote', 'set-url', 'upstream', 'git@gitlab.example.invalid:shop/web.git')
    assert.equal(findRemote(fx.root, run, { ghHosts: none })!.name, 'origin')
    // Bitbucket: a remote without a provider; the load compares the branch
    git('remote', 'remove', 'upstream')
    git('remote', 'set-url', 'origin', 'git@bitbucket.org:shop/web.git')
    const bb = findRemote(fx.root, run, { ghHosts: none })!
    assert.equal(bb.provider, null)
    const t = resolveTarget({ mode: 'auto' }, resolveRepo(fx.root, run), bb, run, { ghHosts: none })
    assert.equal(t.mode, 'branch')
    assert.match(t.notes[0], /neither GitLab nor GitHub/)
    assert.throws(
      () => resolveTarget({ mode: 'mr', mr: 3 }, resolveRepo(fx.root, run), bb, run),
      (e: any) => e.code === 'no_provider'
    )
  } finally {
    fx.dispose()
  }
})

test('gh writes: body through a private temp file, only the pending review endpoints and fixed GraphQL operations', () => {
  const seen: { args: string[]; body: string | null; mode: number | null }[] = []
  const g = makeGh(
    (cmd, args) => {
      const i = args.indexOf('--input')
      const st = i >= 0 ? fs.statSync(args[i + 1]) : null
      seen.push({ args, body: i >= 0 ? fs.readFileSync(args[i + 1], 'utf8') : null, mode: st ? st.mode & 0o777 : null })
      return '{"data":{"ok":true}}'
    },
    '/tmp',
    'ghe.example.invalid'
  )
  g.send('POST', 'repos/a/b/pulls/7/reviews', { commit_id: 'c', body: 'hi "there"' })
  assert.deepEqual(seen[0].args.slice(0, 5), ['api', '--hostname', 'ghe.example.invalid', '-X', 'POST'])
  assert.equal(seen[0].args[seen[0].args.length - 1], 'repos/a/b/pulls/7/reviews')
  assert.equal(seen[0].mode, 0o600)
  assert.ok(!fs.existsSync(seen[0].args[seen[0].args.indexOf('--input') + 1]), 'temp body removed')
  assert.ok(!seen[0].args.some((a) => a.includes('there')), 'the text never goes on the command line')
  g.send('PUT', 'repos/a/b/pulls/7/reviews/12', { body: 'x' })
  g.send('POST', 'repos/a/b/pulls/7/reviews/12/events', { event: 'COMMENT' })
  g.send('DELETE', 'repos/a/b/pulls/7/reviews/12')
  for (const [m, bad] of [
    ['POST', 'repos/a/b/pulls/7/comments'],
    ['POST', 'repos/a/b/issues/7/comments'],
    ['PUT', 'repos/a/b/pulls/7/merge'],
    ['POST', 'repos/a/b/pulls/7/reviews/12/dismissals'],
    ['DELETE', 'repos/a/b/pulls/7/reviews'],
    ['PUT', 'repos/a/b/pulls/7/reviews/12/events'],
    ['POST', 'repos/a/../b/pulls/7/reviews']
  ] as const) {
    assert.throws(() => g.send(m, bad, {}), /Refusing/)
  }
  assert.throws(() => g.get('graphql'), /Refusing/)
  assert.throws(() => g.graphql('mergePullRequest' as never, {}), /Refusing/)
  const data = g.graphql('resolve', { input: { threadId: 'PRRT_x' } })
  assert.deepEqual(data, { ok: true })
  const q = JSON.parse(seen[seen.length - 1].body!)
  assert.match(q.query, /^mutation\(\$input:ResolveReviewThreadInput!\)\{resolveReviewThread/)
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
  const f = {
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
  const placed = R.placeOnFile(
    f,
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
    !R.threadHtml({ id: 'issue:1', canReply: false, resolvable: false, notes: [{ body: 'x', author: 'a', createdAt: '' }] }).includes(
      'data-reply'
    )
  )
  assert.ok(R.threadHtml({ id: 'PRRT_1', resolvable: true, notes: [{ body: 'x', author: 'a', createdAt: '' }] }).includes('data-reply'))
  assert.equal(R.submitEventHtml(['COMMENT']), '')
  assert.match(
    R.submitEventHtml(['COMMENT', 'APPROVE', 'REQUEST_CHANGES']),
    /value="COMMENT" checked.*value="APPROVE" .*value="REQUEST_CHANGES"/s
  )
})

// ---------- PR lookup, diff refs and fetching on the fixture repo ----------

/** The fixture on github.com/shop/web, with master moved on after the branch (merge-base ≠ base tip). */
function githubFixture(opts: { fork?: boolean } = {}) {
  const fx = makeFixtureRepo({ typescript: false })
  const git = gitIn(fx.root)
  git('remote', 'set-url', 'origin', 'git@github.com:shop/web.git')
  git('checkout', '-q', 'master')
  fs.writeFileSync(`${fx.root}/CHANGELOG.md`, '# later on master\n')
  git('add', '-A')
  git('commit', '-qm', 'master moves on')
  const tip = git('rev-parse', 'HEAD')
  git('update-ref', 'refs/remotes/origin/master', tip)
  git('checkout', '-q', fx.branch)
  const pr = {
    number: 7,
    title: 'Shop items',
    body: 'Adds items.',
    html_url: 'https://github.com/shop/web/pull/7',
    state: 'open',
    draft: false,
    user: { login: 'dev' },
    node_id: 'PR_7',
    head: {
      ref: fx.branch,
      sha: fx.head,
      label: `${opts.fork ? 'someone' : 'shop'}:${fx.branch}`,
      repo: { full_name: opts.fork ? 'someone/web' : 'shop/web', owner: { login: opts.fork ? 'someone' : 'shop' } }
    },
    base: { ref: 'master', sha: tip, repo: { id: 55, full_name: 'shop/web' } }
  }
  return { fx, git, tip, pr }
}

test('PR lookup: pulls?head=owner:branch, merge-base diff refs, branch fetch; a fork PR fetches refs/pull/<n>/head', () => {
  const { fx, tip, pr } = githubFixture()
  try {
    resetGithubState()
    const gh = mockGithub(makeRun(), pr)
    const repo = resolveRepo(fx.root, gh.run)
    const remote = findRemote(fx.root, gh.run, { ghHosts: none })!
    const stages: string[] = []
    const t = resolveTarget({ mode: 'auto' }, repo, remote, gh.run, { fetch: true, ghHosts: none, onStage: (s) => stages.push(s) })
    assert.equal(t.mode, 'mr')
    assert.equal(t.mr!.iid, 7)
    assert.equal(t.mr!.provider, 'github')
    assert.equal(t.mr!.url, 'https://github.com/shop/web/pull/7')
    assert.equal(t.head, fx.head)
    assert.equal(t.base, fx.base, 'base = merge-base(base.sha, head.sha), as "Files changed" shows')
    assert.notEqual(t.base, tip)
    assert.deepEqual(stages, ['Fetching the PR branches'])
    assert.equal(gh.calls[0].endpoint, `repos/shop/web/pulls?head=shop%3A${encodeURIComponent(fx.branch)}&state=open&per_page=20`)
    assert.ok(gh.calls.every((c) => c.host === 'github.com' && c.method === 'GET'))
    assert.ok(
      gh.fetches[0].includes(`+refs/heads/${fx.branch}:refs/remotes/origin/${fx.branch}`) &&
        gh.fetches[0].includes('+refs/heads/master:refs/remotes/origin/master')
    )
    assert.ok(!gh.fetches[0].some((a) => a.includes('refs/pull/')), 'a same-repo PR needs only its branches')
    // typed number; a missing PR
    assert.equal(resolveTarget({ mode: 'mr', mr: 7 }, repo, remote, gh.run).mr!.title, 'Shop items')
    assert.throws(
      () => resolveTarget({ mode: 'mr', mr: 8 }, repo, remote, gh.run),
      (e: any) => e.code === 'mr_not_found' && /PR #8 was not found in shop\/web/.test(e.message)
    )
    assert.throws(
      () => resolveTarget({ mode: 'mr', mr: 0 }, repo, remote, gh.run),
      (e: any) => e.code === 'bad_mr' && /PR number/.test(e.message)
    )
    // no open PR: the branch comparison
    gh.state.pr.state = 'closed'
    const b = resolveTarget({ mode: 'auto' }, repo, remote, gh.run)
    assert.equal(b.mode, 'branch')
    assert.match(b.notes[0], /No open PR for branch/)
  } finally {
    fx.dispose()
  }
  const f2 = githubFixture({ fork: true })
  try {
    resetGithubState()
    const gh = mockGithub(makeRun(), f2.pr)
    const t = resolveTarget(
      { mode: 'mr', mr: 7 },
      resolveRepo(f2.fx.root, gh.run),
      findRemote(f2.fx.root, gh.run, { ghHosts: none }),
      gh.run,
      { fetch: true }
    )
    assert.equal(t.mode, 'mr')
    assert.deepEqual(
      gh.fetches[0].filter((a) => a.startsWith('+')),
      ['+refs/heads/master:refs/remotes/origin/master', '+refs/pull/7/head:refs/remotes/origin/pull/7']
    )
  } finally {
    f2.fx.dispose()
  }
})

test('merge-base: from the clone, else GitHub compare when the commits are not here yet', () => {
  resetGithubState()
  const a = 'a'.repeat(40)
  const b = 'b'.repeat(40)
  const gh = mockGithub(
    (cmd) => {
      if (cmd === 'git') throw new Error('fatal: Not a valid commit name')
      return ''
    },
    {
      number: 3,
      title: 't',
      state: 'open',
      head: { ref: 'x', sha: b, label: 'o:x', repo: { full_name: 'o/r' } },
      base: { ref: 'main', sha: a, repo: { full_name: 'o/r' } }
    },
    { compare: { [`${a}...${b}`]: 'c'.repeat(40) } }
  )
  const p = providerFor({ name: 'origin', url: '', host: 'github.com', projectPath: 'o/r', provider: 'github' }, gh.run, '/tmp')!
  assert.deepEqual(p.currentRefs(3), { base_sha: 'c'.repeat(40), start_sha: 'c'.repeat(40), head_sha: b })
  p.currentRefs(3)
  assert.equal(gh.calls.filter((c) => c.endpoint.includes('/compare/')).length, 1, 'remembered per base...head')
})

test('picker: open PRs of the workspace branches by gh, other hosts left out', () => {
  const { fx, pr } = githubFixture()
  try {
    resetGithubState()
    const gh = mockGithub(makeRun(), pr)
    const list = gitWorkspaces([{ id: 'w1', name: 'fixture', path: fx.root, branch: fx.branch, hostId: 'local' }], gh.run, {
      ghHosts: none
    })
    assert.equal(list[0].remote!.provider, 'github')
    const { byKey, failed } = openMrsByProject(list, gh.run)
    assert.deepEqual(failed, [])
    assert.deepEqual(byKey.get('github.com/shop/web')!.get(fx.branch), { iid: 7, title: 'Shop items', target: 'master' })
    assert.equal(gh.calls[0].endpoint, 'repos/shop/web/pulls?state=open&per_page=100&page=1')
    assert.match(
      V.workspaceMenuHtml(
        [
          {
            id: 'w1',
            name: 'fixture',
            project: 'web',
            path: fx.root,
            branch: fx.branch,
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
    fx.dispose()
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

function setup(opts: Parameters<typeof mockGithub>[2] & { fork?: boolean } = {}) {
  const g = githubFixture(opts)
  resetGithubState()
  const gh = mockGithub(makeRun(), g.pr, {
    threads: [thread('libs/shop/models/src/lib/item.ts')],
    issueComments: [{ id: 301, body: 'Thanks!', created_at: '2026-12-02T10:00:00Z', user: { login: 'dev' } }],
    ...opts
  })
  main.deps.run = gh.run
  main.deps.cacheDir = null
  main.deps.globalTsRoot = null
  main.deps.ghHosts = none
  const id = `repo-1::${g.fx.root}`
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: id, branch: g.fx.branch, displayName: 'fixture', terminals: [] },
      'workspace.list': {
        workspaces: [{ id, kind: 'worktree', name: 'fixture', path: g.fx.root, branch: g.fx.branch, hostId: 'local' }],
        truncated: false
      }
    }
  })
  return {
    ...g,
    gh,
    host,
    done: () => {
      main.deps.run = null
      main.deps.cacheDir = undefined
      main.deps.globalTsRoot = undefined
      main.deps.ghHosts = undefined
      g.fx.dispose()
    }
  }
}
async function loadModel(worker: Awaited<ReturnType<typeof mountWorker>>) {
  const res = (await worker.request('mr.load', {})) as any
  assert.equal(res.ok, true, JSON.stringify(res.error))
  let text = ''
  for (let i = 0; i < res.chunks; i++) text += ((await worker.request('mr.chunk', { key: res.key, index: i })) as any).data
  return { res, key: res.key, model: JSON.parse(text) }
}
const at = (f: any, sign: string, nth = 0) => {
  let k = 0
  for (let h = 0; h < f.hunks.length; h++)
    for (let i = 0; i < f.hunks[h].lines.length; i++) if (f.hunks[h].lines[i][0] === sign && k++ === nth) return { h, i }
  throw new Error(`no ${sign} line in ${f.path}`)
}

test('mr.load and review state on GitHub: PR #7, threads (pending ones dropped), conversation comments, provider words', async () => {
  const env = setup()
  const worker = await mountWorker(main, { host: env.host })
  try {
    const { res, model } = await loadModel(worker)
    assert.deepEqual(res.remote, { host: 'github.com', projectPath: 'shop/web', provider: 'github' })
    assert.equal(res.target.mr, 7)
    assert.equal(model.mr.provider, 'github')
    assert.equal(model.refs.base, env.fx.base)
    assert.ok(!model.files.some((f: any) => f.path === 'CHANGELOG.md'), "master's later commit is not in the PR diff")
    assert.ok(worker.posts.some((p) => p.event === 'mr.progress' && (p.payload as any).stage === 'Asking GitHub for the pull request'))
    const st = (await worker.request('mr.review.state', { mr: 7 })) as any
    assert.equal(st.ok, true, JSON.stringify(st.error))
    assert.equal(st.provider, 'github')
    assert.deepEqual(st.events, ['COMMENT', 'APPROVE', 'REQUEST_CHANGES'])
    assert.deepEqual(st.drafts, [])
    const [t, ic] = st.discussions
    assert.deepEqual(
      [t.id, t.resolvable, t.resolved, t.outdated, t.position.new_line, t.notes[0].author, t.notes[0].authorName],
      ['PRRT_kwDOAbc123', true, false, false, 3, 'rev', 'Rev']
    )
    assert.deepEqual([ic.id, ic.resolvable, ic.canReply, ic.position, ic.notes[0].body], ['issue:301', false, false, null, 'Thanks!'])
    assert.equal(st.refs.head_sha, env.fx.head)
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
    const item = model.files.find((f: any) => f.path.endsWith('models/src/lib/item.ts'))
    const add = (await worker.request('mr.draft.save', {
      ...ref,
      kind: 'line',
      fileId: item.id,
      start: at(item, '+'),
      note: 'On an added line'
    })) as any
    assert.equal(add.ok, true, JSON.stringify(add.error))
    assert.equal(add.warning, null)
    const posts = env.gh.calls.filter((c) => c.method === 'POST' && c.endpoint === 'repos/shop/web/pulls/7/reviews')
    assert.equal(posts.length, 1)
    assert.deepEqual(posts[0].body, { commit_id: env.fx.head }, 'pending: no event, on the PR head')
    const t1 = env.gh.ops('addPullRequestReviewThread')[0].vars.input
    assert.deepEqual(
      { ...t1, line: typeof t1.line },
      { pullRequestReviewId: env.gh.state.reviews[0].node_id, path: item.path, body: 'On an added line', line: 'number', side: 'RIGHT' }
    )
    // a removed line: LEFT
    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: item.id, start: at(item, '-'), note: 'On a removed line' })
    const t2 = env.gh.ops('addPullRequestReviewThread')[1].vars.input
    assert.equal(t2.side, 'LEFT')
    // context: RIGHT with its new line number
    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: item.id, start: at(item, ' '), note: 'On context' })
    assert.equal(env.gh.ops('addPullRequestReviewThread')[2].vars.input.side, 'RIGHT')
    // a range from the removed line to the added one below it: start LEFT, end RIGHT
    const s = at(item, '-')
    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: item.id, start: s, end: { h: s.h, i: s.i + 1 }, note: 'Range' })
    const t4 = env.gh.ops('addPullRequestReviewThread')[3].vars.input
    assert.deepEqual([t4.startSide, t4.side, typeof t4.startLine], ['LEFT', 'RIGHT', 'number'])
    // a renamed file: the comment goes on the new path
    const money = model.files.find((f: any) => f.status === 'renamed')
    await worker.request('mr.draft.save', { ...ref, kind: 'line', fileId: money.id, start: at(money, '-'), note: 'Old side of a rename' })
    const t5 = env.gh.ops('addPullRequestReviewThread')[4].vars.input
    assert.deepEqual([t5.path, t5.side], [money.path, 'LEFT'])
    // whole file
    const file = (await worker.request('mr.draft.save', { ...ref, kind: 'file', fileId: item.id, note: 'Whole file' })) as any
    assert.equal(file.ok, true, JSON.stringify(file.error))
    const t6 = env.gh.ops('addPullRequestReviewThread')[5].vars.input
    assert.deepEqual([t6.subjectType, t6.line, t6.side], ['FILE', undefined, undefined])
    // general: the review summary, kept by Spyhop until submit (GitHub refuses a body on a pending
    // review started without one); a second one is added to it
    const g1 = (await worker.request('mr.draft.save', { ...ref, kind: 'general', note: 'Looks good overall' })) as any
    assert.equal(g1.ok, true, JSON.stringify(g1.error))
    assert.equal(g1.draft.id, SUMMARY_ID)
    assert.match(g1.warning, /only with the submit/)
    const g2 = (await worker.request('mr.draft.save', { ...ref, kind: 'general', note: 'One more thing' })) as any
    assert.match(g2.warning, /one summary per review/)
    assert.equal(g2.draft.note, 'Looks good overall\n\nOne more thing')
    assert.equal(env.gh.state.reviews[0].body, '', 'nothing sent to GitHub yet')
    assert.ok(!env.gh.calls.some((c) => c.method === 'PUT'))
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
    assert.equal(env.gh.calls.filter((c) => c.method === 'POST' && c.endpoint.endsWith('/reviews')).length, 1, 'one pending review, reused')
    // the drafts as the panel sees them
    const st = (await worker.request('mr.review.state', { mr: 7 })) as any
    assert.equal(st.drafts.length, 8)
    assert.equal(st.drafts[0].id, SUMMARY_ID)
    const r = st.drafts.find((d: any) => d.replyTo)
    assert.deepEqual([r.replyTo, r.resolveDiscussion, r.position], ['PRRT_kwDOAbc123', true, null])
    assert.equal(st.drafts.find((d: any) => d.note === 'On a removed line').position.old_line != null, true)
    assert.equal(st.drafts.find((d: any) => d.note === 'Whole file').position.position_type, 'file')
    assert.ok(
      st.discussions.every((d: any) => !d.id.startsWith('PRRT_pending')),
      'pending comments are drafts, not threads'
    )
    // edit a comment and the summary, delete one
    const ed = (await worker.request('mr.draft.save', { ...ref, kind: 'line', draftId: add.draft.id, note: 'Edited' })) as any
    assert.equal(ed.ok, true, JSON.stringify(ed.error))
    assert.equal(env.gh.ops('updatePullRequestReviewComment')[0].vars.input.pullRequestReviewCommentId, `PRRC_${add.draft.id}`)
    assert.equal(env.gh.state.comments.find((c) => c.id === add.draft.id).body, 'Edited')
    await worker.request('mr.draft.save', { ...ref, kind: 'general', draftId: SUMMARY_ID, note: 'Summary, edited' })
    assert.equal(((await worker.request('mr.review.state', { mr: 7 })) as any).drafts[0].note, 'Summary, edited')
    const del = (await worker.request('mr.draft.delete', { mr: 7, id: file.draft.id })) as any
    assert.equal(del.ok, true, JSON.stringify(del.error))
    assert.equal(env.gh.ops('deletePullRequestReviewComment').length, 1)
    // not one of the person's pending comments: refused before any write
    const n = env.gh.writes().length
    assert.equal(((await worker.request('mr.draft.delete', { mr: 7, id: 101 })) as any).error.code, 'bad_draft')
    assert.equal(
      ((await worker.request('mr.draft.save', { ...ref, kind: 'reply', discussionId: 'x y', note: 'x' })) as any).error.code,
      'bad_discussion'
    )
    assert.equal(env.gh.writes().length, n)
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
    for (const w of env.gh.writes()) assert.match(w.kind === 'rest' ? `${w.method} ${w.endpoint}` : `graphql ${w.op}`, allowed)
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
    const item = model.files.find((f: any) => f.path.endsWith('models/src/lib/item.ts'))
    await worker.request('mr.draft.save', { mr: 7, key, kind: 'line', fileId: item.id, start: at(item, '+'), note: 'nit' })
    let pre = (await worker.request('mr.review.preview', { mr: 7, key })) as any
    const ids = pre.items.map((i: any) => i.id)
    const rc = (await worker.request('mr.review.publish', { mr: 7, key, ids, event: 'REQUEST_CHANGES' })) as any
    assert.equal(rc.error.code, 'needs_summary')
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
    const ap = (await worker.request('mr.review.publish', { mr: 7, key, ids: pre.items.map((i: any) => i.id), event: 'APPROVE' })) as any
    assert.equal(ap.ok, true, JSON.stringify(ap.error))
    assert.deepEqual(
      env.gh.state.submitted.map((s) => s.event),
      ['REQUEST_CHANGES', 'APPROVE']
    )
    assert.equal(env.gh.state.reviews.filter((r) => r.state === 'PENDING').length, 0)
    // the submitted reviews show as general entries
    const st = (await worker.request('mr.review.state', { mr: 7 })) as any
    assert.ok(st.discussions.some((d: any) => d.id.startsWith('review:') && /^\*\*Requested changes\*\*/.test(d.notes[0].body)))
    assert.ok(st.discussions.some((d: any) => d.id.startsWith('review:') && /^\*\*Approved\*\*/.test(d.notes[0].body)))
    // threads
    const r1 = (await worker.request('mr.discussion.resolve', { mr: 7, discussionId: 'PRRT_kwDOAbc123', resolved: true })) as any
    const r2 = (await worker.request('mr.discussion.resolve', { mr: 7, discussionId: 'PRRT_kwDOAbc123', resolved: false })) as any
    assert.ok(r1.ok && r2.ok)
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
    const item = first.model.files.find((f: any) => f.path.endsWith('models/src/lib/item.ts'))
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
    const p = `${env.fx.root}/${item.path}`
    const lines = fs.readFileSync(p, 'utf8').split('\n')
    lines[newLine - 1] = `${lines[newLine - 1]} // edited`
    fs.writeFileSync(p, lines.join('\n'))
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
    const hc = (await worker.request('mr.headCheck', { mr: 7 })) as any
    assert.equal(hc.head, head2)
    // reloaded on the new head, but the pending review is still on the first: changed lines are refused there
    const second = await loadModel(worker)
    const item2 = second.model.files.find((f: any) => f.path.endsWith('models/src/lib/item.ts'))
    const idx = item2.hunks
      .flatMap((h: any, hi: number) => h.lines.map((l: any, i: number) => ({ l, at: { h: hi, i } })))
      .find((x: any) => x.l[0] === '+' && x.l[2] === newLine).at
    const refused = (await worker.request('mr.draft.save', {
      mr: 7,
      key: second.key,
      kind: 'line',
      fileId: item2.id,
      start: idx,
      note: 'on the edit'
    })) as any
    assert.equal(refused.error.code, 'head_moved')
    assert.match(refused.error.message, /pending review on GitHub was started on commit/)
    const other = item2.hunks
      .flatMap((h: any, hi: number) => h.lines.map((l: any, i: number) => ({ l, at: { h: hi, i } })))
      .find((x: any) => x.l[0] === '+' && x.l[2] !== newLine).at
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
    assert.ok(pre.warnings.some((w: string) => /older version of the PR; GitHub will show/.test(w)))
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
    const st = (await worker.request('mr.review.state', { mr: 7 })) as any
    assert.equal(st.ok, true, JSON.stringify(st.error))
    assert.equal(st.discussions[0].id, 'PRRT_kwDOAbc123')
    assert.ok(
      env.gh.calls.some((c) => c.kind === 'graphql' && !c.body.query.includes('subjectType')),
      'retried without subjectType'
    )
    const f = model.files[0]
    const res = (await worker.request('mr.draft.save', { mr: 7, key, kind: 'file', fileId: f.id, note: 'About this file' })) as any
    assert.equal(res.ok, true, JSON.stringify(res.error))
    assert.match(res.warning, /does not take whole-file comments/)
    assert.equal(res.draft.id, SUMMARY_ID)
    assert.ok(res.draft.note.includes(f.path) && res.draft.note.includes('About this file'))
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
