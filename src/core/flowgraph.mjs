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

/** Stops a Flow build with a `code` the panel explains (no_tsconfig, empty_scope, too_big, timeout). */
export class FlowStop extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

/** Folder or glob (`**`, `*`) to a regex on repo-relative paths. A plain folder matches below it. */
export function globToRegExp(glob) {
  const pattern = String(glob).trim().replace(/^\.\//, '').replace(/\/+$/, '')
  const body = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\*\*\/?/g, '\u0000')
    .replace(/\*/g, '[^/]*')
    .replace(/\?/g, '[^/]')
    // \u0000 stands in for ** while the single * and ? are replaced
    // eslint-disable-next-line no-control-regex
    .replace(/\u0000/g, '.*')
  return new RegExp('^' + body + (pattern.includes('*') ? '$' : '(/|$)'))
}
/** Test and mock files for the Flow scope (the "tests" toggle). */
export const isTestPath = (filePath) =>
  /\.(spec|test|e2e-spec|int-spec|cy)\.[cm]?[tj]sx?$|(^|\/)(__mocks__|__tests__|__fixtures__|test|tests|mocks|test-utils|e2e)\//.test(
    filePath
  )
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
  const input = paths.map((filePath) => `${head}:${filePath}`).join('\n') + '\n'
  const output = execFileSync(git, ['-c', 'core.quotepath=off', 'cat-file', '--batch'], {
    cwd: root,
    input,
    maxBuffer: 1 << 30,
    stdio: ['pipe', 'pipe', 'pipe']
  })
  let offset = 0
  for (const filePath of paths) {
    const newline = output.indexOf(10, offset)
    if (newline < 0) break
    const header = output.subarray(offset, newline).toString('utf8')
    offset = newline + 1
    const match = /^[0-9a-f]+ (\w+) (\d+)$/.exec(header)
    if (!match) continue // "<obj> missing"
    const size = Number(match[2])
    if (match[1] === 'blob') out.set(filePath, output.subarray(offset, offset + size).toString('utf8'))
    offset += size + 1
  }
  return out
}

/**
 * A view of the repository at `head`: the checkout's files, except those `git diff --name-status`
 * against the head lists (`overlay`), which come from Git (or do not exist at the head).
 */
export function headView(root, overlay, readHead) {
  const relative = (absolutePath) => path.relative(root, absolutePath).split(path.sep).join('/')
  const gone = new Set(overlay.gone ?? [])
  const fromGit = readHead([...(overlay.changed ?? []), ...(overlay.added ?? [])])
  const added = new Set(overlay.added ?? [])
  return {
    count: gone.size + fromGit.size,
    readFile: (absolutePath, base) => {
      const relativePath = relative(absolutePath)
      if (relativePath.startsWith('..')) return base(absolutePath)
      if (gone.has(relativePath)) return undefined
      if (fromGit.has(relativePath)) return fromGit.get(relativePath)
      return base(absolutePath)
    },
    fileExists: (absolutePath, base) => {
      const relativePath = relative(absolutePath)
      if (relativePath.startsWith('..')) return base(absolutePath)
      if (gone.has(relativePath)) return false
      if (fromGit.has(relativePath)) return true
      return base(absolutePath)
    },
    /** Files that exist only at the head (not in the checkout), under a folder. */
    addedUnder: (dir) => {
      const relativeDir = relative(dir)
      return [...added]
        .filter((filePath) => fromGit.has(filePath) && (relativeDir === '' || filePath.startsWith(relativeDir + '/')))
        .map((filePath) => path.join(root, filePath))
    },
    isGone: (absolutePath) => gone.has(relative(absolutePath))
  }
}

// ---------- which tsconfig files, which root files ----------

const TSCONFIG_PREF = ['tsconfig.app.json', 'tsconfig.lib.json', 'tsconfig.build.json', 'tsconfig.json']
/** The tsconfig files for a project folder: its app / lib config (else the nearest tsconfig.json up
 *  the tree) and, with tests, its spec config. */
export function tsconfigsFor(root, dir, exists, tests) {
  const out = []
  let current = dir
  for (;;) {
    // at the repository root an Nx-style tsconfig.base.json counts too (its paths, every file under it)
    const names = current ? TSCONFIG_PREF : [...TSCONFIG_PREF, 'tsconfig.base.json']
    const here = names.map((name) => (current ? `${current}/${name}` : name)).filter((filePath) => exists(path.join(root, filePath)))
    if (here.length) {
      out.push(here[0])
      const spec = current ? `${current}/tsconfig.spec.json` : 'tsconfig.spec.json'
      if (tests && exists(path.join(root, spec))) out.push(spec)
      return out
    }
    if (!current) return out
    current = current.includes('/') ? current.slice(0, current.lastIndexOf('/')) : ''
  }
}

function parseConfigs(ts, root, configs, view, deadline) {
  const rootNames = new Set()
  let options = null
  const used = []
  const problems = []
  const sys = {
    ...ts.sys,
    readFile: (fileName) => view.readFile(fileName, ts.sys.readFile),
    fileExists: (fileName) => view.fileExists(fileName, ts.sys.fileExists),
    readDirectory: (dir, extensions, excludes, includes, depth) => [
      ...ts.sys.readDirectory(dir, extensions, excludes, includes, depth).filter((fileName) => !view.isGone(fileName)),
      ...view.addedUnder(dir).filter((fileName) => !extensions || extensions.some((extension) => fileName.endsWith(extension)))
    ],
    onUnRecoverableConfigFileDiagnostic: (diagnostic) => problems.push(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'))
  }
  const seen = new Set()
  const visit = (configPath, depth) => {
    if (seen.has(configPath) || depth > 4) return
    seen.add(configPath)
    checkDeadline(deadline)
    let parsed
    try {
      parsed = ts.getParsedCommandLineOfConfigFile(path.join(root, configPath), {}, sys)
    } catch (error) {
      problems.push(`${configPath}: ${error.message}`)
      return
    }
    if (!parsed) return
    used.push(configPath)
    for (const fileName of parsed.fileNames) if (/\.[cm]?tsx?$/.test(fileName) && !fileName.endsWith('.d.ts')) rootNames.add(fileName)
    if (!options && parsed.fileNames.length) options = parsed.options
    // a solution-style config (files: [], references: [...]): its references
    for (const reference of parsed.projectReferences ?? []) {
      const referencePath = path
        .relative(root, reference.path.endsWith('.json') ? reference.path : path.join(reference.path, 'tsconfig.json'))
        .split(path.sep)
        .join('/')
      if (!referencePath.startsWith('..')) visit(referencePath, depth + 1)
    }
  }
  for (const configPath of configs) visit(configPath, 0)
  return { rootNames: [...rootNames], options: options ?? { allowJs: false }, used, problems }
}

function checkDeadline(deadline) {
  if (deadline && Date.now() > deadline) throw new FlowStop('timeout', 'time limit reached')
}

// ---------- the graph ----------

/**
 * Builds the call graph.
 * @param {any} ts the TypeScript module
 * @param {{
 *   root: string,
 *   projectRoots: string[],
 *   include?: string[],
 *   exclude?: string[],
 *   tests?: boolean,
 *   overlay?: { changed?: string[], added?: string[], gone?: string[] },
 *   readHead?: (paths: string[]) => Map<string, string>,
 *   deadline?: number,
 *   progress?: (stage: string, detail?: string) => void,
 *   maxFiles?: number
 * }} input `projectRoots` are repo-relative folders ('' = the repository root); `include` / `exclude`
 *   are globs of the Flow scope setting; `overlay` and `readHead` serve files that differ from the head
 *   commit from Git instead of the checkout; `deadline` (epoch ms) and `maxFiles` stop a build that is too big.
 */
export function buildFlowGraph(ts, input) {
  const root = path.resolve(input.root)
  const timings = {}
  let lapStart = Date.now()
  const lap = (stage) => {
    timings[stage] = Date.now() - lapStart
    lapStart = Date.now()
  }
  const progress = input.progress ?? (() => {})
  const deadline = input.deadline ?? 0
  const view = headView(root, input.overlay ?? {}, input.readHead ?? (() => new Map()))
  const relative = (absolutePath) => path.relative(root, absolutePath).split(path.sep).join('/')
  const exists = (absolutePath) => view.fileExists(absolutePath, (candidate) => fs.existsSync(candidate))

  // ----- program -----
  progress('Reading the tsconfig files')
  const configs = [...new Set(input.projectRoots.flatMap((projectRoot) => tsconfigsFor(root, projectRoot, exists, input.tests)))]
  if (!configs.length) throw new FlowStop('no_tsconfig', `No tsconfig.json found for ${input.projectRoots.join(', ') || 'the repository'}.`)
  const parsedConfigs = parseConfigs(ts, root, configs, view, deadline)
  const includeRe = (input.include ?? []).map(globToRegExp)
  const excludeRe = (input.exclude ?? []).map(globToRegExp)
  const projectRootPatterns = input.projectRoots.map((projectRoot) => (projectRoot ? globToRegExp(projectRoot) : /^/))
  const inRoots = (filePath) => (includeRe.length ? includeRe : projectRootPatterns).some((pattern) => pattern.test(filePath))
  const excluded = (filePath) => excludeRe.some((pattern) => pattern.test(filePath)) || (!input.tests && isTestPath(filePath))
  // only the scope's own files are roots; the imports they need come in through the program
  const rootNames = parsedConfigs.rootNames.filter((rootName) => {
    const filePath = relative(rootName)
    return !filePath.startsWith('..') && inRoots(filePath) && !excluded(filePath)
  })
  if (!rootNames.length)
    throw new FlowStop(
      'empty_scope',
      `No TypeScript files in the Flow scope (${(includeRe.length ? input.include : input.projectRoots).join(', ') || 'repository root'}).`
    )
  if (input.maxFiles && rootNames.length > input.maxFiles)
    throw new FlowStop(
      'too_big',
      `The Flow scope has ${rootNames.length} files (limit ${input.maxFiles}). Narrow it in Settings → Spyhop → Flow scope.`
    )
  progress(
    'Building the TypeScript program',
    `${rootNames.length} files, ${parsedConfigs.used.length} tsconfig file${parsedConfigs.used.length === 1 ? '' : 's'}`
  )
  const options = {
    ...parsedConfigs.options,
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
  host.readFile = (fileName) => view.readFile(fileName, baseRead)
  host.fileExists = (fileName) => view.fileExists(fileName, baseExists)
  const baseGet = host.getSourceFile.bind(host)
  host.getSourceFile = (fileName, lang, onError, create) => {
    const relativePath = relative(fileName)
    if (!relativePath.startsWith('..') && !relativePath.includes('node_modules/')) {
      const text = host.readFile(fileName)
      return text === undefined ? undefined : ts.createSourceFile(fileName, text, lang, true)
    }
    return baseGet(fileName, lang, onError, create)
  }
  // no project references: they would redirect lib imports to built .d.ts files; we want sources
  const program = ts.createProgram({ rootNames, options, host })
  checkDeadline(deadline)
  const checker = program.getTypeChecker()
  lap('program')

  // ----- scope: the roots plus every repo file they import (transitively) -----
  progress('Finding the scope', `${program.getSourceFiles().length} files in the program`)
  const repoFile = (sourceFile) =>
    !sourceFile.isDeclarationFile && !sourceFile.fileName.includes('/node_modules/') && !relative(sourceFile.fileName).startsWith('..')
  const byName = new Map(program.getSourceFiles().map((sourceFile) => [path.resolve(sourceFile.fileName), sourceFile]))
  const resolutionCache = ts.createModuleResolutionCache(root, (name) => name, options)
  const resolve = (spec, from) => {
    try {
      return ts.resolveModuleName(spec, from, options, host, resolutionCache).resolvedModule?.resolvedFileName ?? null
    } catch {
      return null
    }
  }
  const importSpecifiersOf = (sourceFile) => {
    const out = []
    for (const statement of sourceFile.statements) {
      if (
        (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) &&
        statement.moduleSpecifier &&
        ts.isStringLiteral(statement.moduleSpecifier)
      )
        out.push(statement.moduleSpecifier.text)
      else if (
        ts.isImportEqualsDeclaration(statement) &&
        ts.isExternalModuleReference(statement.moduleReference) &&
        ts.isStringLiteral(statement.moduleReference.expression)
      )
        out.push(statement.moduleReference.expression.text)
    }
    return out
  }
  const scopedSet = new Set()
  const queue = rootNames.map((rootName) => path.resolve(rootName))
  while (queue.length) {
    const fileName = queue.pop()
    if (scopedSet.has(fileName)) continue
    const sourceFile = byName.get(fileName)
    if (!sourceFile || !repoFile(sourceFile) || excluded(relative(fileName))) continue
    scopedSet.add(fileName)
    for (const spec of importSpecifiersOf(sourceFile)) {
      const resolved = resolve(spec, fileName)
      if (resolved && !resolved.includes('/node_modules/') && !resolved.endsWith('.d.ts')) queue.push(path.resolve(resolved))
    }
    if (scopedSet.size % 200 === 0) checkDeadline(deadline)
  }
  const scoped = program.getSourceFiles().filter((sourceFile) => scopedSet.has(path.resolve(sourceFile.fileName)))
  lap('scope')

  // ----- files and nodes -----
  const files = []
  const fileIdx = new Map()
  const fileId = (fileName) => {
    const absolutePath = path.resolve(fileName)
    let i = fileIdx.get(absolutePath)
    if (i !== undefined) return i
    const filePath = relative(absolutePath)
    i = files.length
    files.push({ p: filePath, test: isTestPath(filePath) ? 1 : 0, ...(inRoots(filePath) ? { root: 1 } : {}) })
    fileIdx.set(absolutePath, i)
    return i
  }
  const nodes = []
  const declToNode = new Map()
  const classCtor = new Map()
  const classDecls = []
  const moduleNode = new Map()
  const unwrap = (expression) => {
    while (
      expression &&
      (ts.isParenthesizedExpression(expression) ||
        ts.isAsExpression(expression) ||
        (ts.isSatisfiesExpression && ts.isSatisfiesExpression(expression)) ||
        ts.isTypeAssertionExpression(expression) ||
        ts.isNonNullExpression(expression))
    )
      expression = expression.expression
    return expression
  }
  const isFunctionExpression = (expression) => !!expression && (ts.isArrowFunction(expression) || ts.isFunctionExpression(expression))
  const hasExport = (node) => !!(ts.getCombinedModifierFlags(node) & ts.ModifierFlags.Export)
  const lineOf = (sourceFile, position) => sourceFile.getLineAndCharacterOfPosition(position).line + 1
  const signatureText = (sourceFile, node, body) => {
    const modifiers = node.modifiers ?? []
    const start = modifiers.filter((modifier) => !ts.isDecorator(modifier))[0]?.getStart(sourceFile) ?? node.getStart(sourceFile)
    const after = modifiers.filter(ts.isDecorator).reduce((latest, decorator) => Math.max(latest, decorator.end), start)
    let text = sourceFile.text.slice(Math.max(start, after), body ? body.getStart(sourceFile) : node.end)
    text = text
      .replace(/\s+/g, ' ')
      .replace(/\s*=>\s*$/, ' =>')
      .trim()
    return text.length > 400 ? text.slice(0, 400) + '…' : text
  }
  const addNode = (sourceFile, decl, extra) => {
    const { body, sigNode, ...rest } = extra
    const id = nodes.length
    nodes.push({
      ...rest,
      f: fileId(sourceFile.fileName),
      l: lineOf(sourceFile, decl.getStart(sourceFile)),
      e: lineOf(sourceFile, decl.end),
      sig: signatureText(sourceFile, sigNode ?? decl, body),
      ...(body ? { bl: lineOf(sourceFile, body.getStart(sourceFile)) } : {})
    })
    declToNode.set(decl, id)
    return id
  }
  const HANDLER_NAME = /^(handler|main|[a-z]\w*Handler)$/
  progress('Finding functions', `${scoped.length} files`)
  let fileCount = 0
  for (const sourceFile of scoped) {
    if (++fileCount % 100 === 0) checkDeadline(deadline)
    const isTest = isTestPath(relative(sourceFile.fileName))
    const visitClass = (classNode) => {
      classDecls.push(classNode)
      const className = classNode.name?.text ?? '(anonymous class)'
      const exported = hasExport(classNode) ? 1 : 0
      let ctor
      for (const member of classNode.members) {
        if (ts.isConstructorDeclaration(member) && member.body)
          ctor = addNode(sourceFile, member, { n: 'constructor', c: className, k: 'ctor', x: exported, body: member.body })
        else if (
          (ts.isMethodDeclaration(member) || ts.isGetAccessorDeclaration(member) || ts.isSetAccessorDeclaration(member)) &&
          member.body
        ) {
          const memberName = member.name.getText(sourceFile)
          const isPrivate = ts.getCombinedModifierFlags(member) & ts.ModifierFlags.Private || ts.isPrivateIdentifier(member.name)
          addNode(sourceFile, member, {
            n: ts.isGetAccessorDeclaration(member)
              ? `get ${memberName}`
              : ts.isSetAccessorDeclaration(member)
                ? `set ${memberName}`
                : memberName,
            c: className,
            k: ts.isMethodDeclaration(member) ? 'method' : 'accessor',
            x: exported && !isPrivate ? 1 : 0,
            body: member.body
          })
        } else if (ts.isPropertyDeclaration(member) && member.initializer && isFunctionExpression(unwrap(member.initializer))) {
          const initializer = unwrap(member.initializer)
          const id = addNode(sourceFile, member, {
            n: member.name.getText(sourceFile),
            c: className,
            k: 'field-fn',
            x: exported,
            body: initializer.body,
            sigNode: member
          })
          declToNode.set(initializer, id)
        }
      }
      if (ctor === undefined) {
        // an implicit constructor, so `new X()` and DI have a target
        ctor = nodes.length
        const classLine = lineOf(sourceFile, classNode.getStart(sourceFile))
        nodes.push({
          n: 'constructor',
          c: className,
          k: 'ctor-implicit',
          f: fileId(sourceFile.fileName),
          l: classLine,
          e: classLine,
          x: exported,
          sig: `(implicit) new ${className}()`
        })
      }
      classCtor.set(classNode, ctor)
    }
    const visitTop = (statement) => {
      if (ts.isFunctionDeclaration(statement) && statement.body) {
        const id = addNode(sourceFile, statement, {
          n: statement.name?.text ?? 'default',
          c: '',
          k: 'function',
          x: hasExport(statement) ? 1 : 0,
          body: statement.body
        })
        if (hasExport(statement) && statement.name && /^(handler|main)$/.test(statement.name.text)) nodes[id].en = 'entry'
      } else if (ts.isClassDeclaration(statement)) visitClass(statement)
      else if (ts.isVariableStatement(statement)) {
        const exported = hasExport(statement) ? 1 : 0
        for (const declaration of statement.declarationList.declarations) {
          if (!ts.isIdentifier(declaration.name) || !declaration.initializer) continue
          const init = unwrap(declaration.initializer)
          if (isFunctionExpression(init)) {
            const id = addNode(sourceFile, declaration, {
              n: declaration.name.text,
              c: '',
              k: 'arrow',
              x: exported,
              body: init.body,
              sigNode: declaration
            })
            declToNode.set(init, id)
            if (exported && /^(handler|main)$/.test(declaration.name.text)) nodes[id].en = 'entry'
          } else if (ts.isClassExpression(init)) visitClass(init)
          else if (ts.isCallExpression(init) && HANDLER_NAME.test(declaration.name.text) && exported) {
            const id = addNode(sourceFile, declaration, { n: declaration.name.text, c: '', k: 'handler', x: 1, sigNode: declaration })
            nodes[id].en = 'entry'
          } else if (ts.isObjectLiteralExpression(init)) {
            for (const property of init.properties) {
              if (ts.isMethodDeclaration(property) && property.body)
                addNode(sourceFile, property, {
                  n: `${declaration.name.text}.${property.name.getText(sourceFile)}`,
                  c: '',
                  k: 'method',
                  x: exported,
                  body: property.body
                })
              else if (ts.isPropertyAssignment(property) && isFunctionExpression(unwrap(property.initializer))) {
                const initializer = unwrap(property.initializer)
                const id = addNode(sourceFile, property, {
                  n: `${declaration.name.text}.${property.name.getText(sourceFile)}`,
                  c: '',
                  k: 'arrow',
                  x: exported,
                  body: initializer.body
                })
                declToNode.set(initializer, id)
              }
            }
          }
        }
      } else if (ts.isExportAssignment(statement) && isFunctionExpression(unwrap(statement.expression))) {
        const exported = unwrap(statement.expression)
        const id = addNode(sourceFile, statement, { n: 'default', c: '', k: 'arrow', x: 1, body: exported.body })
        declToNode.set(exported, id)
      }
    }
    sourceFile.statements.forEach(visitTop)
    // tests: it('…', fn) / test('…', fn) blocks, so the graph shows what each test calls
    if (isTest) {
      const walkTests = (node, suite) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.arguments.length >= 2) {
          const callee = node.expression.text
          const titleArgument = node.arguments[0]
          const title = ts.isStringLiteralLike(titleArgument) ? titleArgument.text : titleArgument.getText(sourceFile).slice(0, 60)
          const callback = unwrap(node.arguments[1])
          if (/^(describe|suite)$/.test(callee)) {
            ts.forEachChild(node, (child) => walkTests(child, suite ? `${suite} › ${title}` : title))
            return
          }
          if (/^(it|test)$/.test(callee) && isFunctionExpression(callback)) {
            const id = addNode(sourceFile, node, { n: title, c: suite.slice(0, 80), k: 'test', x: 0, body: callback.body })
            declToNode.set(callback, id)
            return
          }
        }
        ts.forEachChild(node, (child) => walkTests(child, suite))
      }
      walkTests(sourceFile, '')
    }
  }
  const entryKind = (filePath, name) => {
    const qualified = `${filePath}/${name}`
    return /kafka/i.test(qualified)
      ? 'kafka'
      : /sqs|queue/i.test(qualified)
        ? 'queue'
        : /sched|cron/i.test(qualified)
          ? 'schedule'
          : /(dynamodb|db-?event|stream)/i.test(qualified)
            ? 'stream'
            : /\/(api|http|routes?|controllers?|handlers?)\//i.test(qualified)
              ? 'http'
              : 'entry'
  }
  for (const node of nodes) if (node.en) node.en = entryKind(files[node.f].p, node.n)
  lap('nodes')

  // ----- infra files that import an entry module (CDK / serverless) -----
  const entryFiles = new Map()
  nodes.forEach((node, i) => node.en && entryFiles.set(files[node.f].p, [...(entryFiles.get(files[node.f].p) ?? []), i]))
  for (const sourceFile of scoped) {
    const filePath = relative(sourceFile.fileName)
    if (!/(^|\/)(infra|stacks?|cdk|deploy)\/|serverless|\.stack\.ts$/.test(filePath)) continue
    for (const spec of importSpecifiersOf(sourceFile)) {
      const resolved = resolve(spec, sourceFile.fileName)
      if (!resolved) continue
      for (const i of entryFiles.get(relative(resolved)) ?? []) if (!(nodes[i].cdk ??= []).includes(filePath)) nodes[i].cdk.push(filePath)
    }
  }

  // ----- DI registrations: register(Token, { useClass: X }), registerSingleton(Token, X), bind(Token).to(X), { provide: Token, useClass: X } -----
  const symbolOf = (expression) => {
    if (!expression) return undefined
    let symbol
    try {
      symbol = checker.getSymbolAtLocation(ts.isPropertyAccessExpression(expression) ? expression.name : expression)
    } catch {
      return undefined
    }
    if (symbol && symbol.flags & ts.SymbolFlags.Alias) {
      try {
        symbol = checker.getAliasedSymbol(symbol)
      } catch {
        // keep the alias
      }
    }
    return symbol
  }
  const classOfExpr = (expression) => {
    const symbol = symbolOf(unwrap(expression))
    const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0]
    return declaration && (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) ? declaration : undefined
  }
  const diBySym = new Map()
  let diCount = 0
  const register = (tokExpr, info) => {
    const token = symbolOf(unwrap(tokExpr))
    if (!token) return
    diBySym.set(token, info)
    diCount++
  }
  for (const sourceFile of scoped) {
    const walk = (node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text
        const secondArgument = node.arguments[1] && unwrap(node.arguments[1])
        if (/^(register|registerSingleton|registerType|registerScoped)$/.test(method) && node.arguments.length >= 1) {
          if (method !== 'register' && secondArgument) register(node.arguments[0], { cls: classOfExpr(secondArgument), how: 'class' })
          else if (secondArgument && ts.isObjectLiteralExpression(secondArgument)) {
            for (const property of secondArgument.properties) {
              if (!ts.isPropertyAssignment(property)) continue
              const key = property.name.getText(sourceFile)
              if (key === 'useClass' || key === 'useToken')
                register(node.arguments[0], { cls: classOfExpr(property.initializer), how: key })
              else if (key === 'useFactory' || key === 'useValue') register(node.arguments[0], { how: key })
            }
          } else if (secondArgument && ts.isIdentifier(secondArgument))
            register(node.arguments[0], { cls: classOfExpr(secondArgument), how: 'class' })
        } else if (/^to$/.test(method) && node.arguments[0] && ts.isCallExpression(node.expression.expression)) {
          // inversify: container.bind(Token).to(X)
          let bindCall = node.expression.expression
          while (
            ts.isCallExpression(bindCall) &&
            ts.isPropertyAccessExpression(bindCall.expression) &&
            bindCall.expression.name.text !== 'bind'
          )
            bindCall = bindCall.expression.expression
          if (
            ts.isCallExpression(bindCall) &&
            ts.isPropertyAccessExpression(bindCall.expression) &&
            bindCall.expression.name.text === 'bind' &&
            bindCall.arguments[0]
          )
            register(bindCall.arguments[0], { cls: classOfExpr(node.arguments[0]), how: 'class' })
        }
      } else if (ts.isObjectLiteralExpression(node)) {
        // NestJS-style provider: { provide: Token, useClass: X }
        const props = new Map()
        for (const property of node.properties)
          if (ts.isPropertyAssignment(property) && (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)))
            props.set(property.name.text, property.initializer)
        if (props.has('provide') && props.has('useClass'))
          register(props.get('provide'), { cls: classOfExpr(props.get('useClass')), how: 'useClass' })
      }
      ts.forEachChild(node, walk)
    }
    walk(sourceFile)
  }

  // ----- interface implementers (also through abstract base classes) -----
  const implementers = new Map()
  for (const classNode of classDecls) {
    for (const clause of classNode.heritageClauses ?? []) {
      for (const typeNode of clause.types) {
        const symbol = symbolOf(typeNode.expression)
        if (symbol) implementers.set(symbol, [...(implementers.get(symbol) ?? []), classNode])
      }
    }
  }
  const memberOf = (classNode, name, depth = 0) => {
    if (!classNode || depth > 8) return undefined
    for (const member of classNode.members)
      if (member.name && member.name.getText() === name && declToNode.has(member)) return declToNode.get(member)
    const extendsClause = classNode.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]
    const base = extendsClause && classOfExpr(extendsClause.expression)
    return base ? memberOf(base, name, depth + 1) : undefined
  }
  const allImplementers = (symbol, seen = new Set()) => {
    if (seen.has(symbol)) return []
    seen.add(symbol)
    const out = []
    for (const implementer of implementers.get(symbol) ?? []) {
      out.push(implementer)
      const implementerSymbol = implementer.name ? symbolOf(implementer.name) : undefined
      if (implementerSymbol) out.push(...allImplementers(implementerSymbol, seen))
    }
    return out
  }

  // ----- edges -----
  const edgeMap = new Map()
  const externalNodeByPackage = new Map()
  const external = (packageName) => {
    let i = externalNodeByPackage.get(packageName)
    if (i === undefined) {
      i = nodes.length
      nodes.push({
        n: packageName,
        c: '',
        k: 'external',
        f: -1,
        l: 0,
        e: 0,
        x: 1,
        sig: `external package ${packageName}`,
        pkg: packageName
      })
      externalNodeByPackage.set(packageName, i)
    }
    return i
  }
  const addEdge = (from, to, kind) => {
    if (from === to || from === undefined || to === undefined) return
    const kindIndex = EDGE_KINDS.indexOf(kind)
    const key = `${from}>${to}>${kindIndex}`
    const existing = edgeMap.get(key)
    if (existing) existing[3]++
    else edgeMap.set(key, [from, to, kindIndex, 1])
  }
  const unresolved = new Map()
  const miss = (reason, sourceFile, node) => {
    const why = isTestPath(relative(sourceFile.fileName)) ? `[in tests] ${reason}` : reason
    const entry = unresolved.get(why) ?? { n: 0, ex: [] }
    entry.n++
    if (entry.ex.length < 4)
      entry.ex.push(
        `${relative(sourceFile.fileName)}:${lineOf(sourceFile, node.getStart(sourceFile))} ${node.getText(sourceFile).replace(/\s+/g, ' ').slice(0, 90)}`
      )
    unresolved.set(why, entry)
  }
  let builtinCalls = 0
  let topLevelCalls = 0
  let totalCalls = 0
  const packageOf = (fileName) => {
    const i = fileName.lastIndexOf('/node_modules/')
    const parts = fileName.slice(i + 14).split('/')
    let packageName = parts[0].startsWith('@') ? `${parts[0]}/${parts[1]}` : parts[0]
    if (packageName.startsWith('@types/')) packageName = packageName.slice(7).replace(/^(.+)__(.+)$/, '@$1/$2')
    return packageName
  }
  const isLibFile = (fileName) => /\/typescript\/lib\/lib\.[^/]*\.d\.ts$/.test(fileName) || /\/@types\/node\//.test(fileName)
  /** The package a bare import names, for an identifier imported from it. */
  const importedPkg = (id) => {
    if (!id || !ts.isIdentifier(id)) return null
    let symbol
    try {
      symbol = checker.getSymbolAtLocation(id)
    } catch {
      return null
    }
    const declaration = symbol?.declarations?.[0]
    if (!declaration) return null
    const importDeclaration = ts.isImportSpecifier(declaration)
      ? declaration.parent.parent.parent
      : ts.isImportClause(declaration)
        ? declaration.parent
        : ts.isNamespaceImport(declaration)
          ? declaration.parent.parent
          : null
    const spec =
      importDeclaration && ts.isImportDeclaration(importDeclaration) && ts.isStringLiteral(importDeclaration.moduleSpecifier)
        ? importDeclaration.moduleSpecifier.text
        : null
    if (!spec || !isBare(spec)) return null
    const resolved = resolve(spec, id.getSourceFile().fileName)
    if (resolved && !resolved.includes('/node_modules/') && !relative(resolved).startsWith('..')) return null // a workspace package: not external
    return pkgOfSpec(spec)
  }
  /** `this.x.m()`: the package of x's declared type when x's type comes from an unresolved import. */
  const receiverPkg = (expr) => {
    let expression = unwrap(expr)
    while (ts.isPropertyAccessExpression(expression) && expression.expression.kind !== ts.SyntaxKind.ThisKeyword)
      expression = unwrap(expression.expression)
    if (ts.isIdentifier(expression)) return importedPkg(expression)
    if (!ts.isPropertyAccessExpression(expression)) return null
    const symbol = checker.getSymbolAtLocation(expression.name)
    const declaration = symbol?.valueDeclaration
    const typeNode = declaration && (ts.isParameter(declaration) || ts.isPropertyDeclaration(declaration)) ? declaration.type : undefined
    if (typeNode && ts.isTypeReferenceNode(typeNode))
      return importedPkg(ts.isIdentifier(typeNode.typeName) ? typeNode.typeName : typeNode.typeName.left)
    const init =
      declaration && ts.isPropertyDeclaration(declaration) ? declaration.initializer && unwrap(declaration.initializer) : undefined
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
    const sourceFile = decl.getSourceFile()
    const fileName = sourceFile.fileName
    if (isLibFile(fileName)) return { builtin: true }
    if (fileName.includes('/node_modules/') || (sourceFile.isDeclarationFile && relative(fileName).startsWith('..')))
      return { ext: packageOf(fileName) }
    if (!scopedSet.has(path.resolve(fileName)))
      return { why: isTestPath(relative(fileName)) ? 'declared in a test file (tests off)' : 'declared in a repo file outside the scope' }
    const declaration = decl
    if (declToNode.has(declaration)) return { id: declToNode.get(declaration) }
    if ((ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) && classCtor.has(declaration))
      return { id: classCtor.get(declaration) }
    if (ts.isVariableDeclaration(declaration) && !declaration.initializer)
      return { why: 'declared without a value (ambient / global, such as a test framework)' }
    if (ts.isVariableDeclaration(declaration) && declaration.initializer) {
      const init = unwrap(declaration.initializer)
      if (declToNode.has(init)) return { id: declToNode.get(init) }
      return { why: 'variable whose value is not a function literal (factory result, bound function…)' }
    }
    if (isFunctionExpression(declaration) && declToNode.has(declaration)) return { id: declToNode.get(declaration) }
    if (
      ts.isMethodSignature(declaration) ||
      ts.isPropertySignature(declaration) ||
      (ts.isMethodDeclaration(declaration) && !declaration.body)
    ) {
      const owner = declaration.parent
      const ownerSymbol =
        (ts.isInterfaceDeclaration(owner) || ts.isClassDeclaration(owner)) && owner.name ? symbolOf(owner.name) : undefined
      const name = declaration.name?.getText()
      const implementation = ownerSymbol
        ? allImplementers(ownerSymbol)
            .map((candidate) => memberOf(candidate, name))
            .filter((member) => member !== undefined)
        : []
      if (implementation.length) return { viaIface: [...new Set(implementation)] }
      if (ts.isPropertySignature(declaration)) return { why: 'function-typed property of an object / config type (dynamic)' }
      return { why: 'interface / abstract member with no implementing class in scope' }
    }
    if (
      ts.isParameter(declaration) ||
      ts.isPropertyDeclaration(declaration) ||
      ts.isPropertyAssignment(declaration) ||
      ts.isBindingElement(declaration) ||
      ts.isShorthandPropertyAssignment(declaration)
    )
      return { why: 'call of a function-typed parameter / property / destructured value (dynamic)' }
    if (ts.isFunctionDeclaration(declaration) && !declaration.body) return { why: 'overload signature without a body' }
    for (let ancestor = declaration.parent; ancestor; ancestor = ancestor.parent)
      if (declToNode.has(ancestor)) return { id: declToNode.get(ancestor), why: 'nested' }
    return { why: `declaration kind ${ts.SyntaxKind[declaration.kind]} not modelled` }
  }
  /** The DI class behind `this.x` when x is injected (constructor parameter property, @inject / inject()). */
  const diInfo = (expr) => {
    if (!ts.isPropertyAccessExpression(expr) || expr.expression.kind !== ts.SyntaxKind.ThisKeyword) return { injected: false }
    const symbol = checker.getSymbolAtLocation(expr.name)
    const declaration = symbol?.valueDeclaration
    if (!declaration) return { injected: false }
    const injectedParam =
      ts.isParameter(declaration) &&
      ts.isConstructorDeclaration(declaration.parent) &&
      !!declaration.modifiers?.some((modifier) => modifier.kind !== ts.SyntaxKind.Decorator)
    const decorators = ts.canHaveDecorators(declaration) ? (ts.getDecorators(declaration) ?? []) : []
    const isProperty = ts.isPropertyDeclaration(declaration)
    const init = isProperty && declaration.initializer ? unwrap(declaration.initializer) : undefined
    const injectCall =
      init && ts.isCallExpression(init) && ts.isIdentifier(init.expression) && init.expression.text === 'inject' ? init : undefined
    if (!injectedParam && !(isProperty && (decorators.length || injectCall))) return { injected: false }
    for (const decorator of decorators) {
      if (
        ts.isCallExpression(decorator.expression) &&
        /^(inject|Inject|injectAll|InjectAll)$/.test(decorator.expression.expression.getText()) &&
        decorator.expression.arguments[0]
      ) {
        const token = symbolOf(decorator.expression.arguments[0])
        const registration = token && diBySym.get(token)
        if (registration) return { injected: true, cls: registration.cls, how: registration.how }
        const asClass = classOfExpr(decorator.expression.arguments[0])
        if (asClass) return { injected: true, cls: asClass, how: 'class' }
        return { injected: true, how: 'token not registered in scope' }
      }
    }
    if (injectCall && injectCall.arguments[0]) {
      const token = symbolOf(injectCall.arguments[0])
      const registration = token && diBySym.get(token)
      if (registration) return { injected: true, cls: registration.cls, how: registration.how }
      return { injected: true, cls: classOfExpr(injectCall.arguments[0]), how: 'class' }
    }
    return { injected: true }
  }
  const resolveCallee = (callee, call) => {
    let symbol
    const expression = unwrap(callee)
    if (ts.isIdentifier(expression) || ts.isPropertyAccessExpression(expression)) symbol = symbolOf(expression)
    let decl = symbol
      ? (symbol.declarations?.find((declaration) => declaration.body) ?? symbol.valueDeclaration ?? symbol.declarations?.[0])
      : undefined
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
  fileCount = 0
  for (const sourceFile of scoped) {
    if (++fileCount % 50 === 0) {
      checkDeadline(deadline)
      progress('Resolving calls', `${fileCount} of ${scoped.length} files`)
    }
    const testFile = isTestPath(relative(sourceFile.fileName))
    /** Top-level calls (container setup, route tables) belong to a per-file "(module)" node, made when needed. */
    const moduleOwner = () => {
      let id = moduleNode.get(sourceFile)
      if (id === undefined) {
        id = nodes.length
        nodes.push({
          n: '(module)',
          c: '',
          k: 'module',
          f: fileId(sourceFile.fileName),
          l: 1,
          e: 1,
          x: 0,
          sig: `top-level code of ${path.basename(sourceFile.fileName)}`
        })
        moduleNode.set(sourceFile, id)
      }
      return id
    }
    const handleCall = (call, callerId) => {
      const top = callerId === undefined
      // at module level only calls into the scope are drawn (not schema builders and the like)
      const owner = () => (top ? moduleOwner() : callerId)
      const link = (target, kind) => {
        if (top && (testFile || kind === 'external')) return
        addEdge(owner(), target, kind)
      }
      const callee = unwrap(call.expression)
      if (ts.isNewExpression(call)) {
        const symbol = symbolOf(callee)
        const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0]
        if (!declaration) {
          const packageName = ts.isIdentifier(callee) ? importedPkg(callee) : null
          if (packageName) link(external(packageName), 'external')
          else if (!top) miss('new of an unresolved class (any / dynamic)', sourceFile, call)
        } else {
          const target = targetOf(declaration)
          if (target.builtin) builtinCalls++
          else if (target.ext) link(external(target.ext), 'external')
          else if (target.id !== undefined) link(target.id, 'direct')
          else if (!top) miss(target.why, sourceFile, call)
        }
      } else if (call.expression.kind === ts.SyntaxKind.SuperKeyword) {
        const classNode = ts.findAncestor(call, ts.isClassLike)
        const extendsClause = classNode?.heritageClauses?.find((clause) => clause.token === ts.SyntaxKind.ExtendsKeyword)?.types[0]
        const symbol = extendsClause && symbolOf(extendsClause.expression)
        const declaration = symbol?.valueDeclaration
        const target = declaration ? targetOf(declaration) : { why: 'super() of an unresolved base class' }
        if (target.ext) link(external(target.ext), 'external')
        else if (target.id !== undefined) link(target.id, 'direct')
        else if (!target.builtin && !top) miss(target.why, sourceFile, call)
      } else if (ts.isElementAccessExpression(callee)) {
        if (!top) miss('computed call x[key]() (dynamic)', sourceFile, call)
      } else if (ts.isCallExpression(callee) || isFunctionExpression(callee)) {
        if (!top) miss('call of a call result / IIFE (dynamic)', sourceFile, call)
      } else {
        const decl = resolveCallee(callee, call)
        const injection = ts.isPropertyAccessExpression(callee) ? diInfo(callee.expression) : { injected: false }
        if (!decl) {
          const packageName = ts.isIdentifier(callee)
            ? importedPkg(callee)
            : ts.isPropertyAccessExpression(callee)
              ? receiverPkg(callee.expression)
              : null
          if (packageName) link(external(packageName), 'external')
          else if (injection.cls) {
            const member = memberOf(injection.cls, callee.name?.text)
            if (member !== undefined) link(member, 'di')
            else if (!top) miss('no symbol: receiver typed any / unknown, or untyped JS', sourceFile, call)
          } else if (!top) miss('no symbol: receiver typed any / unknown, or untyped JS', sourceFile, call)
        } else {
          const kind = injection.injected ? 'di' : 'direct'
          const target = targetOf(decl)
          if (target.ext && ts.isPropertyAccessExpression(callee)) {
            // name the receiver type's package (client.send -> the client's package, not its core)
            try {
              const receiverSymbol = checker.getTypeAtLocation(callee.expression).getSymbol()
              const receiverFile = receiverSymbol?.declarations?.[0]?.getSourceFile().fileName
              if (receiverFile && receiverFile.includes('/node_modules/') && !isLibFile(receiverFile)) target.ext = packageOf(receiverFile)
            } catch {
              // keep the declaration's package
            }
          }
          if (target.builtin) builtinCalls++
          else if (target.ext) link(external(target.ext), 'external')
          else if (target.id !== undefined) {
            if (target.why === 'nested' && !top) miss('call of a nested function (folded into its parent)', sourceFile, call)
            link(target.id, kind)
          } else if (target.viaIface) {
            const name = ts.isPropertyAccessExpression(callee) ? callee.name.text : ''
            const viaDi = injection.cls ? memberOf(injection.cls, name) : undefined
            if (viaDi !== undefined) link(viaDi, 'interface')
            else for (const id of target.viaIface) link(id, 'interface')
          } else if (injection.cls) {
            const member = memberOf(injection.cls, callee.name?.text)
            if (member !== undefined) link(member, 'interface')
            else if (!top) miss(target.why, sourceFile, call)
          } else if (injection.how && injection.how !== 'class' && !top)
            miss(`DI ${injection.how}: implementation not known statically`, sourceFile, call)
          else if (!top) miss(target.why, sourceFile, call)
        }
      }
      // callbacks: function or class references handed over as arguments
      for (const rawArgument of call.arguments ?? []) {
        const argument = unwrap(rawArgument)
        if (!(ts.isIdentifier(argument) || ts.isPropertyAccessExpression(argument))) continue
        const symbol = symbolOf(argument)
        const declaration = symbol?.valueDeclaration ?? symbol?.declarations?.[0]
        if (!declaration) continue
        if (ts.isClassDeclaration(declaration) || ts.isClassExpression(declaration)) {
          // a class handed to DI (classHandler(X, container), container.resolve(X)): its constructor and handle()/execute()
          if (!scopedSet.has(path.resolve(declaration.getSourceFile().fileName))) continue
          const ctorId = classCtor.get(declaration)
          if (ctorId !== undefined) link(ctorId, 'di')
          for (const method of ['handle', 'execute', 'run', 'process']) {
            const id = memberOf(declaration, method)
            if (id !== undefined) link(id, 'di')
          }
          continue
        }
        const isFnDecl =
          ts.isFunctionDeclaration(declaration) ||
          ts.isMethodDeclaration(declaration) ||
          (ts.isVariableDeclaration(declaration) && declaration.initializer && isFunctionExpression(unwrap(declaration.initializer))) ||
          (ts.isPropertyDeclaration(declaration) && declaration.initializer && isFunctionExpression(unwrap(declaration.initializer)))
        if (!isFnDecl) continue
        const target = targetOf(declaration)
        if (target.id !== undefined && target.why !== 'nested') link(target.id, 'callback')
      }
    }
    const visit = (node, owner) => {
      if (declToNode.has(node)) owner = declToNode.get(node)
      if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
        totalCalls++
        if (owner === undefined) topLevelCalls++
        handleCall(node, owner)
      }
      ts.forEachChild(node, (child) => visit(child, owner))
    }
    visit(sourceFile, undefined)
  }
  lap('edges')

  // nodes keep `bl` (the first line of the body: the signature ends before it) for the diff overlay
  const edges = [...edgeMap.values()]
  const perKind = Object.fromEntries(EDGE_KINDS.map((kind, i) => [kind, edges.filter((edge) => edge[2] === i).length]))
  return {
    version: FLOW_GRAPH_VERSION,
    files,
    nodes,
    edges,
    meta: {
      tsconfigs: parsedConfigs.used,
      configProblems: parsedConfigs.problems.slice(0, 10),
      timings,
      headFromGit: view.count,
      counts: {
        programFiles: program.getSourceFiles().length,
        scopedFiles: scoped.length,
        rootFiles: rootNames.length,
        functions: nodes.filter((node) => node.k !== 'external').length,
        externals: externalNodeByPackage.size,
        edges: edges.length,
        edgesPerKind: perKind,
        callSites: totalCalls,
        topLevelCalls,
        builtinCalls,
        diRegistrations: diCount,
        unresolved: Object.fromEntries([...unresolved].sort((left, right) => right[1].n - left[1].n).slice(0, 30))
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
export function runFlowJob(params, post = () => {}) {
  const ts = loadTs(params.tsPath)
  return buildFlowGraph(ts, {
    root: params.root,
    projectRoots: params.projectRoots,
    include: params.include,
    exclude: params.exclude,
    tests: params.tests !== false,
    overlay: params.overlay,
    readHead: (paths) => (params.git && params.head ? readAtHead(params.git, params.root, params.head, paths) : new Map()),
    deadline: params.deadline,
    maxFiles: params.maxFiles,
    progress: (stage, detail) => post({ type: 'progress', stage, detail })
  })
}
