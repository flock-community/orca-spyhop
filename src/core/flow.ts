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
import { buildFlowGraph, FLOW_GRAPH_VERSION, globToRegExp, isTestPath, readAtHead } from './flowgraph.mjs'
import type { ReviewModel, ModelFile } from './types.ts'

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
      for (const entry of (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[]) {
        const flowSettings = entry && typeof entry === 'object' ? (entry.flow as Record<string, unknown> | undefined) : undefined
        if (!flowSettings || typeof flowSettings !== 'object') continue
        if (Array.isArray(flowSettings.disable))
          disable = disable.concat(flowSettings.disable.filter((value): value is string => typeof value === 'string'))
        if (Array.isArray(flowSettings.transparent)) {
          flowSettings.transparent.forEach((rule: Record<string, unknown>, i: number) => {
            if (!rule || typeof rule !== 'object' || !(rule.path || rule.fn || rule.pkg))
              return void warnings.push(`layoutRules flow.transparent[${i}]: needs path, fn or pkg.`)
            custom.push({
              id: typeof rule.id === 'string' ? rule.id : `custom-${i + 1}`,
              why: typeof rule.why === 'string' ? rule.why : 'custom rule',
              ...(typeof rule.path === 'string' ? { path: rule.path } : {}),
              ...(typeof rule.fn === 'string' ? { fn: rule.fn } : {}),
              ...(typeof rule.pkg === 'string' ? { pkg: rule.pkg } : {})
            })
          })
        }
        if (Array.isArray(flowSettings.layers))
          layers = layers.concat(
            (flowSettings.layers as LayoutRule[])
              .filter((layer) => layer && typeof layer.column === 'string')
              .map((layer) => ({ ...layer, why: layer.why || 'custom Flow rule' }))
          )
      }
    } catch (error) {
      warnings.push(`layoutRules is not JSON (${(error as Error).message}); Flow uses its built-in rules.`)
      custom = []
    }
  }
  const all = [...custom, ...DEFAULT_FLOW_RULES.filter((rule) => !disable.includes(rule.id))]
  const transparent: FlowRules['transparent'] = []
  for (const rule of all) {
    try {
      transparent.push({
        ...rule,
        re: {
          ...(rule.path ? { path: new RegExp(rule.path) } : {}),
          ...(rule.fn ? { fn: new RegExp(rule.fn) } : {}),
          ...(rule.pkg ? { pkg: new RegExp(rule.pkg) } : {})
        }
      })
    } catch (error) {
      warnings.push(`layoutRules flow rule "${rule.id}": bad regex (${(error as Error).message}).`)
    }
  }
  for (const layer of layers) {
    try {
      for (const field of ['name', 'path', 'dir', 'project', 'root', 'content'] as const)
        if (layer[field]) new RegExp(layer[field] as string)
    } catch (error) {
      warnings.push(`layoutRules flow.layers: bad regex (${(error as Error).message}).`)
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
  const backend = layoutsFrom(layoutRules).layouts.find((layout) => layout.id === 'backend') ?? BACKEND
  return { ...backend, rules: [...(rules?.layers ?? []), ...backend.rules] }
}

// ---------- scope ----------

export type FlowScope = { projectRoots: string[]; include: string[]; exclude: string[]; why: string }

/** Nearest folder with a project.json or package.json (not the repo root), else ''. */
export function projectRootOf(root: string, filePath: string, exists: (abs: string) => boolean = fs.existsSync): string {
  let dir = path.posix.dirname(filePath)
  while (dir && dir !== '.') {
    if (exists(path.join(root, dir, 'project.json')) || exists(path.join(root, dir, 'package.json'))) return dir
    dir = path.posix.dirname(dir)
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
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('#'))
  const exclude = lines
    .filter((line) => line.startsWith('!'))
    .map((line) => line.slice(1).trim())
    .filter(Boolean)
  const include = lines.filter((line) => !line.startsWith('!'))
  if (include.length) {
    const roots = [
      ...new Set(
        include
          .map((glob) =>
            glob
              .replace(/^\.\//, '')
              .split('/')
              .filter((part) => part && !/[*?[]/.test(part))
              .join('/')
          )
          .map((dir) => (dir.includes('.') && !exists(path.join(root, dir)) ? path.posix.dirname(dir) : dir))
          .map((dir) => (dir === '.' ? '' : dir))
      )
    ]
    return {
      projectRoots: roots,
      include,
      exclude,
      why: `Flow scope setting: ${include.join(', ')}${exclude.length ? ` (not ${exclude.join(', ')})` : ''}`
    }
  }
  const tsFiles = model.files.filter((file) => /\.[cm]?tsx?$/.test(file.path) && file.status !== 'deleted' && !file.path.endsWith('.d.ts'))
  const roots = [...new Set(tsFiles.map((file) => projectRootOf(root, file.path, exists)))].sort()
  const projectRoots = roots.includes('') && roots.length > 1 ? roots.filter((root) => root) : roots
  return {
    projectRoots,
    include: [],
    exclude,
    why: projectRoots.length
      ? `the projects the changes touch (${projectRoots.map((projectRoot) => projectRoot || 'repository root').join(', ')}) and what they import`
      : 'nothing: no TypeScript files changed'
  }
}

/** Files whose checkout content differs from `head` (`git diff --name-status <head>`): read at the head instead. */
export function headOverlay(run: Run, root: string, head: string) {
  const out = { changed: [] as string[], added: [] as string[], gone: [] as string[] }
  let raw: string
  try {
    raw = run('git', ['diff', '--name-status', '--no-renames', head, '--'], root)
  } catch {
    return out
  }
  for (const line of raw.split('\n')) {
    const [status, filePath] = line.split('\t')
    if (!filePath || !/\.([cm]?tsx?|json)$/.test(filePath)) continue
    // the diff runs head -> checkout: A exists only in the checkout, D only at the head
    if (status === 'M' || status === 'T') out.changed.push(filePath)
    else if (status === 'A') out.gone.push(filePath)
    else if (status === 'D') out.added.push(filePath)
  }
  return out
}

const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12)
/** The raw Flow graph's cache key: project, head SHA, graph version, compiler version and scope. */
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
  params: JobParams,
  onProgress: (stage: string, detail?: string) => void,
  options: { threads?: boolean; ts?: unknown } = {}
): JobHandle {
  let cancelled = false
  let worker: Worker | null = null
  const inline = () => {
    if (cancelled) throw Object.assign(new Error('cancelled'), { code: 'cancelled' })
    const ts = options.ts ?? null
    if (!ts) throw Object.assign(new Error('No TypeScript module for an in-process build.'), { code: 'no_typescript' })
    const graph = buildFlowGraph(ts, {
      root: params.root,
      projectRoots: params.projectRoots,
      include: params.include,
      exclude: params.exclude,
      tests: params.tests,
      overlay: params.overlay,
      readHead: (paths: string[]) => (params.git ? readAtHead(params.git, params.root, params.head, paths) : new Map()),
      deadline: params.deadline,
      maxFiles: params.maxFiles,
      progress: (stage: string, detail?: string) => {
        if (cancelled) throw Object.assign(new Error('cancelled'), { code: 'cancelled' })
        onProgress(stage, detail)
      }
    }) as RawGraph
    return { graph, ranIn: 'inline' as const }
  }
  const promise = new Promise<{ graph: RawGraph; ranIn: 'thread' | 'inline' }>((resolve, reject) => {
    if (options.threads === false) {
      setTimeout(() => {
        try {
          resolve(inline())
        } catch (error) {
          reject(error)
        }
      }, 0)
      return
    }
    let started = false
    try {
      worker = new Worker(new URL('./flow-thread.mjs', import.meta.url), { workerData: params })
    } catch {
      worker = null
    }
    if (!worker) {
      try {
        resolve(inline())
      } catch (error) {
        reject(error)
      }
      return
    }
    const timer = setTimeout(
      () => {
        void worker?.terminate()
        reject(Object.assign(new Error('time limit reached'), { code: 'timeout' }))
      },
      Math.max(1000, params.deadline - Date.now() + 2000)
    )
    worker.on(
      'message',
      (message: { type: string; stage?: string; detail?: string; graph?: RawGraph; code?: string; message?: string }) => {
        started = true
        if (message.type === 'progress') onProgress(message.stage ?? '', message.detail)
        else if (message.type === 'done') {
          clearTimeout(timer)
          resolve({ graph: message.graph as RawGraph, ranIn: 'thread' })
          void worker?.terminate()
        } else if (message.type === 'error') {
          clearTimeout(timer)
          reject(Object.assign(new Error(message.message), { code: message.code }))
          void worker?.terminate()
        }
      }
    )
    worker.on('error', (error: unknown) => {
      clearTimeout(timer)
      if (cancelled) return reject(Object.assign(new Error('cancelled'), { code: 'cancelled' }))
      if (!started) {
        // the thread could not even load its module: build here instead
        try {
          resolve(inline())
        } catch (cleanupError) {
          reject(cleanupError)
        }
      } else reject(error)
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
export function linesIn(file: Pick<ModelFile, 'hunks'>, startLine: number, endLine: number) {
  const out: { h: number; i: number; line: DiffLine }[] = []
  ;(file.hunks ?? []).forEach((hunk, hunkIndex) => {
    let lastNew = 0
    hunk.lines.forEach((line, i) => {
      const newLine = line[2]
      const position = newLine ?? lastNew + 0.5
      if (newLine) lastNew = newLine
      else if (line[0] === '-' && lastNew === 0) {
        // a deletion before the hunk's first new line: just above it
        const next = hunk.lines.slice(i).find((candidate) => candidate[2])?.[2]
        if (next) lastNew = next - 1
      }
      if (line[0] !== '\\' && position >= startLine && position <= endLine + 0.5) out.push({ h: hunkIndex, i, line: line as DiffLine })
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
  options: {
    root: string
    model: ReviewModel
    layoutRules?: string | null
    ts?: any
    git?: (args: string[]) => string
    scope: FlowScope
    exists?: (abs: string) => boolean
  }
): FlowGraph {
  const exists = options.exists ?? fs.existsSync
  const rules = flowRulesFrom(options.layoutRules)
  const layout = flowLayout(options.layoutRules, rules)
  const files = raw.files.map((file) => ({ ...file })) as any[]
  const nodes = raw.nodes.map((node) => ({ ...node })) as any[]
  const projectCache = new Map<string, { name: string; root: string }>()
  const projectOf = (filePath: string) => {
    const projectRoot = projectRootOf(options.root, filePath, exists)
    let hit = projectCache.get(projectRoot)
    if (!hit) {
      let name = projectRoot ? projectRoot.split('/').pop()! : '(root)'
      for (const manifestName of ['project.json', 'package.json']) {
        try {
          const j = JSON.parse(fs.readFileSync(path.join(options.root, projectRoot, manifestName), 'utf8'))
          if (typeof j.name === 'string' && j.name) {
            name = j.name
            break
          }
        } catch {
          // next
        }
      }
      hit = { name, root: projectRoot }
      projectCache.set(projectRoot, hit)
    }
    return hit
  }
  const folderOf = (filePath: string, projectRoot: string) => {
    const folders = (projectRoot ? filePath.slice(projectRoot.length + 1) : filePath).split('/').slice(0, -1)
    while (folders.length > 1 && /^(src|lib|app|main|ts)$/.test(folders[0])) folders.shift()
    return folders.length ? folders[0] : ''
  }
  const byPath = new Map(options.model.files.map((file) => [file.path, file]))
  const ruleHits = new Map<string, number>()
  const hit = (id: string) => ruleHits.set(id, (ruleHits.get(id) ?? 0) + 1)
  for (const file of files) {
    const project = projectOf(file.p)
    file.proj = project.name
    file.pr = project.root
    file.g = folderOf(file.p, project.root)
    const placed = classify(
      {
        path: file.p,
        project: project.name,
        root: project.root,
        content: () => (exists(path.join(options.root, file.p)) ? fs.readFileSync(path.join(options.root, file.p), 'utf8') : null)
      },
      layout
    )
    file.layer = file.test || isTestPath(file.p) ? 'tests' : (LAYER_OF[placed.column] ?? 'other')
    file.why = placed.why
    const modelFile = byPath.get(file.p)
    if (modelFile) file.st = modelFile.status
    const fileRule = rules.transparent.find((rule) => rule.re.path?.test(file.p))
    if (fileRule) {
      file.t = fileRule.id
      hit(fileRule.id)
    }
  }
  // ----- the diff per function -----
  const diffs: Record<number, string> = {}
  const fileNodes = new Map<number, number[]>()
  nodes.forEach((node, i) => node.f >= 0 && fileNodes.set(node.f, [...(fileNodes.get(node.f) ?? []), i]))
  const fileIndexByPath = new Map(files.map((file, i) => [file.p, i]))
  const rendered = (lines: { line: DiffLine }[]) =>
    lines
      .map(({ line }) => `${line[0] === ' ' ? ' ' : line[0]}${line[3]}`)
      .join('\n')
      .slice(0, 8000)
  // the base version's functions of a changed file (by class + name), parsed once
  const ts = options.ts
  /** A function of the base version: its class (or ''), name, AST node and source. */
  type BaseFunction = { className: string; name: string; node: any; sourceFile: any; text: string }
  const baseCache = new Map<string, { names: Set<string>; found: BaseFunction[] } | null>()
  const baseFunctions = (modelFile: ModelFile) => {
    if (!ts || !options.git || !modelFile.oldPath || modelFile.status === 'added' || !/\.[cm]?tsx?$/.test(modelFile.oldPath)) return null
    if (baseCache.has(modelFile.path)) return baseCache.get(modelFile.path)!
    let text: string
    try {
      text = options.git(['show', `${options.model.refs.mergeBase || options.model.refs.base}:${modelFile.oldPath}`])
    } catch {
      baseCache.set(modelFile.path, null)
      return null
    }
    const sourceFile = ts.createSourceFile(modelFile.oldPath, text, ts.ScriptTarget.Latest, true)
    const found: BaseFunction[] = []
    const isFunctionInit = (initializer: any) => initializer && (ts.isArrowFunction(initializer) || ts.isFunctionExpression(initializer))
    for (const statement of sourceFile.statements) {
      if (ts.isFunctionDeclaration(statement) && statement.body && statement.name)
        found.push({ className: '', name: statement.name.text, node: statement, sourceFile, text })
      else if (ts.isClassDeclaration(statement) && statement.name) {
        for (const member of statement.members)
          if (
            (ts.isMethodDeclaration(member) ||
              ts.isConstructorDeclaration(member) ||
              ts.isGetAccessorDeclaration(member) ||
              ts.isSetAccessorDeclaration(member)) &&
            member.body
          )
            found.push({
              className: statement.name.text,
              name: ts.isConstructorDeclaration(member)
                ? 'constructor'
                : ts.isGetAccessorDeclaration(member)
                  ? `get ${member.name.getText(sourceFile)}`
                  : ts.isSetAccessorDeclaration(member)
                    ? `set ${member.name.getText(sourceFile)}`
                    : member.name.getText(sourceFile),
              node: member,
              sourceFile,
              text
            })
      } else if (ts.isVariableStatement(statement))
        for (const declaration of statement.declarationList.declarations)
          if (ts.isIdentifier(declaration.name) && (isFunctionInit(declaration.initializer) || declaration.initializer))
            found.push({ className: '', name: declaration.name.text, node: declaration, sourceFile, text })
    }
    const baseInfo = {
      names: new Set(found.map((baseFunction) => `${baseFunction.className}.${baseFunction.name}`)),
      found: found.filter((baseFunction) => baseFunction.node.body || isFunctionInit(baseFunction.node.initializer))
    }
    baseCache.set(modelFile.path, baseInfo)
    return baseInfo
  }
  const isComment = (line: string) => /^\s*(\/\/|\/\*|\*|\*\/)/.test(line) || !line.trim()
  for (const modelFile of options.model.files) {
    const fileIndex = fileIndexByPath.get(modelFile.path)
    if (fileIndex === undefined || modelFile.status === 'deleted' || !modelFile.hunks?.length) continue
    const ids = (fileNodes.get(fileIndex) ?? []).filter((i) => nodes[i].k !== 'module' && nodes[i].k !== 'ctor-implicit')
    const base = modelFile.status === 'added' ? null : baseFunctions(modelFile)
    for (const id of ids) {
      const node = nodes[id]
      const lines = linesIn(modelFile, node.l, node.e)
      const changed = lines.filter((entry) => entry.line[0] === '+' || entry.line[0] === '-')
      if (!changed.length) continue
      const isNew =
        modelFile.status === 'added' ||
        (base
          ? !base.names.has(`${node.c}.${node.n}`)
          : changed.length >= node.e - node.l + 1 && !changed.some((entry) => entry.line[0] === '-'))
      node.d = isNew ? 'added' : 'changed'
      // change kinds of the blocks it overlaps (core/tags.ts); a tag about another symbol is not its own
      const tags = new Set<string>()
      const isOwnSymbol = (symbolName?: string) =>
        !symbolName ||
        symbolName === node.n ||
        symbolName === node.c ||
        symbolName === `${node.c}.${node.n}` ||
        symbolName.endsWith(`.${node.n}`)
      for (const block of modelFile.tags?.blocks ?? [])
        if (changed.some((entry) => entry.h === block.h && entry.i >= block.from && entry.i <= block.to))
          for (const tag of block.tags) if (isOwnSymbol(tag.symbol)) tags.add(tag.tag)
      if (!tags.size) {
        const addedText = changed.filter((entry) => entry.line[0] === '+').map((entry) => entry.line[3])
        const removedText = changed.filter((entry) => entry.line[0] === '-').map((entry) => entry.line[3])
        const squash = (lines: string[]) => lines.join('').replace(/\s+/g, '').replace(/[,;]/g, '')
        tags.add(
          [...addedText, ...removedText].every(isComment) ? 'comments' : squash(addedText) === squash(removedText) ? 'formatting' : 'logic'
        )
      }
      node.tg = [...tags]
      diffs[id] = rendered(lines)
      // where a comment on it goes: the first hunk with a change, its first..last changed line
      const firstHunk = changed[0].h
      const inFirstHunk = changed.filter((entry) => entry.h === firstHunk)
      node.cm = { h: firstHunk, a: inFirstHunk[0].i, b: inFirstHunk[inFirstHunk.length - 1].i }
    }
  }
  // ----- deleted functions: in the base, gone at the head (by class + name) -----
  let deleted = 0
  for (const modelFile of options.model.files) {
    if (!['changed', 'deleted', 'renamed'].includes(modelFile.status) || !modelFile.oldPath) continue
    const inScope =
      fileIndexByPath.has(modelFile.path) ||
      options.scope.projectRoots.some((projectRoot) => !projectRoot || modelFile.oldPath!.startsWith(projectRoot + '/'))
    const base = inScope ? baseFunctions(modelFile) : null
    if (!base) continue
    const existingIndex = fileIndexByPath.get(modelFile.path)
    const have = new Set(
      (existingIndex !== undefined ? (fileNodes.get(existingIndex) ?? []) : []).map((i) => `${nodes[i].c}.${nodes[i].n}`)
    )
    for (const baseFunction of base.found) {
      if (modelFile.status !== 'deleted' && have.has(`${baseFunction.className}.${baseFunction.name}`)) continue
      let fileIndex = existingIndex
      if (fileIndex === undefined) {
        const project = projectOf(modelFile.path)
        fileIndex = files.length
        files.push({
          p: modelFile.path,
          test: isTestPath(modelFile.path) ? 1 : 0,
          proj: project.name,
          pr: project.root,
          g: folderOf(modelFile.path, project.root),
          layer: isTestPath(modelFile.path) ? 'tests' : (LAYER_OF[modelFile.category] ?? 'other'),
          why: modelFile.rule,
          st: modelFile.status
        })
        fileIndexByPath.set(modelFile.path, fileIndex)
      }
      const startLine = baseFunction.sourceFile.getLineAndCharacterOfPosition(baseFunction.node.getStart(baseFunction.sourceFile)).line + 1
      const endLine = baseFunction.sourceFile.getLineAndCharacterOfPosition(baseFunction.node.end).line + 1
      const id = nodes.length
      const body = baseFunction.node.body ?? baseFunction.node.initializer?.body
      const sig = baseFunction.text
        .slice(baseFunction.node.getStart(baseFunction.sourceFile), body ? body.getStart(baseFunction.sourceFile) : baseFunction.node.end)
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 400)
      nodes.push({
        n: baseFunction.name,
        c: baseFunction.className,
        k: 'deleted',
        f: fileIndex,
        l: startLine,
        e: endLine,
        x: 0,
        sig,
        d: 'deleted',
        tg: ['logic'],
        old: 1
      })
      diffs[id] = baseFunction.node
        .getText(baseFunction.sourceFile)
        .split('\n')
        .map((line: string) => '-' + line)
        .join('\n')
        .slice(0, 8000)
      deleted++
    }
  }
  // ----- transparency of functions and externals -----
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i]
    if (node.k === 'external') {
      const packageRule = rules.transparent.find((rule) => rule.re.pkg?.test(node.pkg ?? node.n))
      if (packageRule) {
        node.t = packageRule.id
        hit(packageRule.id)
      }
      continue
    }
    if (files[node.f]?.t) {
      node.t = files[node.f].t
      continue
    }
    const full = node.c ? `${node.c}.${node.n}` : node.n
    const functionRule = rules.transparent.find((rule) => rule.re.fn?.test(full))
    if (functionRule) {
      node.t = functionRule.id
      hit(functionRule.id)
    }
  }
  for (const node of nodes) delete node.bl
  const changedCounts = { added: 0, changed: 0, deleted: 0 }
  for (const node of nodes) if (node.d) changedCounts[node.d as 'added'] += 1
  return {
    ...raw,
    files,
    nodes,
    layers: FLOW_LAYERS,
    diffs,
    rules: rules.transparent.map((rule) => ({ id: rule.id, why: rule.why, n: ruleHits.get(rule.id) ?? 0 })).filter((rule) => rule.n > 0),
    meta: {
      ...raw.meta,
      scope: options.scope,
      changed: changedCounts,
      deletedNodes: deleted,
      warnings: rules.warnings,
      mr: options.model.mr ? { iid: options.model.mr.iid, provider: options.model.mr.provider ?? 'gitlab' } : null,
      refs: options.model.refs
    }
  }
}

export { globToRegExp as globToRe }
