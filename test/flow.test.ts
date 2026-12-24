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
import * as flowLogic from '../src/view/flowlogic.js'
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
const nameOf = (graph: any, i: number) => (graph.nodes[i].c ? `${graph.nodes[i].c}.` : '') + graph.nodes[i].n
const edgeList = (graph: any) =>
  graph.edges.map(
    (edge: number[]) =>
      `${nameOf(graph, edge[0])} -> ${nameOf(graph, edge[1])} [${['direct', 'di', 'interface', 'callback', 'external'][edge[2]]}]`
  )
const idOf = (graph: any, full: string) => graph.nodes.findIndex((_: unknown, i: number) => nameOf(graph, i) === full)

function modelOf(flowRepo: ReturnType<typeof makeFlowRepo>) {
  const run = makeRun()
  const repo = resolveRepo(flowRepo.root, run)
  const target = resolveTarget({ mode: 'branch', baseRef: 'master' }, repo, null, run)
  return JSON.parse(JSON.stringify(makeModel(repo.root, target, ts, run, { layout: 'backend' })))
}

test('call resolution: direct, via DI, via interface, callback and external calls', () => {
  if (skip()) return
  const flowRepo = makeFlowRepo()
  try {
    const flowGraph = buildFlowGraph(ts, { root: flowRepo.root, projectRoots: [API], tests: true })
    const edges = edgeList(flowGraph)
    const has = (expected: string) => assert.ok(edges.includes(expected), `missing ${expected}\n${edges.join('\n')}`)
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
    const handlerNode = flowGraph.nodes[idOf(flowGraph, 'handler')]
    assert.equal(handlerNode.en, 'http', 'the exported handler const is an entry point')
    assert.deepEqual(handlerNode.cdk, [`${API}/src/infra/orders.stack.ts`], 'the stack that imports the handler')
    assert.deepEqual(flowGraph.meta.tsconfigs, [`${API}/tsconfig.app.json`, `${API}/tsconfig.spec.json`])
    assert.ok(flowGraph.meta.counts.edgesPerKind.interface >= 2 && flowGraph.meta.counts.edgesPerKind.external >= 2)
    // without tests: the spec is not in the graph
    const noTests = buildFlowGraph(ts, { root: flowRepo.root, projectRoots: [API], tests: false })
    assert.equal(idOf(noTests, 'finds an order'), -1)
  } finally {
    flowRepo.dispose()
  }
})

test('the head, not the checkout: files that differ from the head SHA come from Git', () => {
  if (skip()) return
  const flowRepo = makeFlowRepo()
  try {
    flowRepo.git('checkout', '-q', 'master') // the checkout is at the base: no withDiscount on disk
    const run = makeRun()
    const overlay = headOverlay(run, flowRepo.root, flowRepo.head)
    assert.deepEqual(overlay.changed, [`${API}/src/services/order.service.ts`])
    const git = path.join(path.dirname(run('git', ['--exec-path'], flowRepo.root).trim()), 'git')
    const gitBin = fs.existsSync(git) ? git : 'git'
    const files = readAtHead(gitBin, flowRepo.root, flowRepo.head, [`${API}/src/services/order.service.ts`, 'no/such/file.ts'])
    assert.match(files.get(`${API}/src/services/order.service.ts`) ?? '', /withDiscount/)
    assert.equal(files.has('no/such/file.ts'), false)
    const flowGraph = buildFlowGraph(ts, {
      root: flowRepo.root,
      projectRoots: [API],
      tests: false,
      overlay,
      readHead: (paths: string[]) => readAtHead(gitBin, flowRepo.root, flowRepo.head, paths)
    })
    assert.ok(idOf(flowGraph, 'withDiscount') >= 0, 'the head version is analysed')
    assert.equal(idOf(flowGraph, 'oldHelper'), -1)
    assert.equal(flowGraph.meta.headFromGit, 1)
    const atBase = buildFlowGraph(ts, { root: flowRepo.root, projectRoots: [API], tests: false })
    assert.ok(idOf(atBase, 'oldHelper') >= 0 && idOf(atBase, 'withDiscount') === -1, 'without the overlay: the checkout')
  } finally {
    flowRepo.dispose()
  }
})

test('scope, tsconfig discovery, globs and limits', () => {
  const existsAmong = (set: string[]) => (abs: string) => set.some((suffix) => abs.endsWith(suffix))
  assert.deepEqual(tsconfigsFor('/r', 'apps/a', existsAmong(['apps/a/tsconfig.app.json', 'apps/a/tsconfig.spec.json']), true), [
    'apps/a/tsconfig.app.json',
    'apps/a/tsconfig.spec.json'
  ])
  assert.deepEqual(
    tsconfigsFor('/r', 'apps/a/src', existsAmong(['/r/tsconfig.json']), false),
    ['tsconfig.json'],
    'the nearest one up the tree'
  )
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
  const scope = flowScope('/r', model, '', exists)
  assert.deepEqual(scope.projectRoots, ['apps/api', 'libs/core'])
  assert.match(scope.why, /projects the changes touch/)
  const set = flowScope('/r', model, 'apps/api/**\n!**/generated/**\n# a comment', exists)
  assert.deepEqual(set.projectRoots, ['apps/api'])
  assert.deepEqual(set.include, ['apps/api/**'])
  assert.deepEqual(set.exclude, ['**/generated/**'])
  // the raw cache key changes with the head and the scope, not with anything else
  const rawKey = flowRawKey('h/p', 'abc', '5.9.3', scope)
  assert.equal(rawKey, flowRawKey('h/p', 'abc', '5.9.3', flowScope('/r', model, '', exists)))
  assert.notEqual(rawKey, flowRawKey('h/p', 'abd', '5.9.3', scope))
  assert.notEqual(rawKey, flowRawKey('h/p', 'abc', '5.9.3', set))
})

test('a build stops at its time limit and at the size limit', () => {
  if (skip()) return
  const flowRepo = makeFlowRepo()
  try {
    assert.throws(
      () => buildFlowGraph(ts, { root: flowRepo.root, projectRoots: [API], tests: true, deadline: Date.now() - 1 }),
      (error: any) => error.code === 'timeout'
    )
    assert.throws(
      () => buildFlowGraph(ts, { root: flowRepo.root, projectRoots: [API], tests: true, maxFiles: 3 }),
      (error: any) => error.code === 'too_big' && /limit 3/.test(error.message)
    )
    assert.throws(
      () => buildFlowGraph(ts, { root: flowRepo.root, projectRoots: ['nowhere'], tests: true }),
      (error: any) => error.code === 'no_tsconfig' || error.code === 'empty_scope'
    )
  } finally {
    flowRepo.dispose()
  }
})

test('worker thread: builds off the main thread, reports progress, can be cancelled', async () => {
  if (skip()) return
  const flowRepo = makeFlowRepo()
  try {
    const params = {
      tsPath: tsMain!,
      root: flowRepo.root,
      head: flowRepo.head,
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
    const result = await startFlowJob(params, (stage) => stages.push(stage)).promise
    assert.equal(result.ranIn, 'thread')
    assert.ok(result.graph.nodes.length > 10)
    assert.ok(stages.includes('Building the TypeScript program') && stages.includes('Resolving calls'), stages.join(', '))
    const job = startFlowJob(params, () => {})
    job.cancel()
    await assert.rejects(job.promise, (error: any) => error.code === 'cancelled')
    const inline = await startFlowJob(params, () => {}, { threads: false, ts }).promise
    assert.equal(inline.ranIn, 'inline')
    assert.equal(inline.graph.edges.length, result.graph.edges.length, 'the same graph in or out of the thread')
  } finally {
    flowRepo.dispose()
  }
})

test('flow rules: infra transparent by default, overridable in layoutRules', () => {
  const defaults = flowRulesFrom('')
  assert.deepEqual(
    defaults.transparent.map((rule) => rule.id),
    DEFAULT_FLOW_RULES.map((rule) => rule.id)
  )
  const transparentFor = (rules: ReturnType<typeof flowRulesFrom>, what: { path?: string; fn?: string; pkg?: string }) =>
    rules.transparent.find(
      (rule) =>
        (what.path && rule.re.path?.test(what.path)) || (what.fn && rule.re.fn?.test(what.fn)) || (what.pkg && rule.re.pkg?.test(what.pkg))
    )?.id
  assert.equal(transparentFor(defaults, { path: 'libs/shared/src/logger.ts' }), 'logging')
  assert.equal(transparentFor(defaults, { path: 'apps/api/src/shared/LoggerService.ts' }), 'logging')
  assert.equal(transparentFor(defaults, { pkg: '@aws-lambda-powertools/logger' }), 'logging')
  assert.equal(transparentFor(defaults, { path: 'apps/api/src/middleware/auth.ts' }), 'middleware')
  assert.equal(transparentFor(defaults, { pkg: '@middy/core' }), 'middleware')
  assert.equal(transparentFor(defaults, { pkg: '@opentelemetry/api' }), 'metrics')
  assert.equal(transparentFor(defaults, { path: 'apps/api/src/di/container.ts' }), 'di')
  assert.equal(transparentFor(defaults, { pkg: 'tsyringe' }), 'di')
  assert.equal(transparentFor(defaults, { path: 'apps/api/infra/api.stack.ts' }), 'infra')
  assert.equal(transparentFor(defaults, { pkg: 'aws-cdk-lib' }), 'infra')
  assert.equal(transparentFor(defaults, { path: 'apps/api/src/services/order.service.ts' }), undefined)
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
  assert.equal(transparentFor(custom, { path: 'apps/api/src/mappers/x.ts' }), 'mappers')
  assert.equal(transparentFor(custom, { pkg: 'tsyringe' }), undefined, 'a disabled rule')
  assert.equal(custom.layers.length, 1)
  assert.match(flowRulesFrom('{ "flow": { "transparent": [{ "path": "(" }] } }').warnings.join(' '), /bad regex/)
  assert.match(flowRulesFrom('{ nope').warnings.join(' '), /not JSON/)
})

test('finished graph: changed, added and deleted functions with their diff, tags, layers, infra, comment range', () => {
  if (skip()) return
  const flowRepo = makeFlowRepo()
  try {
    const model = modelOf(flowRepo)
    const raw = buildFlowGraph(ts, { root: flowRepo.root, projectRoots: [API], tests: true })
    const run = makeRun()
    const scope = flowScope(flowRepo.root, model, '')
    assert.deepEqual(scope.projectRoots, [API])
    const graph = finishGraph(raw as any, { root: flowRepo.root, model, ts, git: (args) => run('git', args, flowRepo.root), scope })
    const nodeNamed = (full: string) => graph.nodes[idOf(graph, full)]
    assert.equal(nodeNamed('OrderService.find').d, 'changed')
    assert.ok(nodeNamed('OrderService.find').tg.includes('logic'), JSON.stringify(nodeNamed('OrderService.find').tg))
    assert.match(graph.diffs[idOf(graph, 'OrderService.find')], /^\+ +order\.total = withDiscount/m)
    assert.equal(nodeNamed('withDiscount').d, 'added')
    assert.equal(nodeNamed('toDto').d, undefined, 'unchanged')
    const del = graph.nodes.find((node: any) => node.k === 'deleted')
    assert.equal(del?.n, 'oldHelper')
    assert.match(graph.diffs[graph.nodes.indexOf(del)], /^-export function oldHelper/m)
    // the comment range: hunk and line indices into the model file's hunks, on changed lines
    const modelFile = model.files.find((file: any) => file.path.endsWith('order.service.ts'))
    const commentAt = nodeNamed('OrderService.find').cm
    assert.ok(
      ['+', '-'].includes(modelFile.hunks[commentAt.h].lines[commentAt.a][0]) &&
        ['+', '-'].includes(modelFile.hunks[commentAt.h].lines[commentAt.b][0])
    )
    // layers from the layout rules
    const layer = (suffix: string) => (graph.files as any[]).find((file) => file.p.endsWith(suffix))?.layer
    assert.equal(layer('get-order.handler.ts'), 'api')
    assert.equal(layer('order.service.ts'), 'services')
    assert.equal(layer('dynamo-order.repository.ts'), 'repository')
    assert.equal(layer('order.service.spec.ts'), 'tests')
    assert.equal((graph.files as any[]).find((file) => file.p.endsWith('order.service.ts')).proj, 'orders-api')
    // infrastructure, transparent by default
    assert.equal(nodeNamed('log').t, 'logging')
    assert.equal(nodeNamed('container.register').t, 'di')
    assert.equal(nodeNamed('ordersStack').t, 'infra')
    assert.equal(nodeNamed('OrderService.find').t, undefined)
    assert.ok(graph.rules.some((rule) => rule.id === 'logging' && rule.n >= 1))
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
    flowRepo.dispose()
  }
})

test('diff chain: entry point -> changed -> externals; stops at infrastructure; depth, tests, hidden, fade', () => {
  if (skip()) return
  const flowRepo = makeFlowRepo()
  try {
    const model = modelOf(flowRepo)
    const run = makeRun()
    const graph = finishGraph(buildFlowGraph(ts, { root: flowRepo.root, projectRoots: [API], tests: true }) as any, {
      root: flowRepo.root,
      model,
      ts,
      git: (args) => run('git', args, flowRepo.root),
      scope: flowScope(flowRepo.root, model, '')
    })
    const flow = flowLogic.prepareFlow(JSON.parse(JSON.stringify(graph)))
    const flowState = flowLogic.defaultFlowState()
    const names = (set: Set<number>) => [...set].map((i) => flowLogic.fullName(flow, i)).sort()
    const chain = flowLogic.diffChain(flow, flowState)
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
    assert.ok(!names(chain).includes('oldHelper') || flow.nodes[flow.changed.find((i) => flow.nodes[i].n === 'oldHelper')!].d === 'deleted')
    flowState.depth = 1
    const near = names(flowLogic.diffChain(flow, flowState))
    assert.ok(near.includes('GetOrderHandler.handle') && !near.includes('handler'), 'depth 1: direct callers only')
    flowState.depth = Infinity
    flowState.tests = true
    assert.ok(names(flowLogic.diffChain(flow, flowState)).includes('finds an order'))
    flowState.tests = false
    flowState.hidden.add(`n:${flow.nodes.findIndex((_, i) => flowLogic.fullName(flow, i) === 'GetOrderHandler.handle')}`)
    assert.ok(!names(flowLogic.diffChain(flow, flowState)).includes('handler'), 'a hidden function cuts the chain')
    flowState.hidden.clear()
    // hide (default) draws only the chain; fade draws all and flags the chain
    const hide = flowLogic.buildScene(flow, flowState)
    assert.ok(![...hide.vis].some((i) => flowLogic.fullName(flow, i) === 'listOrders'))
    flowState.fade = true
    const fade = flowLogic.buildScene(flow, flowState)
    assert.ok([...fade.vis].some((i) => flowLogic.fullName(flow, i) === 'listOrders'))
    assert.ok(fade.edges.some((edge) => edge.chain) && fade.edges.some((edge) => !edge.chain))
    // whole app
    flowState.fade = false
    flowState.view = 'all'
    assert.ok(flowLogic.buildScene(flow, flowState).vis.size > hide.vis.size)
    // isolate: one function's neighbourhood
    const hnd = flow.nodes.findIndex((_, i) => flowLogic.fullName(flow, i) === 'GetOrderHandler.handle')
    assert.deepEqual(names(flowLogic.neighbourhood(flow, [hnd], 1, flowState)), [
      'EmailNotifier.constructor',
      'GetOrderHandler.handle',
      'OrderService.find',
      'handler'
    ])
  } finally {
    flowRepo.dispose()
  }
})

test('layout and panel: layer columns, file cards, class headers, edges, collapse, side panel', () => {
  if (skip()) return
  const flowRepo = makeFlowRepo()
  try {
    const model = modelOf(flowRepo)
    const run = makeRun()
    const graph = finishGraph(buildFlowGraph(ts, { root: flowRepo.root, projectRoots: [API], tests: true }) as any, {
      root: flowRepo.root,
      model,
      ts,
      git: (args) => run('git', args, flowRepo.root),
      scope: flowScope(flowRepo.root, model, '')
    })
    const flow = flowLogic.prepareFlow(JSON.parse(JSON.stringify(graph)))
    const flowState = flowLogic.defaultFlowState()
    flowState.view = 'all'
    const layout = flowLogic.layoutScene(flow, flowState, flowLogic.buildScene(flow, flowState))
    const col = (id: string) => layout.boxes.find((box: any) => box.id === id) as any
    assert.ok(
      col('L:api').x < col('L:services').x && col('L:services').x < col('L:repository').x && col('L:repository').x < col('L:external').x,
      'API -> Services -> Repository -> External'
    )
    assert.ok(col('L:other'), 'models, DI and infra in Other')
    // a file card holds its functions; methods sit under their class header
    const fileOf = (suffix: string) => `F:${flow.files.findIndex((file) => file.p.endsWith(suffix))}`
    const svc = layout.boxes.find((box: any) => box.id === fileOf('order.service.ts'))
    const cls = layout.boxes.find((box: any) => box.kind === 'class' && box.label === 'OrderService')
    const find = layout.rows.find(
      (row: any) => row.id === `n:${flow.nodes.findIndex((_, i) => flowLogic.fullName(flow, i) === 'OrderService.find')}`
    )
    assert.ok(cls && svc && find)
    const inside = (inner: any, outer: any) =>
      inner.x >= outer.x &&
      inner.y >= outer.y &&
      inner.x + inner.w <= outer.x + outer.w + 0.01 &&
      inner.y + inner.h <= outer.y + outer.h + 0.01
    assert.ok(inside(cls, svc) && inside(find, cls), 'row in class in file card')
    assert.ok(layout.edges.length > 5 && layout.edges.every((edge: any) => /^M[\d.-]+,[\d.-]+ C/.test(edge.d)))
    // no two rows overlap
    for (let i = 0; i < layout.rows.length; i++)
      for (let j = i + 1; j < layout.rows.length; j++) {
        const rowA = layout.rows[i]
        const rowB = layout.rows[j]
        assert.ok(
          rowA.x + rowA.w <= rowB.x || rowB.x + rowB.w <= rowA.x || rowA.y + rowA.h <= rowB.y || rowB.y + rowB.h <= rowA.y,
          `${rowA.label} overlaps ${rowB.label}`
        )
      }
    // collapsing a file: one row stands for its functions, edges reach it
    flowState.collapsed.add(fileOf('order.service.ts'))
    const scene = flowLogic.buildScene(flow, flowState)
    assert.ok(scene.leafFns.has(fileOf('order.service.ts')))
    assert.ok(scene.edges.some((edge) => edge.b === fileOf('order.service.ts')))
    // level of detail: above the threshold every file starts collapsed
    assert.equal(flowLogic.initialCollapse(flow, flowState, 3), true)
    assert.ok(flowState.collapsed.size > 3)
    assert.equal(flowLogic.initialCollapse(flow, flowState, 10000), false)
    assert.equal(flowState.collapsed.size, 0)
    // selection: callers and callees along drawn edges
    const sel = flowLogic.selectionSets(layout.edges, find.id, 1)
    assert.ok(sel.rowsLit.size >= 4 && sel.edgesLit.size >= 3)
    // side panel
    flowState.sel = find.id
    const html = flowLogic.sideHtml(flow, flowState, { canComment: true })
    assert.match(html, /<h2>OrderService\.find<\/h2>/)
    assert.match(html, /Open in editor · L19/)
    assert.match(html, /Make comment/)
    assert.match(html, /Callers \(2\)/)
    assert.match(html, /via interface/)
    assert.match(html, /<pre class="fl-diff">/)
    assert.ok(!/Make comment/.test(flowLogic.sideHtml(flow, flowState, { canComment: false })), 'no comments in a branch comparison')
    flowState.sel = null
    const over = flowLogic.sideHtml(flow, flowState, { canComment: true })
    assert.match(over, /ALPHA/)
    assert.match(over, /Changed \(3\)/)
    assert.match(over, /logging \(\d+\)/, 'the restore list names the infra rules')
    // escaping
    const evil = flowLogic.prepareFlow({
      files: [{ p: 'a/<b>.ts', test: 0, proj: 'p', layer: 'api' }],
      nodes: [{ n: '<img src=x>', c: '', k: 'function', f: 0, l: 1, e: 2, x: 1, sig: '<script>', d: 'added' }],
      edges: [],
      diffs: { 0: '+<b>' }
    })
    const evilState = flowLogic.defaultFlowState()
    evilState.sel = 'n:0'
    const evilHtml = flowLogic.sideHtml(evil, evilState, { canComment: true })
    assert.ok(!/<img|<script|<b>/.test(evilHtml), evilHtml)
    assert.deepEqual(
      flowLogic.searchFlow(flow, 'discount').map((i) => flowLogic.fullName(flow, i)),
      ['withDiscount']
    )
  } finally {
    flowRepo.dispose()
  }
})

test('worker: flow.get / flow.build / flow.chunk, progress, cached per head SHA, setting off, reload', async () => {
  if (skip()) return
  const flowRepo = makeFlowRepo()
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-flowcache-'))
  const id = `repo-1::${flowRepo.root}`
  const mountHost = (settings: Record<string, unknown> = {}) =>
    mockHost({
      settings: settings as never,
      results: {
        'workspace.readContext': { workspaceId: id, branch: flowRepo.branch, displayName: 'orders', terminals: [] },
        'workspace.list': {
          workspaces: [{ id, kind: 'worktree', name: 'orders', path: flowRepo.root, branch: flowRepo.branch, hostId: 'local' }],
          truncated: false
        }
      }
    })
  main.deps.run = makeRun()
  main.deps.cacheDir = cacheDir
  main.deps.fetch = false
  main.deps.flowThreads = true
  const worker = await mountWorker(main, { host: mountHost() })
  try {
    const load = (await worker.request('mr.load', { mode: 'branch', baseRef: 'master' })) as any
    assert.equal(load.ok, true, JSON.stringify(load.error))
    const key = load.key
    const before = (await worker.request('flow.get' as never, { key } as never)) as any
    assert.equal(before.ok, true, JSON.stringify(before))
    assert.equal(before.state, 'none')
    const build = (await worker.request('flow.build' as never, { key } as never)) as any
    assert.equal(build.started, true)
    const again = (await worker.request('flow.build' as never, { key } as never)) as any
    assert.equal(again.running, true, 'one job per head and scope')
    for (
      let i = 0;
      i < 400 && !worker.posts.some((post) => post.event === 'flow.progress' && (post.payload as any).state !== 'running');
      i++
    )
      await new Promise((resolve) => setTimeout(resolve, 25))
    const ends = worker.posts.filter((post) => post.event === 'flow.progress').map((post) => post.payload as any)
    assert.ok(
      ends.some((end) => end.state === 'running' && end.key === key),
      'progress posts'
    )
    assert.equal(ends[ends.length - 1].state, 'done', JSON.stringify(ends[ends.length - 1]))
    const after = (await worker.request('flow.get' as never, { key } as never)) as any
    assert.equal(after.state, 'done')
    let text = ''
    for (let i = 0; i < after.chunks; i++)
      text += ((await worker.request('flow.chunk' as never, { fkey: after.fkey, index: i } as never)) as any).data
    const graph = JSON.parse(text)
    assert.ok(graph.nodes.some((node: any) => node.n === 'withDiscount' && node.d === 'added'))
    assert.equal(graph.meta.built.ranIn, 'thread')
    assert.equal(graph.meta.collapseAbove, 250)
    assert.ok(worker.logs.some((log) => /^flow .* built in \d+ ms \(thread/.test(log)))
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
  const reloaded = await mountWorker(main, { host: mountHost() })
  try {
    const load = (await reloaded.request('mr.load', { mode: 'branch', baseRef: 'master' })) as any
    const state = (await reloaded.request('flow.get' as never, { key: load.key } as never)) as any
    assert.equal(state.state, 'done')
    assert.equal(state.cached, true)
  } finally {
    await reloaded.deactivate()
  }
  const disabled = await mountWorker(main, { host: mountHost({ flowEnabled: false }) })
  try {
    const load = (await disabled.request('mr.load', { mode: 'branch', baseRef: 'master' })) as any
    assert.equal(((await disabled.request('flow.get' as never, { key: load.key } as never)) as any).state, 'off')
    assert.equal(((await disabled.request('mr.surfaces', null as never)) as any).flow, false)
  } finally {
    await disabled.deactivate()
    main.deps.run = null
    main.deps.cacheDir = undefined
    main.deps.fetch = undefined
    main.deps.flowThreads = undefined
    flowRepo.dispose()
    fs.rmSync(cacheDir, { recursive: true, force: true })
  }
})

test('panel page: Flow tab with the ALPHA badge and notice, in the panel and the editor tab; sandbox rules', () => {
  for (const filePath of ['src/panel.html', 'src/tab.html']) {
    const html = fs.readFileSync(path.join(root, filePath), 'utf8')
    assert.match(html, /<button id="vFlow"[^>]*>Flow <span class="badge fl-alpha">ALPHA<\/span><\/button>/, filePath)
    assert.match(
      html,
      /Flow is in alpha: call resolution is incomplete and the layout can be slow on large apps\. Feedback welcome\./,
      filePath
    )
    assert.match(html, /id="flDocs"/)
  }
  for (const filePath of ['src/view/flow.js', 'src/view/flowlogic.js']) {
    const src = fs.readFileSync(path.join(root, filePath), 'utf8')
    assert.ok(
      !/\blocalStorage\b|\bsessionStorage\b|indexedDB|document\.cookie/.test(src),
      `${filePath}: sandboxed frames block browser storage`
    )
    assert.ok(
      !/\bfetch\(|XMLHttpRequest|WebSocket|EventSource|sendBeacon|https?:\/\/(?!www\.w3\.org)|<script|import\(/.test(src),
      `${filePath}: no network, no CDN`
    )
  }
  // colours come from the theme variables (light and dark), not fixed in the view code
  assert.ok(!/#[0-9a-f]{6}\b/i.test(fs.readFileSync(path.join(root, 'src/view/flow.js'), 'utf8')))
  const css = fs.readFileSync(path.join(root, 'src/view/panel.css'), 'utf8')
  assert.match(css, /:root\[data-mode='dark'\] \{ --fl-di:/)
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'orca-plugin.json'), 'utf8'))
  const setting = manifest.contributes.settings.find((setting: any) => setting.key === 'flowEnabled')
  assert.equal(setting.title, 'Enable Flow (alpha)')
  assert.equal(setting.default, true)
  for (const filePath of ['src/core/flow.ts', 'src/core/flowgraph.mjs', 'src/core/flow-thread.mjs', 'src/handlers/flow.ts'])
    assert.ok(
      !/from 'node:(https?|net|tls|dgram)'|\bfetch\(/.test(fs.readFileSync(path.join(root, filePath), 'utf8')),
      `${filePath}: no network`
    )
})
