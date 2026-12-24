// Flow (alpha): the call graph of the code a merge / pull request touches. The heavy part (a
// ts.Program and its checker, src/core/flowgraph.mjs) runs in a worker thread with a time limit and
// can be cancelled; its raw graph is cached per head SHA and scope. This file picks the scope, lists
// the files that differ from the head (read from Git), and finishes the raw graph for the panel:
// projects, layer columns from the layout rules, the MR's diff per function (with change kinds),
// deleted functions, and which infrastructure is transparent by default.
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { Worker } from 'node:worker_threads'
import type { Run } from './exec.ts'
import { BACKEND, classify, layoutsFrom, type Layout, type LayoutRule } from './layout.ts'
import { buildFlowGraph, FLOW_GRAPH_VERSION, globToRe, isTestPath, readAtHead } from './flowgraph.mjs'
import type { ReviewModel, ModelFile } from './types.ts'

export const FLOW_VERSION = 1
export { FLOW_GRAPH_VERSION }

// ---------- rules: infrastructure transparent by default, Flow layer rules ----------

export type FlowRule = { id: string; why: string; path?: string; fn?: string; pkg?: string }
/** Common infrastructure: drawn transparent, and the diff chain does not walk through it. */
export const DEFAULT_FLOW_RULES: FlowRule[] = [
  {
    id: 'logging',
    why: 'logging',
    path: '(^|/)(log|logs|logger|logging)(/|\\.)|(^|/)[^/]*[Ll]ogger(Service)?\\.[cm]?[tj]s$',
    fn: '^(\\w+\\.)?(log|debug|info|warn|error|trace)$|^[A-Za-z]*Logger\\.',
    pkg: '^(pino|winston|bunyan|loglevel|log4js|consola|@aws-lambda-powertools/logger|@nestjs/common/logger)$'
  },
  {
    id: 'middleware',
    why: 'middleware',
    path: '(^|/)middlewares?(/|\\.)|(^|/)[^/]*\\.middleware\\.[cm]?[tj]s$',
    pkg: '^(@middy/.*|middy|helmet|cors|body-parser|morgan)$'
  },
  {
    id: 'metrics',
    why: 'metrics / tracing',
    path: '(^|/)(metrics?|telemetry|tracing|tracer|monitoring|observability|instrumentation)(/|\\.)',
    pkg: '^(@aws-lambda-powertools/(metrics|tracer)|@opentelemetry/.*|prom-client|dd-trace|@sentry/.*|newrelic|aws-xray-sdk.*|hot-shots)$'
  },
  {
    id: 'di',
    why: 'DI container setup',
    path: '(^|/)(di|ioc)(/|$)|(^|/)(container|di-container|inversify\\.config|ioc\\.config)\\.[cm]?[tj]s$',
    pkg: '^(tsyringe|inversify|typedi|awilix|reflect-metadata)$'
  },
  {
    id: 'infra',
    why: 'CDK / infrastructure code',
    path: '(^|/)(infra|cdk|stacks?|deploy|deployment|terraform|pulumi)(/|$)|\\.stack\\.[cm]?[tj]s$|(^|/)serverless\\.[cm]?[tj]s$',
    pkg: '^(aws-cdk-lib|constructs|@aws-cdk/.*|cdk-.*|@pulumi/.*|cdktf)$'
  }
]

export type FlowRules = {
  transparent: (FlowRule & { re: { path?: RegExp; fn?: RegExp; pkg?: RegExp } })[]
  layers: LayoutRule[]
  warnings: string[]
}

/** The `flow` entry of the layoutRules setting: `{ "flow": { "transparent": [{ id, path?, fn?, pkg?, why? }], "disable": ["logging"], "layers": [{ column, path?, name?, dir?, why }] } }`. */
export function flowRulesFrom(settingsJson?: string | null): FlowRules {
  const warnings: string[] = []
  let custom: FlowRule[] = []
  let disable: string[] = []
  let layers: LayoutRule[] = []
  if (settingsJson?.trim()) {
    try {
      const parsed = JSON.parse(settingsJson)
      for (const o of (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[]) {
        const f = o && typeof o === 'object' ? (o.flow as Record<string, unknown> | undefined) : undefined
        if (!f || typeof f !== 'object') continue
        if (Array.isArray(f.disable)) disable = disable.concat(f.disable.filter((x): x is string => typeof x === 'string'))
        if (Array.isArray(f.transparent)) {
          f.transparent.forEach((r: Record<string, unknown>, i: number) => {
            if (!r || typeof r !== 'object' || !(r.path || r.fn || r.pkg))
              return void warnings.push(`layoutRules flow.transparent[${i}]: needs path, fn or pkg.`)
            custom.push({
              id: typeof r.id === 'string' ? r.id : `custom-${i + 1}`,
              why: typeof r.why === 'string' ? r.why : 'custom rule',
              ...(typeof r.path === 'string' ? { path: r.path } : {}),
              ...(typeof r.fn === 'string' ? { fn: r.fn } : {}),
              ...(typeof r.pkg === 'string' ? { pkg: r.pkg } : {})
            })
          })
        }
        if (Array.isArray(f.layers))
          layers = layers.concat(
            (f.layers as LayoutRule[])
              .filter((r) => r && typeof r.column === 'string')
              .map((r) => ({ ...r, why: r.why || 'custom Flow rule' }))
          )
      }
    } catch (e) {
      warnings.push(`layoutRules is not JSON (${(e as Error).message}); Flow uses its built-in rules.`)
      custom = []
    }
  }
  const all = [...custom, ...DEFAULT_FLOW_RULES.filter((r) => !disable.includes(r.id))]
  const transparent: FlowRules['transparent'] = []
  for (const r of all) {
    try {
      transparent.push({
        ...r,
        re: {
          ...(r.path ? { path: new RegExp(r.path) } : {}),
          ...(r.fn ? { fn: new RegExp(r.fn) } : {}),
          ...(r.pkg ? { pkg: new RegExp(r.pkg) } : {})
        }
      })
    } catch (e) {
      warnings.push(`layoutRules flow rule "${r.id}": bad regex (${(e as Error).message}).`)
    }
  }
  for (const r of layers) {
    try {
      for (const k of ['name', 'path', 'dir', 'project', 'root', 'content'] as const) if (r[k]) new RegExp(r[k] as string)
    } catch (e) {
      warnings.push(`layoutRules flow.layers: bad regex (${(e as Error).message}).`)
      layers = []
      break
    }
  }
  return { transparent, layers, warnings }
}

/** Flow columns, left to right. Models, config and the rest of the backend layout go to Other. */
export const FLOW_LAYERS: [string, string][] = [
  ['tests', 'Tests'],
  ['api', 'API / entry points'],
  ['services', 'Services'],
  ['repository', 'Repository'],
  ['other', 'Other'],
  ['external', 'External']
]
const LAYER_OF: Record<string, string> = { api: 'api', services: 'services', repository: 'repository', tests: 'tests' }

/** The backend layout (with the person's backend overrides) plus the Flow's own layer rules first. */
export function flowLayout(layoutRules?: string | null, rules?: FlowRules): Layout {
  const backend = layoutsFrom(layoutRules).layouts.find((l) => l.id === 'backend') ?? BACKEND
  return { ...backend, rules: [...(rules?.layers ?? []), ...backend.rules] }
}

// ---------- scope ----------

export type FlowScope = { projectRoots: string[]; include: string[]; exclude: string[]; why: string }

/** Nearest folder with a project.json or package.json (not the repo root), else ''. */
export function projectRootOf(root: string, p: string, exists: (abs: string) => boolean = fs.existsSync): string {
  let d = path.posix.dirname(p)
  while (d && d !== '.') {
    if (exists(path.join(root, d, 'project.json')) || exists(path.join(root, d, 'package.json'))) return d
    d = path.posix.dirname(d)
  }
  return ''
}

/** The Flow scope: the flowScope setting (folders / globs, `!` excludes), else the projects the
 *  request's changed TypeScript files belong to. Imports are followed either way. */
export function flowScope(
  root: string,
  model: Pick<ReviewModel, 'files'>,
  setting?: string | null,
  exists: (abs: string) => boolean = fs.existsSync
): FlowScope {
  const lines = String(setting ?? '')
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith('#'))
  const exclude = lines
    .filter((s) => s.startsWith('!'))
    .map((s) => s.slice(1).trim())
    .filter(Boolean)
  const include = lines.filter((s) => !s.startsWith('!'))
  if (include.length) {
    const roots = [
      ...new Set(
        include
          .map((g) =>
            g
              .replace(/^\.\//, '')
              .split('/')
              .filter((s) => s && !/[*?[]/.test(s))
              .join('/')
          )
          .map((d) => (d.includes('.') && !exists(path.join(root, d)) ? path.posix.dirname(d) : d))
          .map((d) => (d === '.' ? '' : d))
      )
    ]
    return {
      projectRoots: roots,
      include,
      exclude,
      why: `Flow scope setting: ${include.join(', ')}${exclude.length ? ` (not ${exclude.join(', ')})` : ''}`
    }
  }
  const ts = model.files.filter((f) => /\.[cm]?tsx?$/.test(f.path) && f.status !== 'deleted' && !f.path.endsWith('.d.ts'))
  const roots = [...new Set(ts.map((f) => projectRootOf(root, f.path, exists)))].sort()
  const projectRoots = roots.includes('') && roots.length > 1 ? roots.filter((r) => r) : roots
  return {
    projectRoots,
    include: [],
    exclude,
    why: projectRoots.length
      ? `the projects the changes touch (${projectRoots.map((r) => r || 'repository root').join(', ')}) and what they import`
      : 'nothing: no TypeScript files changed'
  }
}

/** Files whose checkout content differs from `head` (`git diff --name-status <head>`): read at the head instead. */
export function headOverlay(run: Run, root: string, head: string) {
  const out = { changed: [] as string[], added: [] as string[], gone: [] as string[] }
  let raw = ''
  try {
    raw = run('git', ['diff', '--name-status', '--no-renames', head, '--'], root)
  } catch {
    return out
  }
  for (const line of raw.split('\n')) {
    const [st, p] = line.split('\t')
    if (!p || !/\.([cm]?tsx?|json)$/.test(p)) continue
    // the diff runs head -> checkout: A exists only in the checkout, D only at the head
    if (st === 'M' || st === 'T') out.changed.push(p)
    else if (st === 'A') out.gone.push(p)
    else if (st === 'D') out.added.push(p)
  }
  return out
}

const hash = (x: unknown) => createHash('sha256').update(JSON.stringify(x)).digest('hex').slice(0, 12)
export function flowRawKey(project: string, head: string, tsVersion: string, scope: FlowScope) {
  return `flow|${project}|${head}|g${FLOW_GRAPH_VERSION}|ts${tsVersion}|${hash([scope.projectRoots, scope.include, scope.exclude])}`
}

// ---------- the job: a worker thread with a time limit, else inline ----------

export type RawGraph = {
  version: number
  files: { p: string; test: 0 | 1; root?: 1 }[]
  nodes: any[]
  edges: [number, number, number, number][]
  meta: any
}
export type JobParams = {
  tsPath: string
  root: string
  head: string
  git: string | null
  projectRoots: string[]
  include: string[]
  exclude: string[]
  tests: boolean
  overlay: ReturnType<typeof headOverlay>
  deadline: number
  maxFiles: number
}
export type JobHandle = { promise: Promise<{ graph: RawGraph; ranIn: 'thread' | 'inline' }>; cancel: () => void }

/** Runs the build in a worker thread; when threads are not available, in this thread. */
export function startFlowJob(
  p: JobParams,
  onProgress: (stage: string, detail?: string) => void,
  opts: { threads?: boolean; ts?: unknown } = {}
): JobHandle {
  let cancelled = false
  let worker: Worker | null = null
  const inline = () => {
    if (cancelled) throw Object.assign(new Error('cancelled'), { code: 'cancelled' })
    const ts = opts.ts ?? null
    if (!ts) throw Object.assign(new Error('No TypeScript module for an in-process build.'), { code: 'no_typescript' })
    const graph = buildFlowGraph(ts, {
      root: p.root,
      projectRoots: p.projectRoots,
      include: p.include,
      exclude: p.exclude,
      tests: p.tests,
      overlay: p.overlay,
      readHead: (paths: string[]) => (p.git ? readAtHead(p.git, p.root, p.head, paths) : new Map()),
      deadline: p.deadline,
      maxFiles: p.maxFiles,
      progress: (stage: string, detail?: string) => {
        if (cancelled) throw Object.assign(new Error('cancelled'), { code: 'cancelled' })
        onProgress(stage, detail)
      }
    }) as RawGraph
    return { graph, ranIn: 'inline' as const }
  }
  const promise = new Promise<{ graph: RawGraph; ranIn: 'thread' | 'inline' }>((resolve, reject) => {
    if (opts.threads === false) {
      setTimeout(() => {
        try {
          resolve(inline())
        } catch (e) {
          reject(e)
        }
      }, 0)
      return
    }
    let started = false
    try {
      worker = new Worker(new URL('./flow-thread.mjs', import.meta.url), { workerData: p })
    } catch {
      worker = null
    }
    if (!worker) {
      try {
        resolve(inline())
      } catch (e) {
        reject(e)
      }
      return
    }
    const timer = setTimeout(
      () => {
        void worker?.terminate()
        reject(Object.assign(new Error('time limit reached'), { code: 'timeout' }))
      },
      Math.max(1000, p.deadline - Date.now() + 2000)
    )
    worker.on('message', (m: { type: string; stage?: string; detail?: string; graph?: RawGraph; code?: string; message?: string }) => {
      started = true
      if (m.type === 'progress') onProgress(m.stage ?? '', m.detail)
      else if (m.type === 'done') {
        clearTimeout(timer)
        resolve({ graph: m.graph as RawGraph, ranIn: 'thread' })
        void worker?.terminate()
      } else if (m.type === 'error') {
        clearTimeout(timer)
        reject(Object.assign(new Error(m.message), { code: m.code }))
        void worker?.terminate()
      }
    })
    worker.on('error', (e: unknown) => {
      clearTimeout(timer)
      if (cancelled) return reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }))
      if (!started) {
        // the thread could not even load its module: build here instead
        try {
          resolve(inline())
        } catch (e2) {
          reject(e2)
        }
      } else reject(e)
    })
    worker.on('exit', (code: number) => {
      clearTimeout(timer)
      if (cancelled) reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }))
      else if (code !== 0) reject(Object.assign(new Error(`the Flow thread stopped (exit ${code})`), { code: 'failed' }))
    })
  })
  return {
    promise,
    cancel: () => {
      cancelled = true
      void worker?.terminate()
    }
  }
}

// ---------- finishing the graph for the panel ----------

type DiffLine = [string, number | null, number | null, string]

/** The lines of a file's hunks inside the head lines `l`..`e` (deletions in between included). */
export function linesIn(f: Pick<ModelFile, 'hunks'>, l: number, e: number) {
  const out: { h: number; i: number; line: DiffLine }[] = []
  ;(f.hunks ?? []).forEach((h, hi) => {
    let lastNew = 0
    h.lines.forEach((line, i) => {
      const n = line[2]
      const pos = n ?? lastNew + 0.5
      if (n) lastNew = n
      else if (line[0] === '-' && lastNew === 0) {
        // a deletion before the hunk's first new line: just above it
        const next = h.lines.slice(i).find((x) => x[2])?.[2]
        if (next) lastNew = next - 1
      }
      if (line[0] !== '\\' && pos >= l && pos <= e + 0.5) out.push({ h: hi, i, line: line as DiffLine })
    })
  })
  return out
}

export type FlowGraph = RawGraph & {
  layers: [string, string][]
  diffs: Record<number, string>
  rules: { id: string; why: string; n: number }[]
}

/** Adds what the panel needs to the raw graph: projects, layers, the diff per function, transparency. */
export function finishGraph(
  raw: RawGraph,
  opts: {
    root: string
    model: ReviewModel
    layoutRules?: string | null
    ts?: any
    git?: (args: string[]) => string
    scope: FlowScope
    exists?: (abs: string) => boolean
  }
): FlowGraph {
  const exists = opts.exists ?? fs.existsSync
  const rules = flowRulesFrom(opts.layoutRules)
  const layout = flowLayout(opts.layoutRules, rules)
  const files = raw.files.map((f) => ({ ...f })) as any[]
  const nodes = raw.nodes.map((n) => ({ ...n })) as any[]
  const projCache = new Map<string, { name: string; root: string }>()
  const projectOf = (p: string) => {
    const r = projectRootOf(opts.root, p, exists)
    let hit = projCache.get(r)
    if (!hit) {
      let name = r ? r.split('/').pop()! : '(root)'
      for (const f of ['project.json', 'package.json']) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(opts.root, r, f), 'utf8'))
          if (typeof j.name === 'string' && j.name) {
            name = j.name
            break
          }
        } catch {
          // next
        }
      }
      hit = { name, root: r }
      projCache.set(r, hit)
    }
    return hit
  }
  const folderOf = (p: string, projRoot: string) => {
    const segs = (projRoot ? p.slice(projRoot.length + 1) : p).split('/').slice(0, -1)
    while (segs.length > 1 && /^(src|lib|app|main|ts)$/.test(segs[0])) segs.shift()
    return segs.length ? segs[0] : ''
  }
  const byPath = new Map(opts.model.files.map((f) => [f.path, f]))
  const ruleHits = new Map<string, number>()
  const hit = (id: string) => ruleHits.set(id, (ruleHits.get(id) ?? 0) + 1)
  for (const f of files) {
    const pr = projectOf(f.p)
    f.proj = pr.name
    f.pr = pr.root
    f.g = folderOf(f.p, pr.root)
    const placed = classify(
      {
        path: f.p,
        project: pr.name,
        root: pr.root,
        content: () => (exists(path.join(opts.root, f.p)) ? fs.readFileSync(path.join(opts.root, f.p), 'utf8') : null)
      },
      layout
    )
    f.layer = f.test || isTestPath(f.p) ? 'tests' : (LAYER_OF[placed.column] ?? 'other')
    f.why = placed.why
    const mf = byPath.get(f.p)
    if (mf) f.st = mf.status
    const r = rules.transparent.find((x) => x.re.path?.test(f.p))
    if (r) {
      f.t = r.id
      hit(r.id)
    }
  }
  // ----- the diff per function -----
  const diffs: Record<number, string> = {}
  const fileNodes = new Map<number, number[]>()
  nodes.forEach((n, i) => n.f >= 0 && fileNodes.set(n.f, [...(fileNodes.get(n.f) ?? []), i]))
  const fileIdx = new Map(files.map((f, i) => [f.p, i]))
  const rendered = (lines: { line: DiffLine }[]) =>
    lines
      .map(({ line }) => `${line[0] === ' ' ? ' ' : line[0]}${line[3]}`)
      .join('\n')
      .slice(0, 8000)
  // the base version's functions of a changed file (by class + name), parsed once
  const ts = opts.ts
  const baseCache = new Map<string, { names: Set<string>; found: { c: string; n: string; node: any; sf: any; text: string }[] } | null>()
  const baseFunctions = (mf: ModelFile) => {
    if (!ts || !opts.git || !mf.oldPath || mf.status === 'added' || !/\.[cm]?tsx?$/.test(mf.oldPath)) return null
    if (baseCache.has(mf.path)) return baseCache.get(mf.path)!
    let text = ''
    try {
      text = opts.git(['show', `${opts.model.refs.mergeBase || opts.model.refs.base}:${mf.oldPath}`])
    } catch {
      baseCache.set(mf.path, null)
      return null
    }
    const sf = ts.createSourceFile(mf.oldPath, text, ts.ScriptTarget.Latest, true)
    const found: { c: string; n: string; node: any; sf: any; text: string }[] = []
    const isFnInit = (e: any) => e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e))
    for (const st of sf.statements) {
      if (ts.isFunctionDeclaration(st) && st.body && st.name) found.push({ c: '', n: st.name.text, node: st, sf, text })
      else if (ts.isClassDeclaration(st) && st.name) {
        for (const m of st.members)
          if (
            (ts.isMethodDeclaration(m) ||
              ts.isConstructorDeclaration(m) ||
              ts.isGetAccessorDeclaration(m) ||
              ts.isSetAccessorDeclaration(m)) &&
            m.body
          )
            found.push({
              c: st.name.text,
              n: ts.isConstructorDeclaration(m)
                ? 'constructor'
                : ts.isGetAccessorDeclaration(m)
                  ? `get ${m.name.getText(sf)}`
                  : ts.isSetAccessorDeclaration(m)
                    ? `set ${m.name.getText(sf)}`
                    : m.name.getText(sf),
              node: m,
              sf,
              text
            })
      } else if (ts.isVariableStatement(st))
        for (const d of st.declarationList.declarations)
          if (ts.isIdentifier(d.name) && (isFnInit(d.initializer) || d.initializer))
            found.push({ c: '', n: d.name.text, node: d, sf, text })
    }
    const r = { names: new Set(found.map((g) => `${g.c}.${g.n}`)), found: found.filter((g) => g.node.body || isFnInit(g.node.initializer)) }
    baseCache.set(mf.path, r)
    return r
  }
  const isComment = (t: string) => /^\s*(\/\/|\/\*|\*|\*\/)/.test(t) || !t.trim()
  for (const mf of opts.model.files) {
    const fi = fileIdx.get(mf.path)
    if (fi === undefined || mf.status === 'deleted' || !mf.hunks?.length) continue
    const ids = (fileNodes.get(fi) ?? []).filter((i) => nodes[i].k !== 'module' && nodes[i].k !== 'ctor-implicit')
    const base = mf.status === 'added' ? null : baseFunctions(mf)
    for (const id of ids) {
      const n = nodes[id]
      const lines = linesIn(mf, n.l, n.e)
      const changed = lines.filter((x) => x.line[0] === '+' || x.line[0] === '-')
      if (!changed.length) continue
      const isNew =
        mf.status === 'added' ||
        (base ? !base.names.has(`${n.c}.${n.n}`) : changed.length >= n.e - n.l + 1 && !changed.some((x) => x.line[0] === '-'))
      n.d = isNew ? 'added' : 'changed'
      // change kinds of the blocks it overlaps (core/tags.ts); a tag about another symbol is not its own
      const tags = new Set<string>()
      const own = (sym?: string) => !sym || sym === n.n || sym === n.c || sym === `${n.c}.${n.n}` || sym.endsWith(`.${n.n}`)
      for (const b of mf.tags?.blocks ?? [])
        if (changed.some((x) => x.h === b.h && x.i >= b.from && x.i <= b.to)) for (const t of b.tags) if (own(t.symbol)) tags.add(t.tag)
      if (!tags.size) {
        const add = changed.filter((x) => x.line[0] === '+').map((x) => x.line[3])
        const del = changed.filter((x) => x.line[0] === '-').map((x) => x.line[3])
        const squash = (a: string[]) => a.join('').replace(/\s+/g, '').replace(/[,;]/g, '')
        tags.add([...add, ...del].every(isComment) ? 'comments' : squash(add) === squash(del) ? 'formatting' : 'logic')
      }
      n.tg = [...tags]
      diffs[id] = rendered(lines)
      // where a comment on it goes: the first hunk with a change, its first..last changed line
      const h0 = changed[0].h
      const inH = changed.filter((x) => x.h === h0)
      n.cm = { h: h0, a: inH[0].i, b: inH[inH.length - 1].i }
    }
  }
  // ----- deleted functions: in the base, gone at the head (by class + name) -----
  let deleted = 0
  for (const mf of opts.model.files) {
    if (!['changed', 'deleted', 'renamed'].includes(mf.status) || !mf.oldPath) continue
    const inScope = fileIdx.has(mf.path) || opts.scope.projectRoots.some((r) => !r || mf.oldPath!.startsWith(r + '/'))
    const base = inScope ? baseFunctions(mf) : null
    if (!base) continue
    const fi0 = fileIdx.get(mf.path)
    const have = new Set((fi0 !== undefined ? (fileNodes.get(fi0) ?? []) : []).map((i) => `${nodes[i].c}.${nodes[i].n}`))
    for (const g of base.found) {
      if (mf.status !== 'deleted' && have.has(`${g.c}.${g.n}`)) continue
      let fi = fi0
      if (fi === undefined) {
        const pr = projectOf(mf.path)
        fi = files.length
        files.push({
          p: mf.path,
          test: isTestPath(mf.path) ? 1 : 0,
          proj: pr.name,
          pr: pr.root,
          g: folderOf(mf.path, pr.root),
          layer: isTestPath(mf.path) ? 'tests' : (LAYER_OF[mf.category] ?? 'other'),
          why: mf.rule,
          st: mf.status
        })
        fileIdx.set(mf.path, fi)
      }
      const l = g.sf.getLineAndCharacterOfPosition(g.node.getStart(g.sf)).line + 1
      const e = g.sf.getLineAndCharacterOfPosition(g.node.end).line + 1
      const id = nodes.length
      const body = g.node.body ?? g.node.initializer?.body
      const sig = g.text
        .slice(g.node.getStart(g.sf), body ? body.getStart(g.sf) : g.node.end)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 400)
      nodes.push({ n: g.n, c: g.c, k: 'deleted', f: fi, l, e, x: 0, sig, d: 'deleted', tg: ['logic'], old: 1 })
      diffs[id] = g.node
        .getText(g.sf)
        .split('\n')
        .map((x: string) => '-' + x)
        .join('\n')
        .slice(0, 8000)
      deleted++
    }
  }
  // ----- transparency of functions and externals -----
  for (let i = 0; i < nodes.length; i++) {
    const n = nodes[i]
    if (n.k === 'external') {
      const r = rules.transparent.find((x) => x.re.pkg?.test(n.pkg ?? n.n))
      if (r) {
        n.t = r.id
        hit(r.id)
      }
      continue
    }
    if (files[n.f]?.t) {
      n.t = files[n.f].t
      continue
    }
    const full = n.c ? `${n.c}.${n.n}` : n.n
    const r = rules.transparent.find((x) => x.re.fn?.test(full))
    if (r) {
      n.t = r.id
      hit(r.id)
    }
  }
  for (const n of nodes) delete n.bl
  const changedCounts = { added: 0, changed: 0, deleted: 0 }
  for (const n of nodes) if (n.d) changedCounts[n.d as 'added'] += 1
  return {
    ...raw,
    files,
    nodes,
    layers: FLOW_LAYERS,
    diffs,
    rules: rules.transparent.map((r) => ({ id: r.id, why: r.why, n: ruleHits.get(r.id) ?? 0 })).filter((r) => r.n > 0),
    meta: {
      ...raw.meta,
      scope: opts.scope,
      changed: changedCounts,
      deletedNodes: deleted,
      warnings: rules.warnings,
      mr: opts.model.mr ? { iid: opts.model.mr.iid, provider: opts.model.mr.provider ?? 'gitlab' } : null,
      refs: opts.model.refs
    }
  }
}

export { globToRe }
