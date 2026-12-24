// @ts-nocheck -- plain JavaScript so it runs in a worker thread without a TypeScript loader.
// Flow graph builder (alpha): functions as nodes, resolved calls as edges, from a ts.Program and its
// type checker. Edge kinds: direct, via DI (constructor / property injection, a class handed to a
// container), via interface (implementers, DI registrations), callback (a function passed as an
// argument) and external (a package outside the repository). Read-only: it reads the checkout, and
// the files that differ from the reviewed head SHA come from `git cat-file` at that SHA, so the
// graph is the head's even when the checkout is elsewhere. No network.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'

export const FLOW_GRAPH_VERSION = 1
export const EDGE_KINDS = ['direct', 'di', 'interface', 'callback', 'external']

export class FlowStop extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Folder or glob (`**`, `*`) to a regex on repo-relative paths. A plain folder matches below it. */
export function globToRe(g) {
  const s = String(g).trim().replace(/^\.\//, '').replace(/\/+$/, '')
  const body = s
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/?/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    .replace(/\u0000/g, '.*')
  return new RegExp('^' + body + (s.includes('*') ? '$' : '(/|$)'))
}
export const isTestPath = (p) =>
  /\.(spec|test|e2e-spec|int-spec|cy)\.[cm]?[tj]sx?$|(^|\/)(__mocks__|__tests__|__fixtures__|test|tests|mocks|test-utils|e2e)\//.test(p)
const isBare = (spec) => !!spec && !spec.startsWith('.') && !spec.startsWith('/') && !/^[a-z]:/i.test(spec)
const pkgOfSpec = (spec) => {
  const parts = spec.split('/')
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
}

// ---------- reading the head: the checkout plus the files that differ from the head SHA ----------

/** Files at `head` for these repo paths, in one `git cat-file --batch` call. */
export function readAtHead(git, root, head, paths) {
  const out = new Map()
  if (!paths.length) return out
  const input = paths.map((p) => `${head}:${p}`).join('\n') + '\n'
  const buf = execFileSync(git, ['-c', 'core.quotepath=off', 'cat-file', '--batch'], {
    cwd: root,
    input,
    maxBuffer: 1 << 30,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let pos = 0
  for (const p of paths) {
    const nl = buf.indexOf(10, pos)
    if (nl < 0) break
    const header = buf.subarray(pos, nl).toString('utf8')
    pos = nl + 1
    const m = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header)
    if (!m) continue // "<obj> missing"
    const size = Number(m[2])
    if (m[1] === 'blob') out.set(p, buf.subarray(pos, pos + size).toString('utf8'))
    pos += size + 1
  }
  return out
}

/**
 * A view of the repository at `head`: the checkout's files, except those `git diff --name-status`
 * against the head lists (`overlay`), which come from Git (or do not exist at the head).
 */
export function headView(root, overlay, readHead) {
  const rel = (f) => path.relative(root, f).split(path.sep).join('/')
  const gone = new Set(overlay.gone ?? [])
  const fromGit = readHead([...(overlay.changed ?? []), ...(overlay.added ?? [])])
  const added = new Set(overlay.added ?? [])
  return {
    count: gone.size + fromGit.size,
    readFile: (f, base) => {
      const r = rel(f)
      if (r.startsWith('..')) return base(f)
      if (gone.has(r)) return undefined
      if (fromGit.has(r)) return fromGit.get(r)
      return base(f)
    },
    fileExists: (f, base) => {
      const r = rel(f)
      if (r.startsWith('..')) return base(f)
      if (gone.has(r)) return false
      if (fromGit.has(r)) return true
      return base(f)
    },
    /** Files that exist only at the head (not in the checkout), under a folder. */
    addedUnder: (dir) => {
      const d = rel(dir)
      return [...added].filter((p) => fromGit.has(p) && (d === '' || p.startsWith(d + '/'))).map((p) => path.join(root, p))
    },
    isGone: (f) => gone.has(rel(f))
  }
}

// ---------- which tsconfig files, which root files ----------

const TSCONFIG_PREF = ['tsconfig.app.json', 'tsconfig.lib.json', 'tsconfig.build.json', 'tsconfig.json']
/** The tsconfig files for a project folder: its app / lib config (else the nearest tsconfig.json up
 *  the tree) and, with tests, its spec config. */
export function tsconfigsFor(root, dir, exists, tests) {
  const out = []
  let d = dir
  for (;;) {
    // at the repository root an Nx-style tsconfig.base.json counts too (its paths, every file under it)
    const names = d ? TSCONFIG_PREF : [...TSCONFIG_PREF, 'tsconfig.base.json']
    const here = names.map((n) => (d ? `${d}/${n}` : n)).filter((p) => exists(path.join(root, p)))
    if (here.length) {
      out.push(here[0])
      const spec = d ? `${d}/tsconfig.spec.json` : 'tsconfig.spec.json'
      if (tests && exists(path.join(root, spec))) out.push(spec)
      return out
    }
    if (!d) return out
    d = d.includes('/') ? d.slice(0, d.lastIndexOf('/')) : ''
  }
}

function parseConfigs(ts, root, configs, view, deadline) {
  const rootNames = new Set()
  let options = null
  const used = []
  const problems = []
  const sys = {
    ...ts.sys,
    readFile: (f) => view.readFile(f, ts.sys.readFile),
    fileExists: (f) => view.fileExists(f, ts.sys.fileExists),
    readDirectory: (dir, ext, exc, inc, depth) => [
      ...ts.sys.readDirectory(dir, ext, exc, inc, depth).filter((f) => !view.isGone(f)),
      ...view.addedUnder(dir).filter((f) => !ext || ext.some((e) => f.endsWith(e)))
    ],
    onUnRecoverableConfigFileDiagnostic: (dg) => problems.push(ts.flattenDiagnosticMessageText(dg.messageText, '\n'))
  }
  const seen = new Set()
  const visit = (cfg, depth) => {
    if (seen.has(cfg) || depth > 4) return
    seen.add(cfg)
    checkDeadline(deadline)
    let parsed
    try {
      parsed = ts.getParsedCommandLineOfConfigFile(path.join(root, cfg), {}, sys)
    } catch (e) {
      problems.push(`${cfg}: ${e.message}`)
      return
    }
    if (!parsed) return
    used.push(cfg)
    for (const f of parsed.fileNames) if (/\.[cm]?tsx?$/.test(f) && !f.endsWith('.d.ts')) rootNames.add(f)
    if (!options && parsed.fileNames.length) options = parsed.options
    // a solution-style config (files: [], references: [...]): its references
    for (const r of parsed.projectReferences ?? []) {
      const p = path
        .relative(root, r.path.endsWith('.json') ? r.path : path.join(r.path, 'tsconfig.json'))
        .split(path.sep)
        .join('/')
      if (!p.startsWith('..')) visit(p, depth + 1)
    }
  }
  for (const c of configs) visit(c, 0)
  return { rootNames: [...rootNames], options: options ?? { allowJs: false }, used, problems }
}

function checkDeadline(deadline) {
  if (deadline && Date.now() > deadline) throw new FlowStop('timeout', 'time limit reached')
}

// ---------- the graph ----------

/**
 * Builds the call graph.
 * @param ts the TypeScript module
 * @param o { root, projectRoots: string[] (repo-relative folders, '' = repo root), include: string[], exclude: string[],
 *            tests: boolean, overlay?: { changed, added, gone }, readHead?: (paths) => Map, deadline?: number,
 *            progress?: (stage, detail) => void, maxFiles?: number }
 */
export function buildFlowGraph(ts, o) {
  const root = path.resolve(o.root)
  const T = {}
  let t0 = Date.now()
  const lap = (k) => {
    T[k] = Date.now() - t0
    t0 = Date.now()
  }
  const progress = o.progress ?? (() => {})
  const deadline = o.deadline ?? 0
  const view = headView(root, o.overlay ?? {}, o.readHead ?? (() => new Map()))
  const rel = (f) => path.relative(root, f).split(path.sep).join('/')
  const exists = (f) => view.fileExists(f, (x) => fs.existsSync(x))

  // ----- program -----
  progress('Reading the tsconfig files')
  const configs = [...new Set(o.projectRoots.flatMap((d) => tsconfigsFor(root, d, exists, o.tests)))]
  if (!configs.length) throw new FlowStop('no_tsconfig', `No tsconfig.json found for ${o.projectRoots.join(', ') || 'the repository'}.`)
  const cfg = parseConfigs(ts, root, configs, view, deadline)
  const includeRe = (o.include ?? []).map(globToRe)
  const excludeRe = (o.exclude ?? []).map(globToRe)
  const projRe = o.projectRoots.map((d) => (d ? globToRe(d) : /^/))
  const inRoots = (p) => (includeRe.length ? includeRe : projRe).some((r) => r.test(p))
  const excluded = (p) => excludeRe.some((r) => r.test(p)) || (!o.tests && isTestPath(p))
  // only the scope's own files are roots; the imports they need come in through the program
  const rootNames = cfg.rootNames.filter((f) => {
    const p = rel(f)
    return !p.startsWith('..') && inRoots(p) && !excluded(p)
  })
  if (!rootNames.length)
    throw new FlowStop(
      'empty_scope',
      `No TypeScript files in the Flow scope (${(includeRe.length ? o.include : o.projectRoots).join(', ') || 'repository root'}).`
    )
  if (o.maxFiles && rootNames.length > o.maxFiles)
    throw new FlowStop(
      'too_big',
      `The Flow scope has ${rootNames.length} files (limit ${o.maxFiles}). Narrow it in Settings → Spyhop → Flow scope.`
    )
  progress(
    'Building the TypeScript program',
    `${rootNames.length} files, ${cfg.used.length} tsconfig file${cfg.used.length === 1 ? '' : 's'}`
  )
  const options = {
    ...cfg.options,
    noEmit: true,
    composite: false,
    declaration: false,
    declarationMap: false,
    sourceMap: false,
    incremental: false,
    tsBuildInfoFile: undefined,
    skipLibCheck: true
  }
  const host = ts.createCompilerHost(options, true)
  const baseRead = host.readFile.bind(host)
  const baseExists = host.fileExists.bind(host)
  host.readFile = (f) => view.readFile(f, baseRead)
  host.fileExists = (f) => view.fileExists(f, baseExists)
  const baseGet = host.getSourceFile.bind(host)
  host.getSourceFile = (f, lang, onError, create) => {
    const r = rel(f)
    if (!r.startsWith('..') && !r.includes('node_modules/')) {
      const text = host.readFile(f)
      return text === undefined ? undefined : ts.createSourceFile(f, text, lang, true)
    }
    return baseGet(f, lang, onError, create)
  }
  // no project references: they would redirect lib imports to built .d.ts files; we want sources
  const program = ts.createProgram({ rootNames, options, host })
  checkDeadline(deadline)
  const checker = program.getTypeChecker()
  lap('program')

  // ----- scope: the roots plus every repo file they import (transitively) -----
  progress('Finding the scope', `${program.getSourceFiles().length} files in the program`)
  const repoFile = (sf) => !sf.isDeclarationFile && !sf.fileName.includes('/node_modules/') && !rel(sf.fileName).startsWith('..')
  const byName = new Map(program.getSourceFiles().map((sf) => [path.resolve(sf.fileName), sf]))
  const resCache = ts.createModuleResolutionCache(root, (x) => x, options)
  const resolve = (spec, from) => {
    try {
      return ts.resolveModuleName(spec, from, options, host, resCache).resolvedModule?.resolvedFileName ?? null
    } catch {
      return null
    }
  }
  const specsOf = (sf) => {
    const out = []
    for (const st of sf.statements) {
      if ((ts.isImportDeclaration(st) || ts.isExportDeclaration(st)) && st.moduleSpecifier && ts.isStringLiteral(st.moduleSpecifier))
        out.push(st.moduleSpecifier.text)
      else if (
        ts.isImportEqualsDeclaration(st) &&
        ts.isExternalModuleReference(st.moduleReference) &&
        ts.isStringLiteral(st.moduleReference.expression)
      )
        out.push(st.moduleReference.expression.text)
    }
    return out
  }
  const scopedSet = new Set()
  const queue = rootNames.map((f) => path.resolve(f))
  while (queue.length) {
    const f = queue.pop()
    if (scopedSet.has(f)) continue
    const sf = byName.get(f)
    if (!sf || !repoFile(sf) || excluded(rel(f))) continue
    scopedSet.add(f)
    for (const spec of specsOf(sf)) {
      const r = resolve(spec, f)
      if (r && !r.includes('/node_modules/') && !r.endsWith('.d.ts')) queue.push(path.resolve(r))
    }
    if (scopedSet.size % 200 === 0) checkDeadline(deadline)
  }
  const scoped = program.getSourceFiles().filter((sf) => scopedSet.has(path.resolve(sf.fileName)))
  lap('scope')

  // ----- files and nodes -----
  const files = []
  const fileIdx = new Map()
  const fileId = (abs) => {
    const k = path.resolve(abs)
    let i = fileIdx.get(k)
    if (i !== undefined) return i
    const p = rel(k)
    i = files.length
    files.push({ p, test: isTestPath(p) ? 1 : 0, ...(inRoots(p) ? { root: 1 } : {}) })
    fileIdx.set(k, i)
    return i
  }
  const nodes = []
  const declToNode = new Map()
  const classCtor = new Map()
  const classDecls = []
  const moduleNode = new Map()
  const unwrap = (e) => {
    while (
      e &&
      (ts.isParenthesizedExpression(e) ||
        ts.isAsExpression(e) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(e)) ||
        ts.isTypeAssertionExpression(e) ||
        ts.isNonNullExpression(e))
    )
      e = e.expression
    return e
  }
  const isFn = (e) => !!e && (ts.isArrowFunction(e) || ts.isFunctionExpression(e))
  const hasExport = (n) => !!(ts.getCombinedModifierFlags(n) & ts.ModifierFlags.Export)
  const lineOf = (sf, pos) => sf.getLineAndCharacterOfPosition(pos).line + 1
  const sigText = (sf, node, body) => {
    const mods = node.modifiers ?? []
    const start = mods.filter((m) => !ts.isDecorator(m))[0]?.getStart(sf) ?? node.getStart(sf)
    const after = mods.filter(ts.isDecorator).reduce((a, d) => Math.max(a, d.end), start)
    let s = sf.text.slice(Math.max(start, after), body ? body.getStart(sf) : node.end)
    s = s
      .replace(/\s+/g, ' ')
      .replace(/\s*=>\s*$/, ' =>')
      .trim()
    return s.length > 400 ? s.slice(0, 400) + '…' : s
  }
  const addNode = (sf, decl, extra) => {
    const { body, sigNode, ...rest } = extra
    const id = nodes.length
    nodes.push({
      ...rest,
      f: fileId(sf.fileName),
      l: lineOf(sf, decl.getStart(sf)),
      e: lineOf(sf, decl.end),
      sig: sigText(sf, sigNode ?? decl, body),
      ...(body ? { bl: lineOf(sf, body.getStart(sf)) } : {})
    })
    declToNode.set(decl, id)
    return id
  }
  const HANDLER_NAME = /^(handler|main|[a-z]\w*Handler)$/
  progress('Finding functions', `${scoped.length} files`)
  let fileNo = 0
  for (const sf of scoped) {
    if (++fileNo % 100 === 0) checkDeadline(deadline)
    const isTest = isTestPath(rel(sf.fileName))
    const visitClass = (cls) => {
      classDecls.push(cls)
      const cname = cls.name?.text ?? '(anonymous class)'
      const exp = hasExport(cls) ? 1 : 0
      let ctor
      for (const m of cls.members) {
        if (ts.isConstructorDeclaration(m) && m.body) ctor = addNode(sf, m, { n: 'constructor', c: cname, k: 'ctor', x: exp, body: m.body })
        else if ((ts.isMethodDeclaration(m) || ts.isGetAccessorDeclaration(m) || ts.isSetAccessorDeclaration(m)) && m.body) {
          const nm = m.name.getText(sf)
          const priv = ts.getCombinedModifierFlags(m) & ts.ModifierFlags.Private || ts.isPrivateIdentifier(m.name)
          addNode(sf, m, {
            n: ts.isGetAccessorDeclaration(m) ? `get ${nm}` : ts.isSetAccessorDeclaration(m) ? `set ${nm}` : nm,
            c: cname,
            k: ts.isMethodDeclaration(m) ? 'method' : 'accessor',
            x: exp && !priv ? 1 : 0,
            body: m.body
          })
        } else if (ts.isPropertyDeclaration(m) && m.initializer && isFn(unwrap(m.initializer))) {
          const fn = unwrap(m.initializer)
          const id = addNode(sf, m, { n: m.name.getText(sf), c: cname, k: 'field-fn', x: exp, body: fn.body, sigNode: m })
          declToNode.set(fn, id)
        }
      }
      if (ctor === undefined) {
        // an implicit constructor, so `new X()` and DI have a target
        ctor = nodes.length
        const l = lineOf(sf, cls.getStart(sf))
        nodes.push({
          n: 'constructor',
          c: cname,
          k: 'ctor-implicit',
          f: fileId(sf.fileName),
          l,
          e: l,
          x: exp,
          sig: `(implicit) new ${cname}()`
        })
      }
      classCtor.set(cls, ctor)
    }
    const visitTop = (st) => {
      if (ts.isFunctionDeclaration(st) && st.body) {
        const id = addNode(sf, st, { n: st.name?.text ?? 'default', c: '', k: 'function', x: hasExport(st) ? 1 : 0, body: st.body })
        if (hasExport(st) && st.name && /^(handler|main)$/.test(st.name.text)) nodes[id].en = 'entry'
      } else if (ts.isClassDeclaration(st)) visitClass(st)
      else if (ts.isVariableStatement(st)) {
        const exp = hasExport(st) ? 1 : 0
        for (const d of st.declarationList.declarations) {
          if (!ts.isIdentifier(d.name) || !d.initializer) continue
          const init = unwrap(d.initializer)
          if (isFn(init)) {
            const id = addNode(sf, d, { n: d.name.text, c: '', k: 'arrow', x: exp, body: init.body, sigNode: d })
            declToNode.set(init, id)
            if (exp && /^(handler|main)$/.test(d.name.text)) nodes[id].en = 'entry'
          } else if (ts.isClassExpression(init)) visitClass(init)
          else if (ts.isCallExpression(init) && HANDLER_NAME.test(d.name.text) && exp) {
            const id = addNode(sf, d, { n: d.name.text, c: '', k: 'handler', x: 1, sigNode: d })
            nodes[id].en = 'entry'
          } else if (ts.isObjectLiteralExpression(init)) {
            for (const p of init.properties) {
              if (ts.isMethodDeclaration(p) && p.body)
                addNode(sf, p, { n: `${d.name.text}.${p.name.getText(sf)}`, c: '', k: 'method', x: exp, body: p.body })
              else if (ts.isPropertyAssignment(p) && isFn(unwrap(p.initializer))) {
                const fn = unwrap(p.initializer)
                const id = addNode(sf, p, { n: `${d.name.text}.${p.name.getText(sf)}`, c: '', k: 'arrow', x: exp, body: fn.body })
                declToNode.set(fn, id)
              }
            }
          }
        }
      } else if (ts.isExportAssignment(st) && isFn(unwrap(st.expression))) {
        const fn = unwrap(st.expression)
        const id = addNode(sf, st, { n: 'default', c: '', k: 'arrow', x: 1, body: fn.body })
        declToNode.set(fn, id)
      }
    }
    sf.statements.forEach(visitTop)
    // tests: it('…', fn) / test('…', fn) blocks, so the graph shows what each test calls
    if (isTest) {
      const walkT = (n, suite) => {
        if (ts.isCallExpression(n) && ts.isIdentifier(n.expression) && n.arguments.length >= 2) {
          const callee = n.expression.text
          const a0 = n.arguments[0]
          const title = ts.isStringLiteralLike(a0) ? a0.text : a0.getText(sf).slice(0, 60)
          const fn = unwrap(n.arguments[1])
          if (/^(describe|suite)$/.test(callee)) {
            ts.forEachChild(n, (c) => walkT(c, suite ? `${suite} › ${title}` : title))
            return
          }
          if (/^(it|test)$/.test(callee) && isFn(fn)) {
            const id = addNode(sf, n, { n: title, c: suite.slice(0, 80), k: 'test', x: 0, body: fn.body })
            declToNode.set(fn, id)
            return
          }
        }
        ts.forEachChild(n, (c) => walkT(c, suite))
      }
      walkT(sf, '')
    }
  }
  const entryKind = (p, n) => {
    const s = `${p}/${n}`
    return /kafka/i.test(s)
      ? 'kafka'
      : /sqs|queue/i.test(s)
        ? 'queue'
        : /sched|cron/i.test(s)
          ? 'schedule'
          : /(dynamodb|db-?event|stream)/i.test(s)
            ? 'stream'
            : /\/(api|http|routes?|controllers?|handlers?)\//i.test(s)
              ? 'http'
              : 'entry'
  }
  for (const nd of nodes) if (nd.en) nd.en = entryKind(files[nd.f].p, nd.n)
  lap('nodes')

  // ----- infra files that import an entry module (CDK / serverless) -----
  const entryFiles = new Map()
  nodes.forEach((nd, i) => nd.en && entryFiles.set(files[nd.f].p, [...(entryFiles.get(files[nd.f].p) ?? []), i]))
  for (const sf of scoped) {
    const p = rel(sf.fileName)
    if (!/(^|\/)(infra|stacks?|cdk|deploy)\/|serverless|\.stack\.ts$/.test(p)) continue
    for (const spec of specsOf(sf)) {
      const r = resolve(spec, sf.fileName)
      if (!r) continue
      for (const i of entryFiles.get(rel(r)) ?? []) if (!(nodes[i].cdk ??= []).includes(p)) nodes[i].cdk.push(p)
    }
  }

  // ----- DI registrations: register(Token, { useClass: X }), registerSingleton(Token, X), bind(Token).to(X), { provide: Token, useClass: X } -----
  const symOf = (e) => {
    if (!e) return undefined
    let s
    try {
      s = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(e) ? e.name : e)
    } catch {
      return undefined
    }
    if (s && s.flags & ts.SymbolFlags.Alias) {
      try {
        s = checker.getAliasedSymbol(s)
      } catch {
        // keep the alias
      }
    }
    return s
  }
  const classOfExpr = (e) => {
    const s = symOf(unwrap(e))
    const d = s?.valueDeclaration ?? s?.declarations?.[0]
    return d && (ts.isClassDeclaration(d) || ts.isClassExpression(d)) ? d : undefined
  }
  const diBySym = new Map()
  let diCount = 0
  const register = (tokExpr, info) => {
    const tok = symOf(unwrap(tokExpr))
    if (!tok) return
    diBySym.set(tok, info)
    diCount++
  }
  for (const sf of scoped) {
    const walk = (n) => {
      if (ts.isCallExpression(n) && ts.isPropertyAccessExpression(n.expression)) {
        const m = n.expression.name.text
        const a1 = n.arguments[1] && unwrap(n.arguments[1])
        if (/^(register|registerSingleton|registerType|registerScoped)$/.test(m) && n.arguments.length >= 1) {
          if (m !== 'register' && a1) register(n.arguments[0], { cls: classOfExpr(a1), how: 'class' })
          else if (a1 && ts.isObjectLiteralExpression(a1)) {
            for (const p of a1.properties) {
              if (!ts.isPropertyAssignment(p)) continue
              const k = p.name.getText(sf)
              if (k === 'useClass' || k === 'useToken') register(n.arguments[0], { cls: classOfExpr(p.initializer), how: k })
              else if (k === 'useFactory' || k === 'useValue') register(n.arguments[0], { how: k })
            }
          } else if (a1 && ts.isIdentifier(a1)) register(n.arguments[0], { cls: classOfExpr(a1), how: 'class' })
        } else if (/^to$/.test(m) && n.arguments[0] && ts.isCallExpression(n.expression.expression)) {
          // inversify: container.bind(Token).to(X)
          let b = n.expression.expression
          while (ts.isCallExpression(b) && ts.isPropertyAccessExpression(b.expression) && b.expression.name.text !== 'bind')
            b = b.expression.expression
          if (ts.isCallExpression(b) && ts.isPropertyAccessExpression(b.expression) && b.expression.name.text === 'bind' && b.arguments[0])
            register(b.arguments[0], { cls: classOfExpr(n.arguments[0]), how: 'class' })
        }
      } else if (ts.isObjectLiteralExpression(n)) {
        // NestJS-style provider: { provide: Token, useClass: X }
        const props = new Map()
        for (const p of n.properties)
          if (ts.isPropertyAssignment(p) && (ts.isIdentifier(p.name) || ts.isStringLiteral(p.name))) props.set(p.name.text, p.initializer)
        if (props.has('provide') && props.has('useClass'))
          register(props.get('provide'), { cls: classOfExpr(props.get('useClass')), how: 'useClass' })
      }
      ts.forEachChild(n, walk)
    }
    walk(sf)
  }

  // ----- interface implementers (also through abstract base classes) -----
  const implementers = new Map()
  for (const cls of classDecls) {
    for (const h of cls.heritageClauses ?? []) {
      for (const t of h.types) {
        const s = symOf(t.expression)
        if (s) implementers.set(s, [...(implementers.get(s) ?? []), cls])
      }
    }
  }
  const memberOf = (cls, name, depth = 0) => {
    if (!cls || depth > 8) return undefined
    for (const m of cls.members) if (m.name && m.name.getText() === name && declToNode.has(m)) return declToNode.get(m)
    const ext = cls.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]
    const base = ext && classOfExpr(ext.expression)
    return base ? memberOf(base, name, depth + 1) : undefined
  }
  const allImplementers = (s, seen = new Set()) => {
    if (seen.has(s)) return []
    seen.add(s)
    const out = []
    for (const c of implementers.get(s) ?? []) {
      out.push(c)
      const cs = c.name ? symOf(c.name) : undefined
      if (cs) out.push(...allImplementers(cs, seen))
    }
    return out
  }

  // ----- edges -----
  const edgeMap = new Map()
  const extNode = new Map()
  const external = (pkg) => {
    let i = extNode.get(pkg)
    if (i === undefined) {
      i = nodes.length
      nodes.push({ n: pkg, c: '', k: 'external', f: -1, l: 0, e: 0, x: 1, sig: `external package ${pkg}`, pkg })
      extNode.set(pkg, i)
    }
    return i
  }
  const addEdge = (a, b, k) => {
    if (a === b || a === undefined || b === undefined) return
    const kk = EDGE_KINDS.indexOf(k)
    const key = `${a}>${b}>${kk}`
    const e = edgeMap.get(key)
    if (e) e[3]++
    else edgeMap.set(key, [a, b, kk, 1])
  }
  const unresolved = new Map()
  const miss = (why0, sf, n) => {
    const why = isTestPath(rel(sf.fileName)) ? `[in tests] ${why0}` : why0
    const u = unresolved.get(why) ?? { n: 0, ex: [] }
    u.n++
    if (u.ex.length < 4) u.ex.push(`${rel(sf.fileName)}:${lineOf(sf, n.getStart(sf))} ${n.getText(sf).replace(/\s+/g, ' ').slice(0, 90)}`)
    unresolved.set(why, u)
  }
  let builtinCalls = 0
  let topLevelCalls = 0
  let totalCalls = 0
  const pkgOf = (f) => {
    const i = f.lastIndexOf('/node_modules/')
    const parts = f.slice(i + 14).split('/')
    let p = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
    if (p.startsWith('@types/')) p = p.slice(7).replace(/^(.+)__(.+)$/, '@$1/$2')
    return p
  }
  const isLibFile = (f) => /\/typescript\/lib\/lib\.[^/]*\.d\.ts$/.test(f) || /\/@types\/node\//.test(f)
  /** The package a bare import names, for an identifier imported from it. */
  const importedPkg = (id) => {
    if (!id || !ts.isIdentifier(id)) return null
    let s
    try {
      s = checker.getSymbolAtLocation(id)
    } catch {
      return null
    }
    const d = s?.declarations?.[0]
    if (!d) return null
    const imp = ts.isImportSpecifier(d)
      ? d.parent.parent.parent
      : ts.isImportClause(d)
        ? d.parent
        : ts.isNamespaceImport(d)
          ? d.parent.parent
          : null
    const spec = imp && ts.isImportDeclaration(imp) && ts.isStringLiteral(imp.moduleSpecifier) ? imp.moduleSpecifier.text : null
    if (!spec || !isBare(spec)) return null
    const r = resolve(spec, id.getSourceFile().fileName)
    if (r && !r.includes('/node_modules/') && !rel(r).startsWith('..')) return null // a workspace package: not external
    return pkgOfSpec(spec)
  }
  /** `this.x.m()`: the package of x's declared type when x's type comes from an unresolved import. */
  const receiverPkg = (expr) => {
    let e = unwrap(expr)
    while (ts.isPropertyAccessExpression(e) && e.expression.kind !== ts.SyntaxKind.ThisKeyword) e = unwrap(e.expression)
    if (ts.isIdentifier(e)) return importedPkg(e)
    if (!ts.isPropertyAccessExpression(e)) return null
    const s = checker.getSymbolAtLocation(e.name)
    const d = s?.valueDeclaration
    const typeNode = d && (ts.isParameter(d) || ts.isPropertyDeclaration(d)) ? d.type : undefined
    if (typeNode && ts.isTypeReferenceNode(typeNode))
      return importedPkg(ts.isIdentifier(typeNode.typeName) ? typeNode.typeName : typeNode.typeName.left)
    const init = d && ts.isPropertyDeclaration(d) ? d.initializer && unwrap(d.initializer) : undefined
    if (init && ts.isNewExpression(init) && ts.isIdentifier(init.expression)) return importedPkg(init.expression)
    if (
      init &&
      ts.isCallExpression(init) &&
      ts.isIdentifier(init.expression) &&
      init.expression.text === 'inject' &&
      init.arguments[0] &&
      ts.isIdentifier(init.arguments[0])
    )
      return importedPkg(init.arguments[0])
    return null
  }
  const targetOf = (decl) => {
    const sf = decl.getSourceFile()
    const f = sf.fileName
    if (isLibFile(f)) return { builtin: true }
    if (f.includes('/node_modules/') || (sf.isDeclarationFile && rel(f).startsWith('..'))) return { ext: pkgOf(f) }
    if (!scopedSet.has(path.resolve(f)))
      return { why: isTestPath(rel(f)) ? 'declared in a test file (tests off)' : 'declared in a repo file outside the scope' }
    const d = decl
    if (declToNode.has(d)) return { id: declToNode.get(d) }
    if ((ts.isClassDeclaration(d) || ts.isClassExpression(d)) && classCtor.has(d)) return { id: classCtor.get(d) }
    if (ts.isVariableDeclaration(d) && !d.initializer)
      return { why: 'declared without a value (ambient / global, such as a test framework)' }
    if (ts.isVariableDeclaration(d) && d.initializer) {
      const init = unwrap(d.initializer)
      if (declToNode.has(init)) return { id: declToNode.get(init) }
      return { why: 'variable whose value is not a function literal (factory result, bound function…)' }
    }
    if (isFn(d) && declToNode.has(d)) return { id: declToNode.get(d) }
    if (ts.isMethodSignature(d) || ts.isPropertySignature(d) || (ts.isMethodDeclaration(d) && !d.body)) {
      const owner = d.parent
      const os = (ts.isInterfaceDeclaration(owner) || ts.isClassDeclaration(owner)) && owner.name ? symOf(owner.name) : undefined
      const name = d.name?.getText()
      const impl = os
        ? allImplementers(os)
            .map((c) => memberOf(c, name))
            .filter((x) => x !== undefined)
        : []
      if (impl.length) return { viaIface: [...new Set(impl)] }
      if (ts.isPropertySignature(d)) return { why: 'function-typed property of an object / config type (dynamic)' }
      return { why: 'interface / abstract member with no implementing class in scope' }
    }
    if (
      ts.isParameter(d) ||
      ts.isPropertyDeclaration(d) ||
      ts.isPropertyAssignment(d) ||
      ts.isBindingElement(d) ||
      ts.isShorthandPropertyAssignment(d)
    )
      return { why: 'call of a function-typed parameter / property / destructured value (dynamic)' }
    if (ts.isFunctionDeclaration(d) && !d.body) return { why: 'overload signature without a body' }
    for (let p = d.parent; p; p = p.parent) if (declToNode.has(p)) return { id: declToNode.get(p), why: 'nested' }
    return { why: `declaration kind ${ts.SyntaxKind[d.kind]} not modelled` }
  }
  /** The DI class behind `this.x` when x is injected (constructor parameter property, @inject / inject()). */
  const diInfo = (expr) => {
    if (!ts.isPropertyAccessExpression(expr) || expr.expression.kind !== ts.SyntaxKind.ThisKeyword) return { injected: false }
    const s = checker.getSymbolAtLocation(expr.name)
    const d = s?.valueDeclaration
    if (!d) return { injected: false }
    const injectedParam =
      ts.isParameter(d) && ts.isConstructorDeclaration(d.parent) && !!d.modifiers?.some((m) => m.kind !== ts.SyntaxKind.Decorator)
    const decos = ts.canHaveDecorators(d) ? (ts.getDecorators(d) ?? []) : []
    const isProp = ts.isPropertyDeclaration(d)
    const init = isProp && d.initializer ? unwrap(d.initializer) : undefined
    const injectCall =
      init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'inject' ? init : undefined
    if (!injectedParam && !(isProp && (decos.length || injectCall))) return { injected: false }
    for (const dec of decos) {
      if (
        ts.isCallExpression(dec.expression) &&
        /^(inject|Inject|injectAll|InjectAll)$/.test(dec.expression.expression.getText()) &&
        dec.expression.arguments[0]
      ) {
        const tok = symOf(dec.expression.arguments[0])
        const reg = tok && diBySym.get(tok)
        if (reg) return { injected: true, cls: reg.cls, how: reg.how }
        const asClass = classOfExpr(dec.expression.arguments[0])
        if (asClass) return { injected: true, cls: asClass, how: 'class' }
        return { injected: true, how: 'token not registered in scope' }
      }
    }
    if (injectCall && injectCall.arguments[0]) {
      const tok = symOf(injectCall.arguments[0])
      const reg = tok && diBySym.get(tok)
      if (reg) return { injected: true, cls: reg.cls, how: reg.how }
      return { injected: true, cls: classOfExpr(injectCall.arguments[0]), how: 'class' }
    }
    return { injected: true }
  }
  const resolveCallee = (callee, call) => {
    let s
    const e = unwrap(callee)
    if (ts.isIdentifier(e) || ts.isPropertyAccessExpression(e)) s = symOf(e)
    let decl = s ? (s.declarations?.find((d) => d.body) ?? s.valueDeclaration ?? s.declarations?.[0]) : undefined
    if (!decl) {
      try {
        decl = checker.getResolvedSignature(call)?.declaration
      } catch {
        decl = undefined
      }
    }
    return decl && decl.kind !== undefined ? decl : undefined
  }

  progress('Resolving calls', `${nodes.length} functions`)
  fileNo = 0
  for (const sf of scoped) {
    if (++fileNo % 50 === 0) {
      checkDeadline(deadline)
      progress('Resolving calls', `${fileNo} of ${scoped.length} files`)
    }
    const testFile = isTestPath(rel(sf.fileName))
    /** Top-level calls (container setup, route tables) belong to a per-file "(module)" node, made when needed. */
    const moduleOwner = () => {
      let id = moduleNode.get(sf)
      if (id === undefined) {
        id = nodes.length
        nodes.push({
          n: '(module)',
          c: '',
          k: 'module',
          f: fileId(sf.fileName),
          l: 1,
          e: 1,
          x: 0,
          sig: `top-level code of ${path.basename(sf.fileName)}`
        })
        moduleNode.set(sf, id)
      }
      return id
    }
    const handleCall = (call, owner0) => {
      const top = owner0 === undefined
      // at module level only calls into the scope are drawn (not schema builders and the like)
      const owner = () => (top ? moduleOwner() : owner0)
      const link = (target, kind) => {
        if (top && (testFile || kind === 'external')) return
        addEdge(owner(), target, kind)
      }
      const callee = unwrap(call.expression)
      if (ts.isNewExpression(call)) {
        const s = symOf(callee)
        const d = s?.valueDeclaration ?? s?.declarations?.[0]
        if (!d) {
          const pkg = ts.isIdentifier(callee) ? importedPkg(callee) : null
          if (pkg) link(external(pkg), 'external')
          else if (!top) miss('new of an unresolved class (any / dynamic)', sf, call)
        } else {
          const t = targetOf(d)
          if (t.builtin) builtinCalls++
          else if (t.ext) link(external(t.ext), 'external')
          else if (t.id !== undefined) link(t.id, 'direct')
          else if (!top) miss(t.why, sf, call)
        }
      } else if (call.expression.kind === ts.SyntaxKind.SuperKeyword) {
        const cls = ts.findAncestor(call, ts.isClassLike)
        const ext = cls?.heritageClauses?.find((h) => h.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]
        const s = ext && symOf(ext.expression)
        const d = s?.valueDeclaration
        const t = d ? targetOf(d) : { why: 'super() of an unresolved base class' }
        if (t.ext) link(external(t.ext), 'external')
        else if (t.id !== undefined) link(t.id, 'direct')
        else if (!t.builtin && !top) miss(t.why, sf, call)
      } else if (ts.isElementAccessExpression(callee)) {
        if (!top) miss('computed call x[key]() (dynamic)', sf, call)
      } else if (ts.isCallExpression(callee) || isFn(callee)) {
        if (!top) miss('call of a call result / IIFE (dynamic)', sf, call)
      } else {
        const decl = resolveCallee(callee, call)
        const di = ts.isPropertyAccessExpression(callee) ? diInfo(callee.expression) : { injected: false }
        if (!decl) {
          const pkg = ts.isIdentifier(callee)
            ? importedPkg(callee)
            : ts.isPropertyAccessExpression(callee)
              ? receiverPkg(callee.expression)
              : null
          if (pkg) link(external(pkg), 'external')
          else if (di.cls) {
            const m = memberOf(di.cls, callee.name?.text)
            if (m !== undefined) link(m, 'di')
            else if (!top) miss('no symbol: receiver typed any / unknown, or untyped JS', sf, call)
          } else if (!top) miss('no symbol: receiver typed any / unknown, or untyped JS', sf, call)
        } else {
          const kind = di.injected ? 'di' : 'direct'
          const t = targetOf(decl)
          if (t.ext && ts.isPropertyAccessExpression(callee)) {
            // name the receiver type's package (client.send -> the client's package, not its core)
            try {
              const rs = checker.getTypeAtLocation(callee.expression).getSymbol()
              const rf = rs?.declarations?.[0]?.getSourceFile().fileName
              if (rf && rf.includes('/node_modules/') && !isLibFile(rf)) t.ext = pkgOf(rf)
            } catch {
              // keep the declaration's package
            }
          }
          if (t.builtin) builtinCalls++
          else if (t.ext) link(external(t.ext), 'external')
          else if (t.id !== undefined) {
            if (t.why === 'nested' && !top) miss('call of a nested function (folded into its parent)', sf, call)
            link(t.id, kind)
          } else if (t.viaIface) {
            const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
            const viaDi = di.cls ? memberOf(di.cls, name) : undefined
            if (viaDi !== undefined) link(viaDi, 'interface')
            else for (const id of t.viaIface) link(id, 'interface')
          } else if (di.cls) {
            const m = memberOf(di.cls, callee.name?.text)
            if (m !== undefined) link(m, 'interface')
            else if (!top) miss(t.why, sf, call)
          } else if (di.how && di.how !== 'class' && !top) miss(`DI ${di.how}: implementation not known statically`, sf, call)
          else if (!top) miss(t.why, sf, call)
        }
      }
      // callbacks: function or class references handed over as arguments
      for (const a0 of call.arguments ?? []) {
        const a = unwrap(a0)
        if (!(ts.isIdentifier(a) || ts.isPropertyAccessExpression(a))) continue
        const s = symOf(a)
        const d = s?.valueDeclaration ?? s?.declarations?.[0]
        if (!d) continue
        if (ts.isClassDeclaration(d) || ts.isClassExpression(d)) {
          // a class handed to DI (classHandler(X, container), container.resolve(X)): its constructor and handle()/execute()
          if (!scopedSet.has(path.resolve(d.getSourceFile().fileName))) continue
          const c = classCtor.get(d)
          if (c !== undefined) link(c, 'di')
          for (const m of ['handle', 'execute', 'run', 'process']) {
            const id = memberOf(d, m)
            if (id !== undefined) link(id, 'di')
          }
          continue
        }
        const isFnDecl =
          ts.isFunctionDeclaration(d) ||
          ts.isMethodDeclaration(d) ||
          (ts.isVariableDeclaration(d) && d.initializer && isFn(unwrap(d.initializer))) ||
          (ts.isPropertyDeclaration(d) && d.initializer && isFn(unwrap(d.initializer)))
        if (!isFnDecl) continue
        const t = targetOf(d)
        if (t.id !== undefined && t.why !== 'nested') link(t.id, 'callback')
      }
    }
    const visit = (n, owner) => {
      if (declToNode.has(n)) owner = declToNode.get(n)
      if (ts.isCallExpression(n) || ts.isNewExpression(n)) {
        totalCalls++
        if (owner === undefined) topLevelCalls++
        handleCall(n, owner)
      }
      ts.forEachChild(n, (c) => visit(c, owner))
    }
    visit(sf, undefined)
  }
  lap('edges')

  // nodes keep `bl` (the first line of the body: the signature ends before it) for the diff overlay
  const edges = [...edgeMap.values()]
  const perKind = Object.fromEntries(EDGE_KINDS.map((k, i) => [k, edges.filter((e) => e[2] === i).length]))
  return {
    version: FLOW_GRAPH_VERSION,
    files,
    nodes,
    edges,
    meta: {
      tsconfigs: cfg.used,
      configProblems: cfg.problems.slice(0, 10),
      timings: T,
      headFromGit: view.count,
      counts: {
        programFiles: program.getSourceFiles().length,
        scopedFiles: scoped.length,
        rootFiles: rootNames.length,
        functions: nodes.filter((n) => n.k !== 'external').length,
        externals: extNode.size,
        edges: edges.length,
        edgesPerKind: perKind,
        callSites: totalCalls,
        topLevelCalls,
        builtinCalls,
        diRegistrations: diCount,
        unresolved: Object.fromEntries([...unresolved].sort((a, b) => b[1].n - a[1].n).slice(0, 30))
      }
    }
  }
}

/** Loads the workspace's TypeScript from its main file. */
export function loadTs(tsPath) {
  return createRequire(tsPath)(tsPath)
}

/**
 * One whole job, as the worker thread runs it: TypeScript from `p.tsPath`, the head's files through
 * Git for the paths in `p.overlay`, then the graph.
 */
export function runFlowJob(p, post = () => {}) {
  const ts = loadTs(p.tsPath)
  return buildFlowGraph(ts, {
    root: p.root,
    projectRoots: p.projectRoots,
    include: p.include,
    exclude: p.exclude,
    tests: p.tests !== false,
    overlay: p.overlay,
    readHead: (paths) => (p.git && p.head ? readAtHead(p.git, p.root, p.head, paths) : new Map()),
    deadline: p.deadline,
    maxFiles: p.maxFiles,
    progress: (stage, detail) => post({ type: 'progress', stage, detail })
  })
}
