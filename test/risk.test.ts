// AI risk analysis with a mocked claude runner (good output, bad JSON then retry, twice bad,
// timeout, cancel), the chunking and limits, the real runner's kill on timeout / cancel with a fake
// `claude` script, and the worker's run → progress → cached result. Never calls the real claude.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker.ts'
import { makeRun, ReviewError } from '../src/core/exec.ts'
import * as RK from '../src/core/risk.ts'
import type { ReviewModel } from '../src/core/types.ts'
import { makeFixtureRepo } from './fixture.ts'
import { mockGitlab } from './gitlab.ts'

function fakeModel(n = 6, linesEach = 20): ReviewModel {
  const cats: [string, string][] = [
    ['api', 'API'],
    ['services', 'Services'],
    ['tests', 'Tests']
  ]
  const files = Array.from({ length: n }, (_, k) => ({
    id: `f${k}`,
    status: 'changed' as const,
    oldPath: null,
    path: k === n - 1 ? 'pnpm-lock.yaml' : `src/${cats[k % 3][0]}/file${k}.ts`,
    add: linesEach,
    del: 1,
    binary: false,
    hunks: [
      {
        header: '@@ -1,2 +1,21 @@',
        lines: [
          [' ', 1, 1, 'const a = 1'],
          ['-', 2, null, 'old()'],
          ...Array.from({ length: linesEach }, (_, i) => ['+', null, i + 2, `line ${i} of file ${k}`])
        ] as any
      }
    ],
    project: 'p',
    projectRoot: 'src',
    category: cats[k % 3][0],
    rule: 'r',
    test: cats[k % 3][0] === 'tests',
    lang: 'ts',
    stories: false,
    order: k + 1,
    symbols: [{ name: `fn${k}`, kind: 'function', status: 'changed' as const, meta: {}, metaChanges: [], members: [] }]
  }))
  return {
    modelVersion: 3,
    generatedAt: '',
    mode: 'mr',
    symbols: true,
    mr: {
      iid: 7,
      title: 'T',
      url: '',
      source: 's',
      target: 'm',
      state: 'opened',
      draft: false,
      author: null,
      projectId: 1,
      projectPath: 'g/p'
    },
    refs: { base: 'b'.repeat(40), head: 'h'.repeat(40), mergeBase: 'b'.repeat(40), start: 'b'.repeat(40) },
    totals: { files: n, add: n * linesEach, del: n },
    statCheck: { shortstat: '', ok: true, hunks: true },
    categories: cats,
    layoutColumns: cats.map(([id, l], i) => [id, l, i]),
    layout: { id: 'backend', label: 'b', cols: [], why: '', warnings: [] },
    files,
    external: [],
    edges: [{ from: 'f0', to: 'f1', kind: 'import', names: ['fn1'] }],
    unresolved: [],
    unclassified: []
  }
}
const settings = (over: Partial<RK.RiskSettings> = {}): RK.RiskSettings => ({ ...RK.DEFAULT_RISK_SETTINGS, ...over })
const asked = (stdin: string) =>
  /## FILES TO RATE\n([\s\S]*?)\n\n## Diffs/
    .exec(stdin)![1]
    .split('\n')
    .map((l) => l.replace(/^- /, ''))
const good = (stdin: string, risk: RK.Risk = 'high') =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    total_cost_usd: 0.01,
    structured_output: {
      summary: 'Watch the API.',
      files: asked(stdin).map((p) => ({
        path: p,
        risk,
        findings: [
          {
            severity: risk,
            lines: { start: 3, end: 3, side: 'new' },
            title: `Because of ${p}`,
            risk: 'It may break.',
            why: 'line 3',
            check: 'look at line 3',
            confidence: 'high',
            kind: 'logic'
          }
        ]
      }))
    }
  })

test('input: numbered diff with column, symbols and imports; lockfiles skipped; chunks by column within limits', () => {
  const m = fakeModel(7)
  const plan = RK.planChunks(m, { chunkChars: 100_000, maxChars: 400_000 })
  assert.deepEqual(plan.skipped, [{ path: 'pnpm-lock.yaml', why: 'lockfile' }])
  assert.equal(plan.chunks.length, 1)
  const text = plan.chunks[0][0].text
  assert.match(text, /^### FILE src\/api\/file0\.ts\nstatus: changed · column: API/)
  assert.match(text, /symbols: changed function fn0/)
  assert.match(text, /imports: f1/)
  assert.match(text, /\n\+2\| line 0 of file 0/)
  assert.match(text, /\n-o2\| old\(\)/)
  assert.match(text, /\n 1\| const a = 1/)
  // in column order: API files first, then services, then tests
  assert.deepEqual(
    plan.chunks[0].map((c) => c.file.category),
    ['api', 'api', 'services', 'services', 'tests', 'tests']
  )
  // small chunks: split, never mixing past the size
  const small = RK.planChunks(m, { chunkChars: plan.chunks[0][0].text.length * 2 + 10, maxChars: 400_000 })
  assert.ok(small.chunks.length >= 3)
  assert.ok(small.chunks.every((ch) => ch.reduce((n, c) => n + c.text.length, 0) <= plan.chunks[0][0].text.length * 2 + 10))
  // total limit: tests are dropped first and listed with the reason
  const one = plan.chunks[0][0].text.length
  const tight = RK.planChunks(m, { chunkChars: 100_000, maxChars: one * 4 + 5 })
  assert.equal(tight.chunks.flat().length, 4)
  assert.ok(tight.skipped.filter((s) => /limit/.test(s.why)).every((s) => s.path.includes('/tests/')))
  const prompt = RK.chunkPrompt(m, { title: 'Add API', description: 'Adds the API.' }, plan.chunks[0], 0, 1, plan)
  assert.match(prompt, /# Merge request: Add API\n\n## Description\nAdds the API\./)
  assert.match(prompt, /## FILES TO RATE\n- src\/api\/file0\.ts/)
})

test('claude command: print mode, JSON output with a schema, no tools, no MCP, no session; model and effort from settings', () => {
  const a = RK.claudeArgs(settings({ model: 'claude-opus-5-5', effort: 'high', maxBudgetUsd: 2 }))
  const val = (f: string) => a[a.indexOf(f) + 1]
  assert.equal(a[0], '-p')
  assert.equal(val('--output-format'), 'json')
  assert.equal(val('--model'), 'claude-opus-5-5')
  assert.equal(val('--tools'), '', 'no tools at all')
  assert.ok(a.includes('--strict-mcp-config') && a.includes('--no-session-persistence') && a.includes('--disable-slash-commands'))
  assert.equal(val('--effort'), 'high')
  assert.equal(val('--max-budget-usd'), '2')
  assert.deepEqual(JSON.parse(val('--json-schema')), RK.RISK_SCHEMA)
  assert.ok(!a.includes('--effort') || RK.claudeArgs(settings()).indexOf('--effort') === -1)
  assert.deepEqual(RK.riskSettingsFrom({ riskModel: '', riskEffort: 'default', riskMaxChars: 5, riskTimeoutSec: 99999 }), {
    ...RK.DEFAULT_RISK_SETTINGS,
    maxChars: 10_000,
    timeoutSec: 1800
  })
})

test('output: findings validated, ranges cleaned, one finding per distinct risk, file risk at least its worst finding; claude result parsing', () => {
  const fd = (o: Record<string, unknown>) => ({
    severity: 'medium',
    lines: { start: 52, end: 55, side: 'new' },
    title: 't',
    risk: 'r',
    why: 'w',
    check: 'c',
    confidence: 'high',
    kind: 'logic',
    ...o
  })
  const v = RK.validateAnswer(
    {
      summary: ' s ',
      files: [
        {
          path: 'a.ts',
          risk: 'low',
          findings: [
            fd({
              severity: 'high',
              title: 'Maps Shelf done to finished',
              risk: 'Value must match the catalog-client ShelfStatus exactly; a mismatch causes upstream errors.'
            }),
            fd({
              severity: 'medium',
              lines: { start: 58, end: 60, side: 'new' },
              title: 'Maps Shelf done to finished',
              risk: 'The value must match the catalog-client ShelfStatus exactly, a mismatch causes upstream errors.'
            }),
            fd({
              title: 'A very long title with many more words than eight words allowed here',
              lines: { start: 9, end: 3, side: 'old' },
              confidence: 'sure',
              kind: 'nope'
            }),
            fd({ title: 'Whole file', lines: null })
          ]
        },
        { path: 'other.ts', risk: 'low', findings: [] }
      ]
    },
    ['src/a.ts']
  )
  assert.equal(v.summary, 's')
  assert.equal(v.files.length, 1)
  const f = v.files[0]
  assert.equal(f.path, 'src/a.ts')
  assert.equal(f.risk, 'high', 'the file risk follows its worst finding')
  assert.equal(f.findings!.length, 3, 'the near-identical Shelf findings merged')
  assert.deepEqual(f.findings![0].lines, { start: 52, end: 60, side: 'new' }, 'merged into one wider range, highest severity kept')
  assert.equal(f.findings![0].severity, 'high')
  const odd = f.findings!.find((x) => x.title.startsWith('A very long'))!
  assert.deepEqual(odd.lines, { start: 9, end: 9, side: 'old' }, 'end before start: one line')
  assert.ok(odd.title.split(' ').length <= 10)
  assert.equal(odd.confidence, 'medium')
  assert.equal(odd.kind, undefined)
  assert.equal(f.findings!.find((x) => x.title === 'Whole file')!.lines, null)
  assert.throws(() => RK.validateAnswer({ files: [] }, ['a']), /summary/)
  assert.throws(() => RK.validateAnswer({ summary: '', files: [{ path: 'a', risk: 'huge', findings: [] }] }, ['a']), /bad risk/)
  assert.throws(
    () => RK.validateAnswer({ summary: '', files: [{ path: 'a', risk: 'low', findings: [fd({ title: '' })] }] }, ['a']),
    /no title/
  )
  assert.throws(() => RK.validateAnswer({ summary: '', files: [{ path: 'a', risk: 'low' }] }, ['a']), /no findings list/)
  assert.throws(() => RK.validateAnswer({ summary: '', files: [] }, ['a']), /no file/)
  // the schema asks for exactly these fields
  const item = (RK.RISK_SCHEMA as any).properties.files.items.properties.findings.items
  assert.deepEqual(item.required, ['severity', 'lines', 'title', 'risk', 'why', 'check', 'confidence', 'kind'])
  assert.match(RK.SYSTEM_PROMPT, /one per DISTINCT risk/)
  assert.match(RK.SYSTEM_PROMPT, /say exactly what to look up and where/)
  assert.deepEqual(RK.parseClaudeOutput('{"subtype":"success","result":"```json\\n{\\"summary\\":\\"s\\",\\"files\\":[]}\\n```"}').answer, {
    summary: 's',
    files: []
  })
  assert.throws(() => RK.parseClaudeOutput('not json'), /did not print JSON/)
  assert.throws(() => RK.parseClaudeOutput('{"is_error":true,"subtype":"error_max_turns","result":"x"}'), /claude: x/)
  assert.throws(() => RK.parseClaudeOutput('{"subtype":"success","result":"Sorry, no."}'), /not valid JSON/)
})

const run = (runner: RK.ClaudeRunner, m = fakeModel(), signal = new AbortController().signal, over: Partial<RK.RiskSettings> = {}) =>
  RK.analyse({ model: m, mr: { title: 'T', description: 'D' }, settings: settings(over), runner, signal, key: 'k' })

test('analyse: good output, then bad JSON is retried once with the reason, twice bad fails the part', async () => {
  const progress: string[] = []
  const r = await RK.analyse({
    model: fakeModel(),
    mr: { title: 'T', description: '' },
    settings: settings(),
    runner: async (_a, stdin) => good(stdin),
    signal: new AbortController().signal,
    key: 'k',
    onProgress: (p) => progress.push(`${p.done}/${p.total}`)
  })
  assert.equal(r.files.length, 5)
  assert.ok(r.files.every((f) => f.risk === 'high' && f.findings![0].lines!.start === 3))
  assert.equal(r.summary, 'Watch the API.')
  assert.equal(r.costUsd, 0.01)
  assert.deepEqual(
    r.skipped.map((s) => s.path),
    ['pnpm-lock.yaml']
  )
  assert.deepEqual(progress, ['0/1', '1/1'])

  const prompts: string[] = []
  const retried = await run(async (_a, stdin) => {
    prompts.push(stdin)
    return prompts.length === 1 ? '{"subtype":"success","result":"I think it is fine"}' : good(stdin, 'medium')
  })
  assert.equal(prompts.length, 2)
  assert.match(prompts[1], /previous answer was invalid \(the answer was not valid JSON\)/)
  assert.ok(retried.files.every((f) => f.risk === 'medium'))

  let calls = 0
  await assert.rejects(
    run(async () => {
      calls++
      return '{"subtype":"success","structured_output":{"summary":"s","files":[{"path":"src/api/file0.ts","risk":"extreme","findings":[]}]}}'
    }),
    (e: any) => e.code === 'claude_bad_output' && /twice/.test(e.message)
  )
  assert.equal(calls, 2, 'one retry only')

  // with two parts, a failing part is listed and the other still counts
  const half = await run(
    async (_a, stdin) => (asked(stdin).includes('src/api/file0.ts') ? 'garbage' : good(stdin)),
    fakeModel(7),
    undefined,
    { chunkChars: 1500 }
  )
  assert.ok(half.chunks >= 2)
  assert.equal(half.failed.length, 1)
  assert.ok(half.files.length > 0)
})

test('analyse: timeout and cancel', async () => {
  await assert.rejects(
    run(async () => Promise.reject(new ReviewError('timeout', 'claude did not answer within 10 s.'))),
    (e: any) => e.code === 'timeout'
  )
  const ac = new AbortController()
  const p = run(
    (_a, _s, { signal }) =>
      new Promise((_r, rej) => signal.addEventListener('abort', () => rej(new ReviewError('cancelled', 'Cancelled.')))),
    fakeModel(),
    ac.signal
  )
  setTimeout(() => ac.abort(), 20)
  await assert.rejects(p, (e: any) => e.code === 'cancelled')
})

test('real runner: stdin prompt, kills a hanging claude on timeout and on cancel', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-fakeclaude-'))
  try {
    const echo = path.join(dir, 'claude-echo')
    fs.writeFileSync(
      echo,
      `#!/bin/sh\nIN=$(cat)\nprintf '{"subtype":"success","structured_output":{"summary":"%s","files":[]},"cwd":"%s"}' "$(printf %s "$IN" | head -c 20)" "$(pwd)"\n`,
      { mode: 0o755 }
    )
    const out = JSON.parse(
      await RK.makeClaudeRunner(echo)(['-p'], 'hello prompt', { signal: new AbortController().signal, timeoutMs: 10_000 })
    )
    assert.equal(out.structured_output.summary, 'hello prompt')
    assert.ok(!fs.existsSync(out.cwd), 'runs in an empty temp folder, removed after')
    const hang = path.join(dir, 'claude-hang')
    const pidFile = path.join(dir, 'pid')
    fs.writeFileSync(hang, `#!/bin/sh\necho $$ > ${pidFile}\nexec sleep 30\n`, { mode: 0o755 })
    const t0 = Date.now()
    await assert.rejects(
      RK.makeClaudeRunner(hang)([], '', { signal: new AbortController().signal, timeoutMs: 400 }),
      (e: any) => e.code === 'timeout'
    )
    assert.ok(Date.now() - t0 < 3000)
    const alive = (pid: number) => {
      try {
        process.kill(pid, 0)
        return true
      } catch {
        return false
      }
    }
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false, 'the timed-out process is gone')
    const ac = new AbortController()
    const p = RK.makeClaudeRunner(hang)([], '', { signal: ac.signal, timeoutMs: 10_000 })
    setTimeout(() => ac.abort(), 300)
    await assert.rejects(p, (e: any) => e.code === 'cancelled')
    await new Promise((r) => setTimeout(r, 200))
    assert.equal(alive(Number(fs.readFileSync(pidFile, 'utf8'))), false, 'the cancelled process is gone')
    await assert.rejects(
      RK.makeClaudeRunner(path.join(dir, 'missing'))([], '', { signal: new AbortController().signal, timeoutMs: 1000 }),
      (e: any) => e.code === 'claude_failed'
    )
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})

test('worker: mr.risk.run only on request, progress events, result cached per head SHA and model; cancel', async () => {
  const fx = makeFixtureRepo({ typescript: false })
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-riskcache-'))
  const mr = {
    iid: 7,
    title: 'Shop items',
    description: 'The description',
    web_url: 'u',
    source_branch: fx.branch,
    target_branch: 'master',
    state: 'opened',
    project_id: 101,
    sha: fx.head,
    diff_refs: { base_sha: fx.base, head_sha: fx.head, start_sha: fx.base }
  }
  const gl = mockGitlab(makeRun(), mr)
  main.deps.run = (cmd, args, cwd) =>
    cmd === 'glab' && args[args.length - 1].includes('merge_requests?state=opened')
      ? JSON.stringify([{ iid: 7, title: 'Shop items', target_branch: 'master' }])
      : gl.run(cmd, args, cwd)
  main.deps.cacheDir = cacheDir
  main.deps.globalTsRoot = null
  const prompts: string[] = []
  let hang = false
  main.deps.claude = async (_a, stdin, { signal }) => {
    prompts.push(stdin)
    if (hang) return new Promise((_r, rej) => signal.addEventListener('abort', () => rej(new ReviewError('cancelled', 'Cancelled.'))))
    return good(stdin)
  }
  const id = `repo-1::${fx.root}`
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: id, branch: fx.branch, displayName: 'fixture', terminals: [] },
      'workspace.list': {
        workspaces: [{ id, kind: 'worktree', name: 'fixture', path: fx.root, branch: fx.branch, hostId: 'local' }],
        truncated: false
      }
    }
  })
  const worker = await mountWorker(main, { host })
  const settle = async (pred: () => boolean) => {
    for (let i = 0; i < 200 && !pred(); i++) await new Promise((r) => setTimeout(r, 10))
  }
  try {
    const load = (await worker.request('mr.load', {})) as any
    assert.equal(load.ok, true)
    const before = (await worker.request('mr.risk.get', { key: load.key })) as any
    assert.equal(before.ok, true)
    assert.equal(before.result, null)
    assert.equal(before.model, 'claude-sonnet-5-5')
    assert.ok(before.plan.files > 0)
    assert.equal(prompts.length, 0, 'loading never runs the analysis')
    const started = (await worker.request('mr.risk.run', { key: load.key, force: true })) as any
    assert.equal(started.started, true)
    await settle(() => worker.posts.some((p) => p.event === 'mr.risk.progress' && (p.payload as any).state === 'done'))
    const states = worker.posts.filter((p) => p.event === 'mr.risk.progress').map((p) => (p.payload as any).state)
    assert.equal(states[states.length - 1], 'done')
    assert.ok(states.includes('running'))
    assert.match(prompts[0], /## Description\nThe description/, 'the MR description is read from GitLab')
    const after = (await worker.request('mr.risk.get', { key: load.key })) as any
    assert.equal(after.result.model, 'claude-sonnet-5-5')
    assert.equal(after.result.head, fx.head)
    assert.ok(after.result.files.length > 0)
    assert.equal(fs.readdirSync(path.join(cacheDir, 'risk')).length, 1, 'kept on disk')
    // not forced: the cache answers
    const again = (await worker.request('mr.risk.run', { key: load.key })) as any
    assert.equal(again.cached, true)
    assert.equal(prompts.length, 1)
    // cancel a running one
    hang = true
    await worker.request('mr.risk.run', { key: load.key, force: true })
    await settle(() => prompts.length === 2)
    const c = (await worker.request('mr.risk.cancel', { key: load.key })) as any
    assert.equal(c.cancelled, true)
    await settle(() => worker.posts.some((p) => (p.payload as any)?.state === 'cancelled'))
    assert.ok(worker.posts.some((p) => (p.payload as any)?.state === 'cancelled'))
    const kept = (await worker.request('mr.risk.get', { key: load.key })) as any
    assert.ok(kept.result, 'the earlier result stays')
    assert.equal(kept.error.code, 'cancelled')
    assert.ok(gl.writes().length === 0, 'the analysis writes nothing to GitLab')
  } finally {
    await worker.deactivate()
    main.deps.run = null
    main.deps.cacheDir = undefined
    main.deps.globalTsRoot = undefined
    main.deps.claude = null
    fx.dispose()
    fs.rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('older cached results stay readable: mr.risk.get falls back to the previous prompt format for the same head', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-oldrisk-'))
  try {
    const m = fakeModel()
    const s = settings()
    const cache = new RK.RiskCache(dir)
    const old = {
      version: 2,
      key: RK.riskKey('g/p', m, s, 2),
      model: s.model,
      effort: '',
      head: m.refs.head,
      base: m.refs.base,
      ranAt: '',
      ms: 1,
      summary: 'old',
      files: [{ path: 'src/api/file0.ts', risk: 'high' as const, reasons: [{ text: 'Old reason.', lines: [3, 4], side: 'new' as const }] }],
      skipped: [],
      failed: [],
      chunks: 1,
      costUsd: null
    }
    cache.set(old)
    assert.equal(cache.get(RK.riskKey('g/p', m, s)), null, 'the current format is not there')
    assert.equal(cache.get(RK.riskKey('g/p', m, s, 2))?.summary, 'old')
    assert.notEqual(RK.riskKey('g/p', m, s), RK.riskKey('g/p', m, s, 2))
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
