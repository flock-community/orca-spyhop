// Flow (alpha): call resolution on a made-up backend (direct, DI, interface, callback, external),
// the head overlay, the diff overlay and infra rules, the diff chain, the layout and side panel,
// and the worker handlers (worker thread, progress, cache per head SHA and scope, cancel, time limit).
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import { buildFlowGraph, globToRegExp, readAtHead, tsconfigsFor } from '../src/core/flowgraph.mjs'
import {
  DEFAULT_FLOW_RULES,
  finishGraph,
  flowRawKey,
  flowRulesFrom,
  flowScope,
  headOverlay,
  linesIn,
  startFlowJob
} from '../src/core/flow.ts'
import { makeRun } from '../src/core/exec.ts'
import { makeModel, resolveRepo, resolveTarget } from '../src/core/load.ts'
import * as FL from '../src/view/flowlogic.js'
import * as main from '../src/worker.ts'
import { findTypescriptDir } from './fixture.ts'
import { makeFlowRepo } from './flowfixture.ts'

const here = path.dirname(fileURLToPath(import.meta.url))
const root = path.resolve(here, '..')
const tsDir = findTypescriptDir()
const tsMain = tsDir ? path.join(tsDir, 'lib', 'typescript.js') : null
const ts = tsMain && fs.existsSync(tsMain) ? createRequire(tsMain)(tsMain) : null
const skip = () => {
  if (ts?.createProgram) return false
  console.log('SKIP: no TypeScript 5/6 compiler API found; set SPYHOP_TYPESCRIPT')
  return true
}
const API = 'apps/orders-api'
const nameOf = (g: any, i: number) => (g.nodes[i].c ? `${g.nodes[i].c}.` : '') + g.nodes[i].n
const edgeList = (g: any) =>
  g.edges.map((e: number[]) => `${nameOf(g, e[0])} -> ${nameOf(g, e[1])} [${['direct', 'di', 'interface', 'callback', 'external'][e[2]]}]`)
const idOf = (g: any, full: string) => g.nodes.findIndex((_: unknown, i: number) => nameOf(g, i) === full)

function modelOf(fx: ReturnType<typeof makeFlowRepo>) {
  const run = makeRun()
  const repo = resolveRepo(fx.root, run)
  const t = resolveTarget({ mode: 'branch', baseRef: 'master' }, repo, null, run)
  return JSON.parse(JSON.stringify(makeModel(repo.root, t, ts, run, { layout: 'backend' })))
}

test('call resolution: direct, via DI, via interface, callback and external calls', () => {
  if (skip()) return
  const fx = makeFlowRepo()
  try {
    const g = buildFlowGraph(ts, { root: fx.root, projectRoots: [API], tests: true })
    const edges = edgeList(g)
    const has = (e: string) => assert.ok(edges.includes(e), `missing ${e}\n${edges.join('\n')}`)
    // direct: a plain function call, and the handler const's factory
    has('OrderService.find -> withDiscount [direct]')
    has('handler -> createHandler [direct]')
    // via DI: a constructor-injected class, and a class handed to a handler factory
    has('GetOrderHandler.handle -> OrderService.find [di]')
    has('handler -> GetOrderHandler.handle [di]')
    // via interface: an @inject(token) registered with useClass, and an interface parameter's implementer
    has('OrderService.find -> DynamoOrderRepository.byId [interface]')
    has('OrderService.find -> EmailNotifier.send [interface]')
    // callback: a function passed as an argument
    has('OrderService.find -> toDto [callback]')
    // external: a package with types in node_modules, and one that is not installed
    has('OrderService.find -> acme-pricing [external]')
    has('DynamoOrderRepository.byId -> not-installed-db [external]')
    // container setup at module level gets a (module) node
    has('(module) -> container.register [direct]')
    // tests: the spec's it() block calls the service
    has('finds an order -> OrderService.find [direct]')
    const h = g.nodes[idOf(g, 'handler')]
    assert.equal(h.en, 'http', 'the exported handler const is an entry point')
    assert.deepEqual(h.cdk, [`${API}/src/infra/orders.stack.ts`], 'the stack that imports the handler')
    assert.deepEqual(g.meta.tsconfigs, [`${API}/tsconfig.app.json`, `${API}/tsconfig.spec.json`])
    assert.ok(g.meta.counts.edgesPerKind.interface >= 2 && g.meta.counts.edgesPerKind.external >= 2)
    // without tests: the spec is not in the graph
    const noTests = buildFlowGraph(ts, { root: fx.root, projectRoots: [API], tests: false })
    assert.equal(idOf(noTests, 'finds an order'), -1)
  } finally {
    fx.dispose()
  }
})

test('the head, not the checkout: files that differ from the head SHA come from Git', () => {
  if (skip()) return
  const fx = makeFlowRepo()
  try {
    fx.git('checkout', '-q', 'master') // the checkout is at the base: no withDiscount on disk
    const run = makeRun()
    const overlay = headOverlay(run, fx.root, fx.head)
    assert.deepEqual(overlay.changed, [`${API}/src/services/order.service.ts`])
    const git = path.join(path.dirname(run('git', ['--exec-path'], fx.root).trim()), 'git')
    const gitBin = fs.existsSync(git) ? git : 'git'
    const files = readAtHead(gitBin, fx.root, fx.head, [`${API}/src/services/order.service.ts`, 'no/such/file.ts'])
    assert.match(files.get(`${API}/src/services/order.service.ts`) ?? '', /withDiscount/)
    assert.equal(files.has('no/such/file.ts'), false)
    const g = buildFlowGraph(ts, {
      root: fx.root,
      projectRoots: [API],
      tests: false,
      overlay,
      readHead: (p: string[]) => readAtHead(gitBin, fx.root, fx.head, p)
    })
    assert.ok(idOf(g, 'withDiscount') >= 0, 'the head version is analysed')
    assert.equal(idOf(g, 'oldHelper'), -1)
    assert.equal(g.meta.headFromGit, 1)
    const atBase = buildFlowGraph(ts, { root: fx.root, projectRoots: [API], tests: false })
    assert.ok(idOf(atBase, 'oldHelper') >= 0 && idOf(atBase, 'withDiscount') === -1, 'without the overlay: the checkout')
  } finally {
    fx.dispose()
  }
})

test('scope, tsconfig discovery, globs and limits', () => {
  const ex = (set: string[]) => (abs: string) => set.some((s) => abs.endsWith(s))
  assert.deepEqual(tsconfigsFor('/r', 'apps/a', ex(['apps/a/tsconfig.app.json', 'apps/a/tsconfig.spec.json']), true), [
    'apps/a/tsconfig.app.json',
    'apps/a/tsconfig.spec.json'
  ])
  assert.deepEqual(tsconfigsFor('/r', 'apps/a/src', ex(['/r/tsconfig.json']), false), ['tsconfig.json'], 'the nearest one up the tree')
  assert.ok(globToRegExp('apps/api').test('apps/api/src/x.ts') && !globToRegExp('apps/api').test('apps/apix/y.ts'))
  assert.ok(globToRegExp('libs/**/src/*.ts').test('libs/a/b/src/x.ts') && !globToRegExp('libs/**/src/*.ts').test('libs/a/src/d/x.ts'))
  const model = {
    files: [
      { path: 'apps/api/src/h.ts', status: 'changed' },
      { path: 'libs/core/src/x.ts', status: 'added' },
      { path: 'README.md', status: 'changed' }
    ]
  } as any
  const exists = (abs: string) => /\/(apps\/api|libs\/core)\/project\.json$/.test(abs)
  const s = flowScope('/r', model, '', exists)
  assert.deepEqual(s.projectRoots, ['apps/api', 'libs/core'])
  assert.match(s.why, /projects the changes touch/)
  const set = flowScope('/r', model, 'apps/api/**\n!**/generated/**\n# a comment', exists)
  assert.deepEqual(set.projectRoots, ['apps/api'])
  assert.deepEqual(set.include, ['apps/api/**'])
  assert.deepEqual(set.exclude, ['**/generated/**'])
  // the raw cache key changes with the head and the scope, not with anything else
  const k = flowRawKey('h/p', 'abc', '5.9.3', s)
  assert.equal(k, flowRawKey('h/p', 'abc', '5.9.3', flowScope('/r', model, '', exists)))
  assert.notEqual(k, flowRawKey('h/p', 'abd', '5.9.3', s))
  assert.notEqual(k, flowRawKey('h/p', 'abc', '5.9.3', set))
})

test('a build stops at its time limit and at the size limit', () => {
  if (skip()) return
  const fx = makeFlowRepo()
  try {
    assert.throws(
      () => buildFlowGraph(ts, { root: fx.root, projectRoots: [API], tests: true, deadline: Date.now() - 1 }),
      (e: any) => e.code === 'timeout'
    )
    assert.throws(
      () => buildFlowGraph(ts, { root: fx.root, projectRoots: [API], tests: true, maxFiles: 3 }),
      (e: any) => e.code === 'too_big' && /limit 3/.test(e.message)
    )
    assert.throws(
      () => buildFlowGraph(ts, { root: fx.root, projectRoots: ['nowhere'], tests: true }),
      (e: any) => e.code === 'no_tsconfig' || e.code === 'empty_scope'
    )
  } finally {
    fx.dispose()
  }
})

test('worker thread: builds off the main thread, reports progress, can be cancelled', async () => {
  if (skip()) return
  const fx = makeFlowRepo()
  try {
    const params = {
      tsPath: tsMain!,
      root: fx.root,
      head: fx.head,
      git: null,
      projectRoots: [API],
      include: [],
      exclude: [],
      tests: true,
      overlay: { changed: [], added: [], gone: [] },
      deadline: Date.now() + 60000,
      maxFiles: 5000
    }
    const stages: string[] = []
    const r = await startFlowJob(params, (s) => stages.push(s)).promise
    assert.equal(r.ranIn, 'thread')
    assert.ok(r.graph.nodes.length > 10)
    assert.ok(stages.includes('Building the TypeScript program') && stages.includes('Resolving calls'), stages.join(', '))
    const job = startFlowJob(params, () => {})
    job.cancel()
    await assert.rejects(job.promise, (e: any) => e.code === 'cancelled')
    const inline = await startFlowJob(params, () => {}, { threads: false, ts }).promise
    assert.equal(inline.ranIn, 'inline')
    assert.equal(inline.graph.edges.length, r.graph.edges.length, 'the same graph in or out of the thread')
  } finally {
    fx.dispose()
  }
})

test('flow rules: infra transparent by default, overridable in layoutRules', () => {
  const d = flowRulesFrom('')
  assert.deepEqual(
    d.transparent.map((r) => r.id),
    DEFAULT_FLOW_RULES.map((r) => r.id)
  )
  const t = (rules: ReturnType<typeof flowRulesFrom>, what: { path?: string; fn?: string; pkg?: string }) =>
    rules.transparent.find(
      (r) => (what.path && r.re.path?.test(what.path)) || (what.fn && r.re.fn?.test(what.fn)) || (what.pkg && r.re.pkg?.test(what.pkg))
    )?.id
  assert.equal(t(d, { path: 'libs/shared/src/logger.ts' }), 'logging')
  assert.equal(t(d, { path: 'apps/api/src/shared/LoggerService.ts' }), 'logging')
  assert.equal(t(d, { pkg: '@aws-lambda-powertools/logger' }), 'logging')
  assert.equal(t(d, { path: 'apps/api/src/middleware/auth.ts' }), 'middleware')
  assert.equal(t(d, { pkg: '@middy/core' }), 'middleware')
  assert.equal(t(d, { pkg: '@opentelemetry/api' }), 'metrics')
  assert.equal(t(d, { path: 'apps/api/src/di/container.ts' }), 'di')
  assert.equal(t(d, { pkg: 'tsyringe' }), 'di')
  assert.equal(t(d, { path: 'apps/api/infra/api.stack.ts' }), 'infra')
  assert.equal(t(d, { pkg: 'aws-cdk-lib' }), 'infra')
  assert.equal(t(d, { path: 'apps/api/src/services/order.service.ts' }), undefined)
  const custom = flowRulesFrom(
    JSON.stringify([
      { id: 'backend', prependRules: [] },
      {
        flow: {
          transparent: [{ id: 'mappers', path: '/mappers/', why: 'mapping code' }],
          disable: ['di'],
          layers: [{ column: 'repository', path: '/gateways/', why: 'gateways call other systems' }]
        }
      }
    ])
  )
  assert.equal(t(custom, { path: 'apps/api/src/mappers/x.ts' }), 'mappers')
  assert.equal(t(custom, { pkg: 'tsyringe' }), undefined, 'a disabled rule')
  assert.equal(custom.layers.length, 1)
  assert.match(flowRulesFrom('{ "flow": { "transparent": [{ "path": "(" }] } }').warnings.join(' '), /bad regex/)
  assert.match(flowRulesFrom('{ nope').warnings.join(' '), /not JSON/)
})

test('finished graph: changed, added and deleted functions with their diff, tags, layers, infra, comment range', () => {
  if (skip()) return
  const fx = makeFlowRepo()
  try {
    const model = modelOf(fx)
    const raw = buildFlowGraph(ts, { root: fx.root, projectRoots: [API], tests: true })
    const run = makeRun()
    const scope = flowScope(fx.root, model, '')
    assert.deepEqual(scope.projectRoots, [API])
    const g = finishGraph(raw as any, { root: fx.root, model, ts, git: (a) => run('git', a, fx.root), scope })
    const n = (full: string) => g.nodes[idOf(g, full)]
    assert.equal(n('OrderService.find').d, 'changed')
    assert.ok(n('OrderService.find').tg.includes('logic'), JSON.stringify(n('OrderService.find').tg))
    assert.match(g.diffs[idOf(g, 'OrderService.find')], /^\+ +order\.total = withDiscount/m)
    assert.equal(n('withDiscount').d, 'added')
    assert.equal(n('toDto').d, undefined, 'unchanged')
    const del = g.nodes.find((x: any) => x.k === 'deleted')
    assert.equal(del?.n, 'oldHelper')
    assert.match(g.diffs[g.nodes.indexOf(del)], /^-export function oldHelper/m)
    // the comment range: hunk and line indices into the model file's hunks, on changed lines
    const mf = model.files.find((f: any) => f.path.endsWith('order.service.ts'))
    const cm = n('OrderService.find').cm
    assert.ok(['+', '-'].includes(mf.hunks[cm.h].lines[cm.a][0]) && ['+', '-'].includes(mf.hunks[cm.h].lines[cm.b][0]))
    // layers from the layout rules
    const layer = (p: string) => (g.files as any[]).find((f) => f.p.endsWith(p))?.layer
    assert.equal(layer('get-order.handler.ts'), 'api')
    assert.equal(layer('order.service.ts'), 'services')
    assert.equal(layer('dynamo-order.repository.ts'), 'repository')
    assert.equal(layer('order.service.spec.ts'), 'tests')
    assert.equal((g.files as any[]).find((f) => f.p.endsWith('order.service.ts')).proj, 'orders-api')
    // infrastructure, transparent by default
    assert.equal(n('log').t, 'logging')
    assert.equal(n('container.register').t, 'di')
    assert.equal(n('ordersStack').t, 'infra')
    assert.equal(n('OrderService.find').t, undefined)
    assert.ok(g.rules.some((r) => r.id === 'logging' && r.n >= 1))
    // linesIn: a deletion between new lines sits inside the function
    const del2 = linesIn(
      {
        hunks: [
          {
            header: '',
            lines: [
              [' ', 1, 1, 'a'],
              ['-', 2, null, 'b'],
              [' ', 3, 2, 'c']
            ]
          }
        ]
      } as any,
      1,
      2
    )
    assert.equal(del2.length, 3)
  } finally {
    fx.dispose()
  }
})

test('diff chain: entry point -> changed -> externals; stops at infrastructure; depth, tests, hidden, fade', () => {
  if (skip()) return
  const fx = makeFlowRepo()
  try {
    const model = modelOf(fx)
    const run = makeRun()
    const g = finishGraph(buildFlowGraph(ts, { root: fx.root, projectRoots: [API], tests: true }) as any, {
      root: fx.root,
      model,
      ts,
      git: (a) => run('git', a, fx.root),
      scope: flowScope(fx.root, model, '')
    })
    const M = FL.prepareFlow(JSON.parse(JSON.stringify(g)))
    const st = FL.defaultFlowState()
    const names = (set: Set<number>) => [...set].map((i) => FL.fullName(M, i)).sort()
    const chain = FL.diffChain(M, st)
    for (const want of [
      'handler',
      'GetOrderHandler.handle',
      'OrderService.find',
      'withDiscount',
      'DynamoOrderRepository.byId',
      'not-installed-db',
      'acme-pricing',
      'toDto',
      'EmailNotifier.send',
      'log'
    ])
      assert.ok(names(chain).includes(want), `${want} in ${names(chain).join(', ')}`)
    assert.ok(!names(chain).includes('listOrders'), 'another caller of the logger is not on the chain: it stops at infrastructure')
    assert.ok(!names(chain).includes('finds an order'), 'tests are off by default')
    assert.ok(!names(chain).includes('oldHelper') || M.nodes[M.changed.find((i) => M.nodes[i].n === 'oldHelper')!].d === 'deleted')
    st.depth = 1
    const near = names(FL.diffChain(M, st))
    assert.ok(near.includes('GetOrderHandler.handle') && !near.includes('handler'), 'depth 1: direct callers only')
    st.depth = Infinity
    st.tests = true
    assert.ok(names(FL.diffChain(M, st)).includes('finds an order'))
    st.tests = false
    st.hidden.add(`n:${M.nodes.findIndex((_, i) => FL.fullName(M, i) === 'GetOrderHandler.handle')}`)
    assert.ok(!names(FL.diffChain(M, st)).includes('handler'), 'a hidden function cuts the chain')
    st.hidden.clear()
    // hide (default) draws only the chain; fade draws all and flags the chain
    const hide = FL.buildScene(M, st)
    assert.ok(![...hide.vis].some((i) => FL.fullName(M, i) === 'listOrders'))
    st.fade = true
    const fade = FL.buildScene(M, st)
    assert.ok([...fade.vis].some((i) => FL.fullName(M, i) === 'listOrders'))
    assert.ok(fade.edges.some((e) => e.chain) && fade.edges.some((e) => !e.chain))
    // whole app
    st.fade = false
    st.view = 'all'
    assert.ok(FL.buildScene(M, st).vis.size > hide.vis.size)
    // isolate: one function's neighbourhood
    const hnd = M.nodes.findIndex((_, i) => FL.fullName(M, i) === 'GetOrderHandler.handle')
    assert.deepEqual(names(FL.neighbourhood(M, [hnd], 1, st)), [
      'EmailNotifier.constructor',
      'GetOrderHandler.handle',
      'OrderService.find',
      'handler'
    ])
  } finally {
    fx.dispose()
  }
})

test('layout and panel: layer columns, file cards, class headers, edges, collapse, side panel', () => {
  if (skip()) return
  const fx = makeFlowRepo()
  try {
    const model = modelOf(fx)
    const run = makeRun()
    const g = finishGraph(buildFlowGraph(ts, { root: fx.root, projectRoots: [API], tests: true }) as any, {
      root: fx.root,
      model,
      ts,
      git: (a) => run('git', a, fx.root),
      scope: flowScope(fx.root, model, '')
    })
    const M = FL.prepareFlow(JSON.parse(JSON.stringify(g)))
    const st = FL.defaultFlowState()
    st.view = 'all'
    const L = FL.layoutScene(M, st, FL.buildScene(M, st))
    const col = (id: string) => L.boxes.find((b: any) => b.id === id) as any
    assert.ok(
      col('L:api').x < col('L:services').x && col('L:services').x < col('L:repository').x && col('L:repository').x < col('L:external').x,
      'API -> Services -> Repository -> External'
    )
    assert.ok(col('L:other'), 'models, DI and infra in Other')
    // a file card holds its functions; methods sit under their class header
    const fileOf = (p: string) => `F:${M.files.findIndex((f) => f.p.endsWith(p))}`
    const svc = L.boxes.find((b: any) => b.id === fileOf('order.service.ts'))
    const cls = L.boxes.find((b: any) => b.kind === 'class' && b.label === 'OrderService')
    const find = L.rows.find((r: any) => r.id === `n:${M.nodes.findIndex((_, i) => FL.fullName(M, i) === 'OrderService.find')}`)
    assert.ok(cls && svc && find)
    const inside = (a: any, b: any) => a.x >= b.x && a.y >= b.y && a.x + a.w <= b.x + b.w + 0.01 && a.y + a.h <= b.y + b.h + 0.01
    assert.ok(inside(cls, svc) && inside(find, cls), 'row in class in file card')
    assert.ok(L.edges.length > 5 && L.edges.every((e: any) => /^M[\d.-]+,[\d.-]+ C/.test(e.d)))
    // no two rows overlap
    for (let i = 0; i < L.rows.length; i++)
      for (let j = i + 1; j < L.rows.length; j++) {
        const a = L.rows[i]
        const b = L.rows[j]
        assert.ok(a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y, `${a.label} overlaps ${b.label}`)
      }
    // collapsing a file: one row stands for its functions, edges reach it
    st.collapsed.add(fileOf('order.service.ts'))
    const sc = FL.buildScene(M, st)
    assert.ok(sc.leafFns.has(fileOf('order.service.ts')))
    assert.ok(sc.edges.some((e) => e.b === fileOf('order.service.ts')))
    // level of detail: above the threshold every file starts collapsed
    assert.equal(FL.initialCollapse(M, st, 3), true)
    assert.ok(st.collapsed.size > 3)
    assert.equal(FL.initialCollapse(M, st, 10000), false)
    assert.equal(st.collapsed.size, 0)
    // selection: callers and callees along drawn edges
    const sel = FL.selectionSets(L.edges, find.id, 1)
    assert.ok(sel.rowsLit.size >= 4 && sel.edgesLit.size >= 3)
    // side panel
    st.sel = find.id
    const html = FL.sideHtml(M, st, { canComment: true })
    assert.match(html, /<h2>OrderService\.find<\/h2>/)
    assert.match(html, /Open in editor · L19/)
    assert.match(html, /Make comment/)
    assert.match(html, /Callers \(2\)/)
    assert.match(html, /via interface/)
    assert.match(html, /<pre class="fl-diff">/)
    assert.ok(!/Make comment/.test(FL.sideHtml(M, st, { canComment: false })), 'no comments in a branch comparison')
    st.sel = null
    const over = FL.sideHtml(M, st, { canComment: true })
    assert.match(over, /ALPHA/)
    assert.match(over, /Changed \(3\)/)
    assert.match(over, /logging \(\d+\)/, 'the restore list names the infra rules')
    // escaping
    const evil = FL.prepareFlow({
      files: [{ p: 'a/<b>.ts', test: 0, proj: 'p', layer: 'api' }],
      nodes: [{ n: '<img src=x>', c: '', k: 'function', f: 0, l: 1, e: 2, x: 1, sig: '<script>', d: 'added' }],
      edges: [],
      diffs: { 0: '+<b>' }
    })
    const es = FL.defaultFlowState()
    es.sel = 'n:0'
    const eh = FL.sideHtml(evil, es, { canComment: true })
    assert.ok(!/<img|<script|<b>/.test(eh), eh)
    assert.deepEqual(
      FL.searchFlow(M, 'discount').map((i) => FL.fullName(M, i)),
      ['withDiscount']
    )
  } finally {
    fx.dispose()
  }
})

test('worker: flow.get / flow.build / flow.chunk, progress, cached per head SHA, setting off, reload', async () => {
  if (skip()) return
  const fx = makeFlowRepo()
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-flowcache-'))
  const id = `repo-1::${fx.root}`
  const mk = (settings: Record<string, unknown> = {}) =>
    mockHost({
      settings: settings as never,
      results: {
        'workspace.readContext': { workspaceId: id, branch: fx.branch, displayName: 'orders', terminals: [] },
        'workspace.list': {
          workspaces: [{ id, kind: 'worktree', name: 'orders', path: fx.root, branch: fx.branch, hostId: 'local' }],
          truncated: false
        }
      }
    })
  main.deps.run = makeRun()
  main.deps.cacheDir = cacheDir
  main.deps.fetch = false
  main.deps.flowThreads = true
  const worker = await mountWorker(main, { host: mk() })
  try {
    const load = (await worker.request('mr.load', { mode: 'branch', baseRef: 'master' })) as any
    assert.equal(load.ok, true, JSON.stringify(load.error))
    const key = load.key
    const g0 = (await worker.request('flow.get' as never, { key } as never)) as any
    assert.equal(g0.ok, true, JSON.stringify(g0))
    assert.equal(g0.state, 'none')
    const b = (await worker.request('flow.build' as never, { key } as never)) as any
    assert.equal(b.started, true)
    const again = (await worker.request('flow.build' as never, { key } as never)) as any
    assert.equal(again.running, true, 'one job per head and scope')
    for (let i = 0; i < 400 && !worker.posts.some((p) => p.event === 'flow.progress' && (p.payload as any).state !== 'running'); i++)
      await new Promise((r) => setTimeout(r, 25))
    const ends = worker.posts.filter((p) => p.event === 'flow.progress').map((p) => p.payload as any)
    assert.ok(
      ends.some((p) => p.state === 'running' && p.key === key),
      'progress posts'
    )
    assert.equal(ends[ends.length - 1].state, 'done', JSON.stringify(ends[ends.length - 1]))
    const g1 = (await worker.request('flow.get' as never, { key } as never)) as any
    assert.equal(g1.state, 'done')
    let text = ''
    for (let i = 0; i < g1.chunks; i++)
      text += ((await worker.request('flow.chunk' as never, { fkey: g1.fkey, index: i } as never)) as any).data
    const graph = JSON.parse(text)
    assert.ok(graph.nodes.some((n: any) => n.n === 'withDiscount' && n.d === 'added'))
    assert.equal(graph.meta.built.ranIn, 'thread')
    assert.equal(graph.meta.collapseAbove, 250)
    assert.ok(worker.logs.some((l) => /^flow .* built in \d+ ms \(thread/.test(l)))
    // cached: on disk per head SHA and scope; a rebuild is only on request
    assert.equal(((await worker.request('flow.build' as never, { key } as never)) as any).cached, true)
    assert.ok(fs.readdirSync(path.join(cacheDir, 'flow')).length >= 1)
    const bad = (await worker.request('flow.chunk' as never, { fkey: 'nope', index: 0 } as never)) as any
    assert.equal(bad.error.code, 'expired')
    // an unknown model key (worker restarted): asks to refresh
    const unknown = (await worker.request('flow.get' as never, { key: 'other|key' } as never)) as any
    assert.equal(unknown.ok, false)
    assert.equal(unknown.error.code, 'reload')
    // surfaces tell the panel whether Flow is on
    assert.equal(((await worker.request('mr.surfaces', null as never)) as any).flow, true)
  } finally {
    await worker.deactivate()
  }
  // a fresh worker finds the raw graph on disk; the setting turns Flow off
  const w2 = await mountWorker(main, { host: mk() })
  try {
    const load = (await w2.request('mr.load', { mode: 'branch', baseRef: 'master' })) as any
    const g = (await w2.request('flow.get' as never, { key: load.key } as never)) as any
    assert.equal(g.state, 'done')
    assert.equal(g.cached, true)
  } finally {
    await w2.deactivate()
  }
  const w3 = await mountWorker(main, { host: mk({ flowEnabled: false }) })
  try {
    const load = (await w3.request('mr.load', { mode: 'branch', baseRef: 'master' })) as any
    assert.equal(((await w3.request('flow.get' as never, { key: load.key } as never)) as any).state, 'off')
    assert.equal(((await w3.request('mr.surfaces', null as never)) as any).flow, false)
  } finally {
    await w3.deactivate()
    main.deps.run = null
    main.deps.cacheDir = undefined
    main.deps.fetch = undefined
    main.deps.flowThreads = undefined
    fx.dispose()
    fs.rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('panel page: Flow tab with the ALPHA badge and notice, in the panel and the editor tab; sandbox rules', () => {
  for (const f of ['src/panel.html', 'src/tab.html']) {
    const html = fs.readFileSync(path.join(root, f), 'utf8')
    assert.match(html, /<button id="vFlow"[^>]*>Flow <span class="badge fl-alpha">ALPHA<\/span><\/button>/, f)
    assert.match(html, /Flow is in alpha: call resolution is incomplete and the layout can be slow on large apps\. Feedback welcome\./, f)
    assert.match(html, /id="flDocs"/)
  }
  for (const f of ['src/view/flow.js', 'src/view/flowlogic.js']) {
    const src = fs.readFileSync(path.join(root, f), 'utf8')
    assert.ok(!/\blocalStorage\b|\bsessionStorage\b|indexedDB|document\.cookie/.test(src), `${f}: sandboxed frames block browser storage`)
    assert.ok(
      !/\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|https?:\/\/(?!www\.w3\.org)|<script|import\(/.test(src),
      `${f}: no network, no CDN`
    )
  }
  // colours come from the theme variables (light and dark), not fixed in the view code
  assert.ok(!/#[0-9a-f]{6}\b/i.test(fs.readFileSync(path.join(root, 'src/view/flow.js'), 'utf8')))
  const css = fs.readFileSync(path.join(root, 'src/view/panel.css'), 'utf8')
  assert.match(css, /:root\[data-mode='dark'\] \{ --fl-di:/)
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'orca-plugin.json'), 'utf8'))
  const setting = manifest.contributes.settings.find((s: any) => s.key === 'flowEnabled')
  assert.equal(setting.title, 'Enable Flow (alpha)')
  assert.equal(setting.default, true)
  for (const f of ['src/core/flow.ts', 'src/core/flowgraph.mjs', 'src/core/flow-thread.mjs', 'src/flowhandlers.ts'])
    assert.ok(!/from 'node:(https?|net|tls|dgram)'|\bfetch\(/.test(fs.readFileSync(path.join(root, f), 'utf8')), `${f}: no network`)
})
