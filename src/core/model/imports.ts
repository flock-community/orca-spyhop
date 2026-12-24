// @ts-nocheck -- reads tsconfig and package.json files as plain JSON; the analyzer is untyped (see symbols.ts).
import path from 'node:path'

/**
 * Resolves the imports of the head commit's TypeScript files to repository paths.
 * @param context the compiler (`ts`, may be null), the head SHA and tree, a cached `readAt(rev, path)`,
 *   `tryGit(...args)` (null on failure) and the symbol analyzer's `analyzeTypeScript`
 */
export function createImportResolver({ ts, head, headTree, readAt, tryGit, analyzeTypeScript }) {
  // ---------- import resolution ----------
  // 1) relative specs; 2) tsconfig `paths`: the root tsconfig.base.json / tsconfig.json for every
  // file, and nested tsconfig*.json files with their own `paths` for the files under their folder
  // (targets relative to that config's baseUrl or folder); 3) workspace packages: any package.json
  // in the repo (pnpm / npm / yarn workspaces) by its "name", entry from "exports" (source-looking
  // conditions first, so `my-source: ./src/index.ts` wins over ./dist), types, main, else
  // src/index.ts. Bare specs that look internal but resolve to nothing are listed in `unresolved`.
  const parseJsonc = (name, text) => {
    if (text == null) return null
    try {
      return ts ? (ts.parseConfigFileTextToJson(name, text).config ?? null) : JSON.parse(text)
    } catch {
      return null
    }
  }
  const inHead = (filePath) => headTree.has(filePath)
  function resolveFile(filePath) {
    filePath = path.posix.normalize(filePath).replace(/^\.\//, '')
    if (filePath.startsWith('../')) return null
    for (const candidate of [
      filePath,
      `${filePath}.ts`,
      `${filePath}.tsx`,
      `${filePath}.mts`,
      `${filePath}.d.ts`,
      `${filePath}/index.ts`,
      `${filePath}/index.tsx`,
      `${filePath}.json`
    ])
      if (inHead(candidate)) return candidate
    for (const [jsExtension, tsExtension] of [
      [/\.js$/, '.ts'],
      [/\.js$/, '.tsx'],
      [/\.mjs$/, '.mts'],
      [/\.jsx$/, '.tsx']
    ])
      if (jsExtension.test(filePath) && inHead(filePath.replace(jsExtension, tsExtension)))
        return filePath.replace(jsExtension, tsExtension)
    return null
  }
  /** One tsconfig's `paths`, with targets made repo-relative. */
  function pathsOf(configPath, seen = new Set()) {
    if (seen.has(configPath) || seen.size > 8) return null
    seen.add(configPath)
    const config = parseJsonc(configPath, readAt(head, configPath))
    if (!config) return null
    const dir = path.posix.dirname(configPath)
    const compilerOptions = config.compilerOptions ?? {}
    if (compilerOptions.paths) {
      const baseDir = compilerOptions.baseUrl ? path.posix.join(dir, compilerOptions.baseUrl) : dir
      return Object.entries(compilerOptions.paths).map(([alias, targets]) => [
        alias,
        (Array.isArray(targets) ? targets : [targets]).map((target) => path.posix.normalize(path.posix.join(baseDir, target)))
      ])
    }
    // inherited through "extends" (a relative file; package configs are not followed)
    for (const extended of [].concat(config.extends ?? [])) {
      if (typeof extended !== 'string' || !extended.startsWith('.')) continue
      let target = path.posix.normalize(path.posix.join(dir, extended))
      if (!target.endsWith('.json')) target += '.json'
      if (inHead(target)) return pathsOf(target, seen)
    }
    return null
  }
  const aliasTable = (entries) => {
    const exact = new Map()
    const wildcards = []
    for (const [alias, targets] of entries ?? []) {
      if (alias.endsWith('*')) wildcards.push([alias.slice(0, -1), targets.map((target) => target.replace(/\*$/, ''))])
      else exact.set(alias, targets)
    }
    wildcards.sort((left, right) => right[0].length - left[0].length)
    return { exact, wild: wildcards }
  }
  const tsconfigName = headTree.has('tsconfig.base.json') ? 'tsconfig.base.json' : 'tsconfig.json'
  const rootAliases = aliasTable(pathsOf(tsconfigName))
  // nested configs that define their own paths (one git grep), scoped to their folder, deepest first
  const scopedAliases = (tryGit('grep', '-l', '--no-color', '"paths"', head, '--', '*/tsconfig*.json') ?? '')
    .split('\n')
    .map((line) => line.trim().replace(`${head}:`, ''))
    .filter((configPath) => configPath && configPath !== tsconfigName && configPath.includes('/') && !configPath.includes('node_modules/'))
    .map((configPath) => ({ dir: path.posix.dirname(configPath), table: aliasTable(pathsOf(configPath)) }))
    .filter((scoped) => scoped.table.exact.size || scoped.table.wild.length)
    .sort((left, right) => right.dir.length - left.dir.length)
  // workspace packages by name: `"name": "…"` of every package.json at head, in one git grep
  const workspacePackages = new Map()
  for (const line of (
    tryGit('grep', '-n', '-m1', '--no-color', '-E', '^[[:space:]]*"name"[[:space:]]*:', head, '--', 'package.json', '*/package.json') ?? ''
  ).split('\n')) {
    const match = /^[^:]+:(.*package\.json):\d+:\s*"name"\s*:\s*"([^"]+)"/.exec(line)
    if (!match || match[1].includes('node_modules/')) continue
    const dir = path.posix.dirname(match[1])
    if (!workspacePackages.has(match[2])) workspacePackages.set(match[2], { dir: dir === '.' ? '' : dir, json: undefined })
  }
  // declared npm dependencies (root package.json and the importing file's own package), not workspace ones
  const declaredDependencies = (json) =>
    Object.entries({
      ...(json?.dependencies ?? {}),
      ...(json?.devDependencies ?? {}),
      ...(json?.peerDependencies ?? {}),
      ...(json?.optionalDependencies ?? {})
    })
      .filter(([, version]) => !String(version).startsWith('workspace:'))
      .map(([name]) => name)
  const rootDependencies = new Set(declaredDependencies(parseJsonc('package.json', readAt(head, 'package.json'))))
  const packagesByDepth = [...workspacePackages.values()]
    .filter((workspacePackage) => workspacePackage.dir)
    .sort((left, right) => right.dir.length - left.dir.length)
  function isDeclaredDependency(fromFile, name) {
    if (rootDependencies.has(name)) return true
    const ownPackage = packagesByDepth.find((workspacePackage) => fromFile.startsWith(`${workspacePackage.dir}/`))
    if (!ownPackage) return false
    if (ownPackage.json === undefined)
      ownPackage.json = parseJsonc('package.json', readAt(head, path.posix.join(ownPackage.dir, 'package.json'))) ?? null
    return declaredDependencies(ownPackage.json).includes(name)
  }
  const workspaceScopes = new Set([...workspacePackages.keys()].filter((name) => name.startsWith('@')).map((name) => name.split('/')[0]))
  const conditionValues = (value) =>
    typeof value === 'string'
      ? [value]
      : value && typeof value === 'object' && !Array.isArray(value)
        ? Object.values(value).flatMap(conditionValues)
        : Array.isArray(value)
          ? value.flatMap(conditionValues)
          : []
  const entryFiles = new Set()
  function packageEntry(workspacePackage, subpath) {
    if (workspacePackage.json === undefined)
      workspacePackage.json = parseJsonc('package.json', readAt(head, path.posix.join(workspacePackage.dir, 'package.json'))) ?? null
    const j = workspacePackage.json ?? {}
    const key = subpath ? `./${subpath}` : '.'
    const candidates = []
    const exportsField = j.exports
    if (typeof exportsField === 'string' && !subpath) candidates.push(exportsField)
    else if (exportsField && typeof exportsField === 'object') {
      let target = exportsField[key]
      if (target === undefined && !subpath && !Object.keys(exportsField).some((exportKey) => exportKey.startsWith('.')))
        target = exportsField
      if (target === undefined)
        for (const [exportKey, exportTarget] of Object.entries(exportsField))
          if (exportKey.endsWith('*') && key.startsWith(exportKey.slice(0, -1)))
            target = JSON.parse(
              JSON.stringify(exportTarget)
                .split('*')
                .join(key.slice(exportKey.length - 1))
            )
      candidates.push(...conditionValues(target))
    }
    if (!subpath) candidates.push(j.types, j.typings, j.module, j.main)
    const candidatePaths = candidates.filter((candidate) => typeof candidate === 'string')
    // TypeScript sources before .d.ts / built files
    candidatePaths.sort(
      (left, right) => Number(!/\.tsx?$/.test(left) || /\.d\.ts$/.test(left)) - Number(!/\.tsx?$/.test(right) || /\.d\.ts$/.test(right))
    )
    const found = (() => {
      for (const candidate of candidatePaths) {
        const entryPath = path.posix.join(workspacePackage.dir, candidate)
        const hit =
          resolveFile(entryPath) ??
          resolveFile(entryPath.replace(/\.d\.ts$|\.(c|m)?js$/, '')) ??
          resolveFile(
            path.posix
              .join(workspacePackage.dir, candidate.replace(/^(\.\/)?(dist|build|lib|out)\//, ''))
              .replace(/\.d\.ts$|\.(c|m)?js$/, '')
          )
        if (hit) return hit
      }
      return (
        resolveFile(path.posix.join(workspacePackage.dir, subpath || 'src/index')) ??
        (subpath
          ? resolveFile(path.posix.join(workspacePackage.dir, 'src', subpath))
          : resolveFile(path.posix.join(workspacePackage.dir, 'index')))
      )
    })()
    if (found) entryFiles.add(found)
    return found
  }

  function resolveViaAliases(table, spec) {
    const hit = table.exact.get(spec)
    if (hit)
      for (const target of hit) {
        const resolved = resolveFile(target)
        if (resolved) return resolved
      }
    for (const [prefix, targets] of table.wild)
      if (spec.startsWith(prefix))
        for (const target of targets) {
          const resolved = resolveFile(target + spec.slice(prefix.length))
          if (resolved) return resolved
        }
    return null
  }
  const aliasMatches = (table, spec) => table.exact.has(spec) || table.wild.some(([prefix]) => spec.startsWith(prefix))
  const NODE_BUILTIN =
    /^(node:|(assert|buffer|child_process|crypto|events|fs|http|https|net|os|path|process|stream|timers|tty|url|util|worker_threads|zlib)(\/|$))/
  /** Internal imports that resolved to nothing: `file → spec`. */
  const unresolvedByKey = new Map()
  function resolveImport(spec, fromFile) {
    if (spec.startsWith('.')) {
      const resolved = resolveFile(path.posix.join(path.posix.dirname(fromFile), spec))
      if (!resolved) unresolvedByKey.set(`${fromFile}|${spec}`, { file: fromFile, spec, why: 'relative path not in the head commit' })
      return resolved
    }
    if (NODE_BUILTIN.test(spec)) return null
    for (const scoped of scopedAliases)
      if (fromFile.startsWith(`${scoped.dir}/`)) {
        const resolved = resolveViaAliases(scoped.table, spec)
        if (resolved) return resolved
      }
    const rootResolved = resolveViaAliases(rootAliases, spec)
    if (rootResolved) return rootResolved
    const parts = spec.split('/')
    const name = spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0]
    const subpath = parts.slice(spec.startsWith('@') ? 2 : 1).join('/')
    const workspacePackage = workspacePackages.get(name)
    if (workspacePackage) {
      const entry = packageEntry(workspacePackage, subpath)
      if (entry) return entry
      unresolvedByKey.set(`${fromFile}|${spec}`, {
        file: fromFile,
        spec,
        why: `workspace package ${name} (${workspacePackage.dir || '.'}) has no source entry for ${subpath ? `./${subpath}` : 'its main export'}`
      })
      return null
    }
    if (
      aliasMatches(rootAliases, spec) ||
      scopedAliases.some((scoped) => fromFile.startsWith(`${scoped.dir}/`) && aliasMatches(scoped.table, spec))
    )
      unresolvedByKey.set(`${fromFile}|${spec}`, { file: fromFile, spec, why: 'tsconfig path alias matches, but no file at its target' })
    else if (spec.startsWith('@') && workspaceScopes.has(parts[0]) && !isDeclaredDependency(fromFile, name))
      unresolvedByKey.set(`${fromFile}|${spec}`, { file: fromFile, spec, why: `no workspace package or tsconfig path named ${name}` })
    return null // an npm package
  }
  const headAnalysisCache = new Map()
  function analyzeAtHead(filePath) {
    if (!headAnalysisCache.has(filePath)) {
      const src = readAt(head, filePath)
      headAnalysisCache.set(filePath, src != null && /\.tsx?$/.test(filePath) ? analyzeTypeScript(src, filePath) : null)
    }
    return headAnalysisCache.get(filePath)
  }
  // Follow barrel re-exports to the file that declares `name`.
  function definingFile(file, name, depth = 0) {
    const analysis = analyzeAtHead(file)
    if (!analysis || depth > 6) return file
    if (analysis.symbols.some((symbol) => symbol.name === name && symbol.kind !== 're-export')) return file
    for (const reexport of analysis.reexports) {
      const target = resolveImport(reexport.spec, file)
      if (!target) continue
      if (reexport.names === '*') {
        const targetAnalysis = analyzeAtHead(target)
        const has =
          targetAnalysis &&
          (targetAnalysis.symbols.some((symbol) => symbol.name === name && symbol.kind !== 're-export') || targetAnalysis.reexports.length)
        if (has) {
          const definingPath = definingFile(target, name, depth + 1)
          const definingAnalysis = analyzeAtHead(definingPath)
          if (definingAnalysis?.symbols.some((symbol) => symbol.name === name && symbol.kind !== 're-export')) return definingPath
        }
      } else {
        const hit = reexport.names.find((reexportName) => reexportName.exported === name)
        if (hit) return definingFile(target, hit.local, depth + 1)
      }
    }
    return file
  }

  return { resolveFile, resolveImport, analyzeAtHead, definingFile, entryFiles, unresolvedByKey }
}
