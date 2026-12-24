// @ts-nocheck -- the AST and JSON records stay untyped inside; the result is typed as ReviewModel.
// Builds the review model for one diff range (base...head) of a Git repository. Read-only: it only
// runs `git merge-base/diff/show/ls-tree/grep` on SHAs through the injected runner and never changes Git.
//
// Steps, in the order the model's JSON depends on: the changed files and hunks (model/diff.ts), their
// project and layout column (model/files.ts, layout.ts), the symbols of both sides and their diff
// (model/symbols.ts, model/symbol-diff.ts), the import edges (model/imports.ts), the change kinds
// (tags.ts), the review order (model/review-order.ts) and the check against git's own totals
// (model/stat-check.ts).
import path from 'node:path'
import type { BuildInput, ReviewModel } from './types.ts'
import { classify, FRONTEND } from './layout.ts'
import { DEFAULT_TAG_RULES, tagFile } from './tags.ts'
import { attachHunks, parseChangedFiles } from './model/diff.ts'
import { createProjectLookup, isTestPath, languageOf } from './model/files.ts'
import { createSymbolAnalyzer } from './model/symbols.ts'
import { diffSymbols, markMovedSymbols } from './model/symbol-diff.ts'
import { createImportResolver } from './model/imports.ts'
import { assignReviewOrder } from './model/review-order.ts'
import { checkTotals } from './model/stat-check.ts'

/** Bump when the model JSON changes shape: it is part of the cache key, so old caches rebuild. */
export const MODEL_VERSION = 5

/** Builds the model. `input.git(args)` runs git in the repo and returns stdout (throws on failure). */
export function buildModel(input: BuildInput): ReviewModel {
  const { ts, base, head } = input
  const git = (...args) => input.git(args)
  const tryGit = (...args) => {
    try {
      return git(...args)
    } catch {
      return null
    }
  }
  const mergeBase = git('merge-base', base, head).trim()
  const shortstat = git('diff', '--shortstat', '-M', `${base}...${head}`).trim()

  // ---------- files ----------
  const nameStatus = git('diff', '--name-status', '-M', `${base}...${head}`).trim().split('\n').filter(Boolean)
  const numstat = git('diff', '--numstat', '-M', `${base}...${head}`).trim().split('\n').filter(Boolean)
  const files = parseChangedFiles(nameStatus, numstat)

  const headTree = new Set(git('ls-tree', '-r', '--name-only', head).split('\n'))
  const baseTree = new Set(git('ls-tree', '-r', '--name-only', mergeBase).split('\n'))
  const showCache = new Map()
  const readAt = (rev, filePath) => {
    const cacheKey = `${rev}:${filePath}`
    if (!showCache.has(cacheKey)) showCache.set(cacheKey, tryGit('show', cacheKey))
    return showCache.get(cacheKey)
  }

  // ---------- unified diff per file ----------
  attachHunks(files, git('diff', '-M', '--no-color', '--no-ext-diff', '-U3', `${base}...${head}`))

  // ---------- project and column ----------
  const projectOf = createProjectLookup({ head, mergeBase, headTree, baseTree, readAt })
  // Columns come from the layout (src/core/layout.ts): frontend or backend layers, chosen per MR.
  const layout = input.layout?.layout ?? FRONTEND
  const categories = layout.columns.map((column) => [column[0], column[1]])
  const columnWeight = Object.fromEntries(layout.columns.map((column) => [column[0], column[2]]))
  for (const file of files) {
    file.project = projectOf(file.path)
    const placed = classify(
      {
        path: file.path,
        project: file.project.name,
        root: file.project.root,
        content: () => readAt(file.status === 'deleted' ? mergeBase : head, file.status === 'deleted' ? file.oldPath : file.path)
      },
      layout
    )
    file.category = placed.column
    file.rule = placed.why
    file.test = isTestPath(file.path) || file.category === 'tests'
    file.lang = languageOf(file.path)
    file.stories = /\.stories\.ts$/.test(file.path)
  }

  // ---------- symbols and imports ----------
  const unclassified = []
  const { analyzeTypeScript } = createSymbolAnalyzer(ts, unclassified)
  const { resolveFile, resolveImport, analyzeAtHead, definingFile, entryFiles, unresolvedByKey } = createImportResolver({
    ts,
    head,
    headTree,
    readAt,
    tryGit,
    analyzeTypeScript
  })

  // ---------- analyse each file ----------
  const byPath = new Map(files.map((file) => [file.path, file]))
  const edges = []
  const externalNodes = new Map()
  const addEdge = (from, toPath, kind, names) => {
    if (toPath === from.path) return
    let target = byPath.get(toPath)
    if (!target) {
      if (!externalNodes.has(toPath)) {
        const project = projectOf(toPath)
        externalNodes.set(toPath, {
          id: `u${externalNodes.size}`,
          path: toPath,
          project: project,
          category: 'unchanged',
          status: 'unchanged',
          add: 0,
          del: 0,
          lang: languageOf(toPath),
          test: isTestPath(toPath),
          names: new Set()
        })
      }
      target = externalNodes.get(toPath)
      names?.forEach((name) => target.names.add(name))
    }
    const existing = edges.find((edge) => edge.from === from.id && edge.to === target.id && edge.kind === kind)
    if (existing) names?.forEach((name) => existing.names.includes(name) || existing.names.push(name))
    else edges.push({ from: from.id, to: target.id, kind, names: [...(names ?? [])] })
  }

  const selectorOwners = new Map()
  for (const file of files) {
    file.symbols = []
    // files-only mode (no TypeScript compiler found): line counts, diffs and categories, no symbols or imports
    if (file.lang !== 'ts' || file.binary || !ts) continue
    const baseSource = file.oldPath ? readAt(mergeBase, file.oldPath) : null
    const headSource = file.status !== 'deleted' ? readAt(head, file.path) : null
    const baseAnalysis = baseSource != null ? analyzeTypeScript(baseSource, file.oldPath) : null
    const headFileAnalysis = headSource != null ? analyzeAtHead(file.path) : null
    file.symbols = diffSymbols(baseAnalysis, headFileAnalysis)
    if (headFileAnalysis) {
      for (const importInfo of headFileAnalysis.imports) {
        const target = resolveImport(importInfo.spec, file.path)
        if (!target) continue
        const kind = importInfo.typeOnly ? 'type-import' : 'import'
        const isBarrel = /(^|\/)index\.ts$/.test(target) || analyzeAtHead(target)?.reexports.length
        if (isBarrel && !input.showBarrels && importInfo.names.length && !importInfo.names.includes('*')) {
          const groups = new Map()
          for (const name of importInfo.names) {
            const definingPath = definingFile(target, name)
            if (!groups.has(definingPath)) groups.set(definingPath, [])
            groups.get(definingPath).push(name)
          }
          for (const [definingPath, names] of groups)
            addEdge(
              file,
              definingPath,
              kind,
              names.map((name) => `${name} (via ${importInfo.spec})`)
            )
        } else addEdge(file, target, kind, importInfo.names)
      }
      for (const reexport of headFileAnalysis.reexports) {
        const target = resolveImport(reexport.spec, file.path)
        if (target) addEdge(file, target, 're-export', reexport.names === '*' ? ['*'] : reexport.names.map((name) => name.exported))
      }
      for (const symbol of file.symbols) {
        for (const asset of symbol.meta?.assets ?? []) {
          const assetPath = resolveFile(path.posix.join(path.posix.dirname(file.path), asset))
          if (assetPath) addEdge(file, assetPath, 'asset', [asset])
        }
        if (symbol.meta?.selector)
          for (const selector of symbol.meta.selector.split(',')) selectorOwners.set(selector.trim(), { file: file, name: symbol.name })
      }
    }
  }
  // template -> component by element selector (changed components only)
  for (const file of files) {
    if (!['html', 'ts'].includes(file.lang) || file.test || file.status === 'deleted') continue
    const src = readAt(head, file.path) ?? ''
    for (const [selector, owner] of selectorOwners) {
      if (!/^[a-z][\w-]*$/.test(selector) || owner.file === file) continue
      if (new RegExp(`<${selector}[\\s>/]`).test(src)) {
        edges.push({ from: file.id, to: owner.file.id, kind: 'uses', names: [`<${selector}> (${owner.name})`] })
      }
    }
  }
  // symbols removed in one file and added in another: mark as moved
  markMovedSymbols(files)
  const externalFiles = [...externalNodes.values()].map((externalNode) => ({ ...externalNode, names: [...externalNode.names] }))
  // ---------- change kinds per block (core/tags.ts) ----------
  for (const file of files) {
    const baseText = file.oldPath && !file.binary ? readAt(mergeBase, file.oldPath) : null
    const headText = file.status !== 'deleted' && !file.binary ? readAt(head, file.path) : null
    // a library entry: index.ts / public-api.ts, or the source entry of a workspace package
    const entry = entryFiles.has(file.path) || /(^|\/)(index|public[-_]api)\.ts$/.test(file.path)
    file.tags = tagFile(file, { ts, baseText, headText, entry, rules: input.tagRules ?? DEFAULT_TAG_RULES })
  }
  const unresolved = [...unresolvedByKey.values()]
    .filter((entry) => byPath.has(entry.file))
    .sort((left, right) => left.file.localeCompare(right.file) || left.spec.localeCompare(right.spec))

  // ---------- review order ----------
  assignReviewOrder(files, edges, columnWeight)

  for (const file of files)
    if (file.rule === 'no rule matched')
      unclassified.push({ file: file.path, what: `no layout rule matched: column "${file.category}" (project ${file.project.name})` })

  // ---------- verification against git diff --stat ----------
  const { totals, statCheck } = checkTotals(files, shortstat, unclassified)

  return {
    modelVersion: MODEL_VERSION,
    generatedAt: new Date().toISOString(),
    mode: input.mode,
    symbols: !!ts,
    mr: input.mr ?? null,
    refs: { base, head, mergeBase, start: input.startSha ?? base },
    totals,
    statCheck,
    categories: categories,
    // columns in review order (weight), for the order hint
    layoutColumns: [...layout.columns].sort((left, right) => left[2] - right[2]),
    layout: {
      id: layout.id,
      label: layout.label,
      cols: layout.cols,
      why: input.layout?.why ?? 'default layout',
      warnings: input.layout?.warnings ?? []
    },
    files: files.map((file) => ({ ...file, project: file.project.name, projectRoot: file.project.root })),
    external: externalFiles.map((externalNode) => ({
      ...externalNode,
      project: externalNode.project.name,
      projectRoot: externalNode.project.root
    })),
    edges,
    unresolved,
    unclassified
  }
}
