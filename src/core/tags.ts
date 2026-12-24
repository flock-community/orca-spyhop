// What kind of change each part of a diff is: formatting, comments / docs, api contract, business
// logic, rename / move, tests, config / build, dependencies, generated. Deterministic rules only
// (token / AST compare, symbol kinds, the layout column, paths); the panel adds AI "logic" tags
// from a risk run on top. Unit: a change block = a run of +/- lines inside one hunk.
import type { DiffLine } from './types.ts'

export const TAG_IDS = ['api', 'logic', 'formatting', 'comments', 'rename', 'tests', 'config', 'deps', 'generated'] as const
export type TagId = (typeof TAG_IDS)[number]
export type Tag = { tag: TagId; why: string; source: 'rule' | 'ai'; symbol?: string; breaking?: boolean }
/** `from` / `to`: line indices in hunk `h`, inclusive. */
export type Block = { h: number; from: number; to: number; tags: Tag[] }
export type FileTags = { blocks: Block[]; fileTags: Tag[] }

export type TagRules = {
  /** Tags never given. */
  disable: TagId[]
  /** Extra file-level rules, first: { tag, path (regex), why? }. */
  rules: { tag: TagId; path: RegExp; why: string }[]
  /** Paths whose exported symbols are an API contract (in addition to the built-in ones). */
  apiPaths: RegExp[]
}
export const DEFAULT_TAG_RULES: TagRules = { disable: [], rules: [], apiPaths: [] }

/** Tag rules from the layoutRules setting: an object (or an array element) with a `tags` key:
 *  `{ "tags": { "disable": ["formatting"], "rules": [{ "tag": "generated", "path": "^gen/" }], "apiPaths": ["^libs/contracts/"] } }`. */
export function tagRulesFrom(settingsJson?: string | null): { rules: TagRules; warnings: string[] } {
  const rules: TagRules = { disable: [], rules: [], apiPaths: [] }
  const warnings: string[] = []
  if (!settingsJson?.trim()) return { rules, warnings }
  let parsed: unknown
  try {
    parsed = JSON.parse(settingsJson)
  } catch {
    return { rules, warnings } // layout.ts reports the bad JSON
  }
  for (const entry of (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, any>[]) {
    const tagSettings = entry?.tags
    if (!tagSettings || typeof tagSettings !== 'object') continue
    for (const tagId of Array.isArray(tagSettings.disable) ? tagSettings.disable : [])
      if ((TAG_IDS as readonly string[]).includes(tagId)) rules.disable.push(tagId)
    for (const rule of Array.isArray(tagSettings.rules) ? tagSettings.rules : []) {
      if (!rule || !(TAG_IDS as readonly string[]).includes(rule.tag) || typeof rule.path !== 'string') {
        warnings.push('tag rules: each rule needs a known "tag" and a "path" regex.')
        continue
      }
      try {
        rules.rules.push({
          tag: rule.tag,
          path: new RegExp(rule.path),
          why: typeof rule.why === 'string' ? rule.why : `custom tag rule ${rule.path}`
        })
      } catch (error) {
        warnings.push(`tag rules: bad regex ${rule.path} (${(error as Error).message}).`)
      }
    }
    for (const apiPath of Array.isArray(tagSettings.apiPaths) ? tagSettings.apiPaths : []) {
      try {
        rules.apiPaths.push(new RegExp(apiPath))
      } catch (error) {
        warnings.push(`tag rules: bad apiPaths regex ${apiPath} (${(error as Error).message}).`)
      }
    }
  }
  return { rules, warnings }
}

// ---------- paths ----------
const LOCKFILE =
  /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|npm-shrinkwrap\.json|Cargo\.lock|poetry\.lock|Gemfile\.lock|composer\.lock)$/
const GENERATED =
  /(^|\/)(__generated__|generated|dist)\/|\.generated\.|\.gen\.[tj]s$|\.min\.(js|css)$|\.snap$|(^|\/)__snapshots__\/|\.drawio\.svg$|\.map$/
const CONFIG =
  /(^|\/)(project\.json|nx\.json|angular\.json|workspace\.json|tsconfig[^/]*\.json|jest\.(config|preset)[^/]*|[^/]*eslint[^/]*|\.prettierrc[^/]*|prettier\.config[^/]*|babel\.config[^/]*|webpack[^/]*\.(js|ts|cjs|mjs)|vite\.config[^/]*|serverless[^/]*\.ya?ml|cdk\.json|Dockerfile[^/]*|docker-compose[^/]*|\.gitlab-ci[^/]*|\.npmrc|\.nvmrc|\.editorconfig|commitlint[^/]*|sonar-project\.properties|\.env[^/]*|renovate\.json|\.browserslistrc|karma\.conf[^/]*|playwright[^/]*config[^/]*|cypress\.config[^/]*)$/
const API_FILE =
  /(openapi|swagger)[^/]*\.(json|ya?ml)$|\.avsc$|\.graphqls?$|\.gql$|\.proto$|(^|\/)avro\/|\.asyncapi\.|asyncapi[^/]*\.(json|ya?ml)$/
const DBT_MODEL = /(^|\/)models\/.+\.sql$/
const DOCS = /\.(md|mdx|txt|rst|adoc)$|(^|\/)docs?\//
/** Where exported symbols are what other code / systems depend on. */
const API_PATH =
  /(^|\/)(index|public[-_]api)\.ts$|\.schema\.ts$|(^|\/)(schemas?|dtos?|contracts?|interfaces?)\/|[-_]api[-_]models\/|(^|\/)handlers?\/|\.routes\.ts$|(^|\/)routes?\.ts$|\.(dto|contract|model|models|types)\.ts$/

// ---------- tokens ----------
type Token = { kind: number; text: string }
const TRIVIA = new Set<number>()
let COMMENT_KINDS = new Set<number>()
function tokenize(ts: any, text: string): { code: Token[]; comments: string[] } {
  if (!TRIVIA.size) {
    const kinds = ts.SyntaxKind
    for (const kind of [kinds.WhitespaceTrivia, kinds.NewLineTrivia, kinds.ShebangTrivia, kinds.ConflictMarkerTrivia]) TRIVIA.add(kind)
    COMMENT_KINDS = new Set([kinds.SingleLineCommentTrivia, kinds.MultiLineCommentTrivia])
  }
  const Kind = ts.SyntaxKind
  const scanner = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text)
  const code: Token[] = []
  const comments: string[] = []
  for (let i = 0; i < 200_000; i++) {
    let kind = scanner.scan()
    if (kind === Kind.EndOfFileToken) break
    // the scanner returns '>' alone (for generics); combine '>=', '>>', '>>>' as the parser would
    if (kind === Kind.GreaterThanToken) kind = scanner.reScanGreaterToken()
    if (TRIVIA.has(kind)) continue
    if (COMMENT_KINDS.has(kind)) {
      comments.push(scanner.getTokenText().replace(/\s+/g, ' ').trim())
      continue
    }
    // quote style does not matter: strings compare by value
    const tokenText =
      kind === Kind.StringLiteral || kind === Kind.NoSubstitutionTemplateLiteral
        ? `S:${scanner.getTokenValue()}`
        : kind === Kind.NumericLiteral
          ? `N:${Number(scanner.getTokenValue())}`
          : scanner.getTokenText()
    code.push({ kind: kind, text: tokenText })
  }
  // trailing commas and semicolons (ASI) do not matter
  const out = code.filter(
    (token, i) => token.text !== ';' && !(token.text === ',' && (i === code.length - 1 || [')', ']', '}', '>'].includes(code[i + 1].text)))
  )
  return { code: out, comments }
}
const sameTokens = (left: Token[], right: Token[]) => left.length === right.length && left.every((token, i) => token.text === right[i].text)

/** The same import statements in another order (or regrouped). */
function sameImportSet(baseTokens: Token[], headTokens: Token[]) {
  const statementsOf = (tokens: Token[]) => {
    const out: string[] = []
    let current: string[] = []
    for (const token of tokens) {
      if (token.text === 'import' && current.length) {
        out.push(current.join(' '))
        current = []
      }
      if (token.text === ';') {
        out.push(current.join(' '))
        current = []
        continue
      }
      current.push(token.text)
    }
    if (current.length) out.push(current.join(' '))
    return out.filter(Boolean)
  }
  const baseStatements = statementsOf(baseTokens)
  const headStatements = statementsOf(headTokens)
  if (
    !baseStatements.length ||
    !baseStatements.every((statement) => statement.startsWith('import ')) ||
    !headStatements.every((statement) => statement.startsWith('import '))
  )
    return false
  // names inside braces in any order too
  const canonical = (statement: string) =>
    statement.replace(
      /\{([^}]*)\}/,
      (_match, inner: string) =>
        `{ ${inner
          .split(',')
          .map((name) => name.trim())
          .filter(Boolean)
          .sort()
          .join(' , ')} }`
    )
  return JSON.stringify(baseStatements.map(canonical).sort()) === JSON.stringify(headStatements.map(canonical).sort())
}

const BEHAVIOUR = new Set([
  'if',
  'else',
  'switch',
  'case',
  'default',
  'return',
  'throw',
  'await',
  'yield',
  'new',
  'delete',
  'typeof',
  'instanceof',
  'in',
  'for',
  'while',
  'do',
  'break',
  'continue',
  'try',
  'catch',
  'finally',
  'true',
  'false',
  'null',
  '===',
  '!==',
  '==',
  '!=',
  '<=',
  '>=',
  '&&',
  '||',
  '??',
  '!',
  '?',
  '+',
  '-',
  '*',
  '/',
  '%',
  '**',
  '+=',
  '-=',
  '*=',
  '/=',
  '??=',
  '||=',
  '&&=',
  '++',
  '--',
  '?.'
])
/** Tokens on one side and not the other (multiset), and whether they change behaviour. */
function behaviourChange(baseTokens: Token[], headTokens: Token[]): { changed: boolean; operators: boolean; sample: string[] } {
  // import / export-from statements are wiring, not behaviour
  const withoutImports = (list: Token[]) => {
    const out: Token[] = []
    let skip = false
    for (const token of list) {
      if (token.text === 'import') skip = true
      if (!skip) out.push(token)
      else if (token.text === ';' || token.text.startsWith('S:')) skip = false
    }
    return out
  }
  const baseCode = withoutImports(baseTokens)
  const headCode = withoutImports(headTokens)
  const count = new Map<string, number>()
  for (const token of baseCode) count.set(token.text, (count.get(token.text) ?? 0) + 1)
  for (const token of headCode) count.set(token.text, (count.get(token.text) ?? 0) - 1)
  const diff = [...count.entries()].filter(([, count]) => count !== 0).map(([token]) => token)
  const hits = diff.filter((token) => BEHAVIOUR.has(token) || token.startsWith('S:') || token.startsWith('N:') || /^\d/.test(token))
  return {
    changed: hits.length > 0,
    operators: hits.some((hit) => BEHAVIOUR.has(hit) && !['true', 'false', 'null'].includes(hit)),
    sample: hits.slice(0, 4).map((hit) => (hit.startsWith('S:') ? `'${hit.slice(2, 30)}'` : hit.startsWith('N:') ? hit.slice(2) : hit))
  }
}

// ---------- non-TS normalisation ----------
const normalizeLine = (line: string) => line.replace(/\s+/g, '').replace(/["'`]/g, '').replace(/,$/, '')
const isCommentLine = (line: string) => /^\s*(\/\/|\/\*|\*|\*\/|<!--|-->|#)/.test(line) || /-->\s*$/.test(line)
function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true
  if (typeof left !== typeof right || left === null || right === null || typeof left !== 'object') return false
  if (Array.isArray(left) !== Array.isArray(right)) return false
  const leftKeys = Object.keys(left as object)
  const rightKeys = Object.keys(right as object)
  return leftKeys.length === rightKeys.length && leftKeys.every((key) => deepEqual((left as any)[key], (right as any)[key]))
}

// ---------- the file ----------
export type TagInput = {
  path: string
  oldPath: string | null
  status: string
  add: number
  del: number
  binary: boolean
  lang: string
  test: boolean
  category: string
  hunks?: { header: string; lines: DiffLine[] }[]
  symbols: {
    name: string
    kind: string
    status: string
    exported?: boolean
    meta?: Record<string, any>
    metaChanges?: { key: string; base: unknown; head: unknown }[]
    members?: {
      name: string
      kind: string
      status: string
      base?: string
      head?: string
      baseSig?: string
      headSig?: string
      priv?: boolean
      headRange?: [number, number]
      baseRange?: [number, number]
    }[]
    headRange?: [number, number]
    baseRange?: [number, number]
  }[]
}
export type TagContext = { ts: unknown | null; baseText: string | null; headText: string | null; entry: boolean; rules: TagRules }

/** A change block with its removed (old side) and added (new side) lines. */
type DiffBlock = Block & { removedLines: DiffLine[]; addedLines: DiffLine[] }
function blocksOf(file: TagInput): DiffBlock[] {
  const out: DiffBlock[] = []
  ;(file.hunks ?? []).forEach((hunk, hunkIndex) => {
    let current: DiffBlock | null = null
    hunk.lines.forEach((line, i) => {
      if (line[0] === '+' || line[0] === '-' || (line[0] === '\\' && current)) {
        if (!current) current = { h: hunkIndex, from: i, to: i, tags: [], removedLines: [], addedLines: [] }
        current.to = i
        if (line[0] === '-') current.removedLines.push(line)
        if (line[0] === '+') current.addedLines.push(line)
      } else if (current) {
        out.push(current)
        current = null
      }
    })
    if (current) out.push(current)
  })
  return out
}
const linesText = (lines: DiffLine[]) => lines.map((line) => line[3]).join('\n')
const overlaps = (range: [number, number] | undefined, lines: number[]) =>
  !!range && lines.some((line) => line >= range[0] && line <= range[1])

const FN_KINDS = new Set([
  'function',
  'class',
  'service',
  'effects',
  'reducer',
  'feature',
  'guard',
  'resolver',
  'selector',
  'component',
  'directive',
  'pipe',
  'interceptor',
  'effect',
  'signal-store',
  'const',
  'providers'
])
const TYPE_KINDS = new Set(['interface', 'type', 'enum'])

/** Removed / changed / now-required members of a type: breaking; only optional additions: additive. */
function typeChange(symbol: TagInput['symbols'][number]): { breaking: boolean; what: string } {
  const changedMembers = (symbol.members ?? []).filter((member) => member.status !== 'unchanged')
  const removed = changedMembers.filter((member) => member.status === 'removed').map((member) => member.name)
  const changed = changedMembers.filter((member) => member.status === 'type-changed')
  const nowRequired = changed
    .filter((member) => /\?:/.test(member.base ?? '') && !/\?:/.test(member.head ?? ''))
    .map((member) => member.name)
  const addedReq = changedMembers
    .filter((member) => member.status === 'added' && member.kind !== 'variant' && !/\?:/.test(member.head ?? '') && symbol.kind !== 'enum')
    .map((member) => member.name)
  const added = changedMembers.filter((member) => member.status === 'added').map((member) => member.name)
  if (removed.length) return { breaking: true, what: `removed ${removed.slice(0, 3).join(', ')}` }
  if (nowRequired.length) return { breaking: true, what: `${nowRequired.slice(0, 3).join(', ')} optional → required` }
  if (changed.length)
    return {
      breaking: true,
      what: `type of ${changed
        .slice(0, 3)
        .map((member) => member.name)
        .join(', ')} changed`
    }
  if (addedReq.length) return { breaking: true, what: `new required ${addedReq.slice(0, 3).join(', ')}` }
  if (added.length) return { breaking: false, what: `added ${added.slice(0, 3).join(', ')}` }
  return { breaking: false, what: 'changed' }
}

/** Parameters of a signature string such as `(a: A, b?: B): R`, by name and optionality. */
function parametersOf(sig: unknown): { name: string; opt: boolean }[] | null {
  if (typeof sig !== 'string') return null
  const match = /^\((.*)\)/s.exec(sig)
  if (!match) return null
  const out: string[] = []
  let depth = 0
  let current = ''
  for (const char of match[1]) {
    if ('([{<'.includes(char)) depth++
    if (')]}>'.includes(char)) depth--
    if (char === ',' && depth === 0) {
      out.push(current)
      current = ''
    } else current += char
  }
  if (current.trim()) out.push(current)
  return out.map((part) => {
    const trimmed = part.trim()
    return {
      name: trimmed
        .replace(/^(public|private|protected|readonly)\s+/, '')
        .split(/[?:=]/)[0]
        .trim(),
      opt: /^[^:=]*\?/.test(trimmed) || trimmed.includes('=')
    }
  })
}
function signatureChange(base: unknown, head: unknown): { breaking: boolean; what: string } {
  const baseParams = parametersOf(base)
  const headParams = parametersOf(head)
  if (!baseParams || !headParams) return { breaking: true, what: 'signature changed' }
  const inserted = headParams.findIndex((param, i) => baseParams[i]?.name !== param.name)
  if (headParams.length > baseParams.length && inserted >= 0 && inserted < baseParams.length)
    return { breaking: true, what: `parameter ${headParams[inserted].name} inserted at position ${inserted + 1}` }
  const removed = baseParams.filter((param) => !headParams.some((headParam) => headParam.name === param.name)).map((param) => param.name)
  if (removed.length) return { breaking: true, what: `parameter ${removed.join(', ')} removed` }
  const newRequired = headParams
    .slice(baseParams.length)
    .filter((param) => !param.opt)
    .map((param) => param.name)
  if (newRequired.length) return { breaking: true, what: `new required parameter ${newRequired.join(', ')}` }
  if (headParams.length > baseParams.length)
    return {
      breaking: false,
      what: `optional parameter ${headParams
        .slice(baseParams.length)
        .map((param) => param.name)
        .join(', ')} added`
    }
  return { breaking: true, what: 'parameter or return types changed' }
}

/** A changed line of the block is part of the member's parameter list / return type. */
function inSignature(block: Pick<DiffBlock, 'removedLines' | 'addedLines'>, member: { baseSig?: string; headSig?: string }) {
  if (!member.baseSig && !member.headSig) return true
  const withoutSpaces = (text: string) => text.replace(/\s+/g, '')
  // a parameter line has a type or default (`x: T,`); a bare `x,` is a shorthand property in the body
  return [
    ...block.removedLines.map((line) => [line[3], member.baseSig]),
    ...block.addedLines.map((line) => [line[3], member.headSig])
  ].some(([lineText, sig]) => {
    const line = withoutSpaces(lineText!).replace(/,$/, '')
    const full = withoutSpaces(sig ?? '')
    return !!line && /[:=()]/.test(line) && !!full && (full.includes(line) || line.includes(full))
  })
}

export function tagFile(file: TagInput, context: TagContext): FileTags {
  const disabled = new Set(context.rules.disable)
  const fileTags: Tag[] = []
  const addTag = (list: Tag[], tag: Tag) => {
    if (!disabled.has(tag.tag) && !list.some((existing) => existing.tag === tag.tag && existing.symbol === tag.symbol)) list.push(tag)
  }
  const rule = (tag: TagId, why: string) => addTag(fileTags, { tag, why, source: 'rule' })
  const path = file.path
  for (const customRule of context.rules.rules) if (customRule.path.test(path)) rule(customRule.tag, customRule.why)
  if (LOCKFILE.test(path)) rule('deps', 'lockfile')
  if (GENERATED.test(path)) rule('generated', 'generated file (path)')
  if (file.test) rule('tests', 'test file')
  if (CONFIG.test(path)) rule('config', 'config / build file')
  if (
    API_FILE.test(path) ||
    DBT_MODEL.test(path) ||
    context.rules.apiPaths.some((apiPath) => apiPath.test(path) && !/\.tsx?$/.test(path))
  ) {
    const removedOnly = file.add === 0 && file.del > 0
    addTag(fileTags, {
      tag: 'api',
      why: `${/openapi|swagger/i.test(path) ? 'OpenAPI / Swagger' : /\.avsc$|avro/.test(path) ? 'Avro / Kafka schema' : /\.proto$/.test(path) ? 'protobuf' : /graphql|\.gql$/.test(path) ? 'GraphQL schema' : DBT_MODEL.test(path) ? 'dbt model' : 'contract file'}${removedOnly || file.status === 'deleted' ? ' (lines removed: may be breaking)' : file.del === 0 ? ' (additions only)' : ''}`,
      source: 'rule',
      ...(removedOnly || file.status === 'deleted' ? { breaking: true } : file.del === 0 ? { breaking: false } : {})
    })
  }
  if (DOCS.test(path) && file.lang !== 'ts') rule('comments', 'documentation file')
  if (file.status === 'renamed' && file.add === 0 && file.del === 0) rule('rename', `moved from ${file.oldPath} (same content)`)

  const blocks = blocksOf(file)
  const ts = context.ts as any
  // whole-file structural compare for JSON
  let jsonSame = false
  if (file.lang === 'json' && context.baseText != null && context.headText != null) {
    try {
      jsonSame = deepEqual(JSON.parse(context.baseText), JSON.parse(context.headText))
    } catch {
      jsonSame = false
    }
  }
  // package.json: which dependency entries changed
  let depKeys: Set<string> | null = null
  if (/(^|\/)package\.json$/.test(path) && context.baseText != null && context.headText != null) {
    try {
      const baseJson = JSON.parse(context.baseText)
      const headJson = JSON.parse(context.headText)
      depKeys = new Set()
      for (const section of [
        'dependencies',
        'devDependencies',
        'peerDependencies',
        'optionalDependencies',
        'overrides',
        'resolutions',
        'pnpm'
      ])
        for (const key of new Set([...Object.keys(baseJson?.[section] ?? {}), ...Object.keys(headJson?.[section] ?? {})]))
          if (JSON.stringify(baseJson?.[section]?.[key]) !== JSON.stringify(headJson?.[section]?.[key])) depKeys.add(key)
    } catch {
      depKeys = null
    }
  }
  const tsTokens = ts && file.lang === 'ts'
  // a whole hunk can be cosmetic while its blocks are not on their own (a line moved within it)
  const hunkCosmetic = new Map<number, Tag>()
  if (tsTokens)
    (file.hunks ?? []).forEach((hunk, hunkIndex) => {
      const old = hunk.lines.filter((line) => line[0] === '-')
      const added = hunk.lines.filter((line) => line[0] === '+')
      if (!old.length || !added.length) return
      const baseTokens = tokenize(ts, linesText(old))
      const headTokens = tokenize(ts, linesText(added))
      if (sameTokens(baseTokens.code, headTokens.code))
        hunkCosmetic.set(
          hunkIndex,
          JSON.stringify(baseTokens.comments) === JSON.stringify(headTokens.comments)
            ? { tag: 'formatting', why: 'same tokens across the hunk (lines moved or re-wrapped, quotes, trailing commas)', source: 'rule' }
            : { tag: 'comments', why: 'only comments / JSDoc changed in this hunk', source: 'rule' }
        )
      else if (sameImportSet(baseTokens.code, headTokens.code))
        hunkCosmetic.set(hunkIndex, { tag: 'formatting', why: 'same imports in another order', source: 'rule' })
    })

  for (const block of blocks) {
    const oldText = linesText(block.removedLines)
    const newText = linesText(block.addedLines)
    const tag = (tag: Tag) => addTag(block.tags, tag)
    // ---- formatting / comments ----
    let cosmetic = false
    if (hunkCosmetic.has(block.h)) {
      cosmetic = true
      tag(hunkCosmetic.get(block.h)!)
    } else if (tsTokens) {
      const baseTokens = tokenize(ts, oldText)
      const headTokens = tokenize(ts, newText)
      if (sameTokens(baseTokens.code, headTokens.code)) {
        cosmetic = true
        if (JSON.stringify(baseTokens.comments) === JSON.stringify(headTokens.comments))
          tag({
            tag: 'formatting',
            why: 'same tokens at base and head (whitespace, line breaks, quotes or trailing commas)',
            source: 'rule'
          })
        else tag({ tag: 'comments', why: baseTokens.code.length ? 'only comments / JSDoc changed' : 'comment lines only', source: 'rule' })
      } else if (sameImportSet(baseTokens.code, headTokens.code)) {
        cosmetic = true
        tag({ tag: 'formatting', why: 'same imports in another order', source: 'rule' })
      }
    } else if (jsonSame) {
      cosmetic = true
      tag({ tag: 'formatting', why: 'JSON parses to the same value at base and head', source: 'rule' })
    } else if (!file.binary) {
      const codeLines = (lines: DiffLine[]) =>
        lines
          .map((line) => line[3])
          .filter((lineText) => lineText.trim() && !isCommentLine(lineText))
          .map(normalizeLine)
          .join('')
      const commentLines = (lines: DiffLine[]) =>
        lines
          .map((line) => line[3])
          .filter((lineText) => isCommentLine(lineText))
          .map(normalizeLine)
          .join('\n')
      if (codeLines(block.removedLines) === codeLines(block.addedLines)) {
        cosmetic = true
        if (commentLines(block.removedLines) === commentLines(block.addedLines))
          tag({ tag: 'formatting', why: 'same text apart from whitespace, quotes and trailing commas', source: 'rule' })
        else tag({ tag: 'comments', why: 'only comment lines changed', source: 'rule' })
      }
    }
    // ---- dependencies inside package.json / pnpm catalogs ----
    if (
      !cosmetic &&
      depKeys &&
      depKeys.size &&
      [...block.removedLines, ...block.addedLines].some((line) => [...depKeys!].some((depKey) => line[3].includes(`"${depKey}"`)))
    )
      tag({
        tag: 'deps',
        why: `dependency ${[...depKeys]
          .filter((depKey) => [...block.removedLines, ...block.addedLines].some((line) => line[3].includes(`"${depKey}"`)))
          .slice(0, 3)
          .join(', ')} changed`,
        source: 'rule'
      })
    if (
      !cosmetic &&
      /(^|\/)pnpm-workspace\.ya?ml$/.test(path) &&
      [...block.removedLines, ...block.addedLines].some((line) =>
        /^\s+['"]?[@\w][\w@/.-]*['"]?\s*:\s*['"]?(\^|~|>=?|\d|catalog:|npm:|workspace:)/.test(line[3])
      )
    )
      tag({ tag: 'deps', why: 'catalog / dependency version changed', source: 'rule' })
    if (!cosmetic && /(^|\/)package\.json$/.test(path) && !block.tags.some((tag) => tag.tag === 'deps'))
      tag({ tag: 'config', why: 'package.json fields (scripts, exports, metadata) changed', source: 'rule' })
    if (cosmetic || !tsTokens || file.test) continue

    // ---- symbols: api contract and business logic ----
    const newLines = block.addedLines.map((line) => line[2]!).filter((lineNumber) => lineNumber != null)
    const oldLines = block.removedLines.map((line) => line[1]!).filter((lineNumber) => lineNumber != null)
    const baseCode = tokenize(ts, oldText).code
    const headCode = tokenize(ts, newText).code
    const publicFile = context.entry || API_PATH.test(path) || context.rules.apiPaths.some((apiPath) => apiPath.test(path))
    for (const symbol of file.symbols) {
      if (symbol.status === 'unchanged') continue
      const hit = overlaps(symbol.headRange, newLines) || overlaps(symbol.baseRange, oldLines)
      if (!hit) continue
      const isSchema =
        /schema$/i.test(symbol.name) ||
        /\.schema\.ts$/.test(path) ||
        /^z\./.test(String(symbol.meta?.call ?? '')) ||
        /\bz\.(object|string|number|enum|array|union|boolean|literal|nativeEnum)\b/.test(newText + oldText)
      const sig = symbol.metaChanges?.find((metaChange) => metaChange.key === 'signature')
      // -- routes / path definitions (Angular routes, lazy component maps): paths are URLs others use --
      const isRoutes = symbol.kind === 'routes' || (symbol.members ?? []).some((member) => member.name.startsWith('path: '))
      if (isRoutes) {
        for (const member of symbol.members ?? []) {
          if (
            member.status === 'unchanged' ||
            !(overlaps(member.headRange, newLines) || overlaps(member.baseRange, oldLines) || member.status === 'removed')
          )
            continue
          if (member.status === 'added')
            tag({ tag: 'api', why: `route ${member.name} added (additive)`, source: 'rule', symbol: symbol.name, breaking: false })
          else if (member.status === 'removed')
            tag({ tag: 'api', why: `route ${member.name} removed (breaking)`, source: 'rule', symbol: symbol.name, breaking: true })
          else tag({ tag: 'logic', why: `route ${member.name} changed (guards, loaders or data)`, source: 'rule', symbol: symbol.name })
        }
        if (!(symbol.members ?? []).some((member) => member.status !== 'unchanged'))
          tag({ tag: 'api', why: `routes ${symbol.name} changed`, source: 'rule', symbol: symbol.name })
        continue
      }
      // -- api contract --
      if (symbol.exported) {
        if (symbol.status === 'removed')
          tag({ tag: 'api', why: `exported ${symbol.kind} ${symbol.name} removed`, source: 'rule', symbol: symbol.name, breaking: true })
        else if (symbol.status === 'added' && (publicFile || isSchema || symbol.kind === 'routes'))
          tag({
            tag: 'api',
            why: `new exported ${symbol.kind} ${symbol.name} (additive)`,
            source: 'rule',
            symbol: symbol.name,
            breaking: false
          })
        else if (symbol.status === 'changed') {
          if (TYPE_KINDS.has(symbol.kind) && (publicFile || isSchema)) {
            const change = typeChange(symbol)
            tag({
              tag: 'api',
              why: `${symbol.kind} ${symbol.name}: ${change.what} (${change.breaking ? 'breaking' : 'additive'})`,
              source: 'rule',
              symbol: symbol.name,
              breaking: change.breaking
            })
          } else if (isSchema && symbol.kind === 'const') {
            const removedField = block.removedLines.some((line) => /^\s*[\w$]+\s*:/.test(line[3]))
            const fieldLines = block.addedLines.filter((line) => /^\s*[\w$]+\s*:/.test(line[3]))
            const optionalOnly =
              fieldLines.length > 0 && fieldLines.every((fieldLine) => /\.(optional|nullish|nullable|default)\(/.test(fieldLine[3]))
            const picked = fieldLines.length > 0 && fieldLines.every((fieldLine) => /:\s*true,?\s*$/.test(fieldLine[3]))
            const breaking = removedField ? true : optionalOnly ? false : picked ? undefined : fieldLines.length ? true : undefined
            const what = removedField
              ? 'field removed or changed'
              : optionalOnly
                ? 'optional / nullable fields added'
                : picked
                  ? 'field picked from another schema (required unless optional there)'
                  : fieldLines.length
                    ? 'required field added'
                    : 'rules changed'
            tag({
              tag: 'api',
              why: `validation schema ${symbol.name}: ${what}${breaking === true ? ' (breaking)' : breaking === false ? ' (additive)' : ''}`,
              source: 'rule',
              symbol: symbol.name,
              ...(breaking === undefined ? {} : { breaking })
            })
          } else if (sig) {
            const change = signatureChange(sig.base, sig.head)
            tag({
              tag: 'api',
              why: `exported ${symbol.kind} ${symbol.name}: ${change.what} (${change.breaking ? 'breaking' : 'additive'})${publicFile ? '' : ' — module API used by other files'}`,
              source: 'rule',
              symbol: symbol.name,
              breaking: change.breaking
            })
          }
          // class members: public method signatures, Angular inputs / outputs
          for (const member of symbol.members ?? []) {
            if (member.status === 'unchanged') continue
            if (!(overlaps(member.headRange, newLines) || overlaps(member.baseRange, oldLines))) continue
            if (['input', 'output', 'model'].includes(member.kind) && (publicFile || /^libs\//.test(path)))
              tag({
                tag: 'api',
                why: `component ${member.kind} ${member.name} ${member.status === 'added' ? 'added' : member.status === 'removed' ? 'removed' : 'changed'} (${member.status === 'removed' || member.status === 'type-changed' || (member.status === 'added' && /required/.test(member.head ?? '')) ? 'breaking' : 'additive'})`,
                source: 'rule',
                symbol: `${symbol.name}.${member.name}`,
                breaking:
                  member.status === 'removed' ||
                  member.status === 'type-changed' ||
                  (member.status === 'added' && /required/.test(member.head ?? ''))
              })
            else if (
              member.kind === 'method' &&
              member.status === 'type-changed' &&
              !member.priv &&
              !member.name.startsWith('#') &&
              inSignature(block, member)
            ) {
              const change = signatureChange(
                member.baseSig ?? (member.base ?? '').replace(/^[^(]*/, ''),
                member.headSig ?? (member.head ?? '').replace(/^[^(]*/, '')
              )
              tag({
                tag: 'api',
                why: `method ${symbol.name}.${member.name}: ${change.what} (${change.breaking ? 'breaking' : 'additive'})`,
                source: 'rule',
                symbol: `${symbol.name}.${member.name}`,
                breaking: change.breaking
              })
            } else if (member.kind === 'method' && member.status === 'removed' && !member.priv && !member.name.startsWith('#'))
              tag({
                tag: 'api',
                why: `method ${symbol.name}.${member.name} removed (breaking)`,
                source: 'rule',
                symbol: `${symbol.name}.${member.name}`,
                breaking: true
              })
          }
        }
      }
      // -- business logic: behaviour tokens changed inside code (not types, not schemas) --
      // a plain const (metadata, a value map) needs operators or keywords, not only changed strings
      // behaviour of this symbol's own lines only (an added file is one block for several symbols)
      const inRange = (range: [number, number] | undefined, line: number | null) =>
        !!range && line != null && line >= range[0] && line <= range[1]
      const ownChange = behaviourChange(
        tokenize(ts, linesText(block.removedLines.filter((line) => inRange(symbol.baseRange, line[1])))).code,
        tokenize(ts, linesText(block.addedLines.filter((line) => inRange(symbol.headRange, line[2])))).code
      )
      if (
        FN_KINDS.has(symbol.kind) &&
        !isSchema &&
        ownChange.changed &&
        !((symbol.kind === 'const' || /^(create|define).*Handler$|^handler$/i.test(symbol.name)) && !ownChange.operators)
      ) {
        const member = (symbol.members ?? []).find(
          (member) => member.status !== 'unchanged' && (overlaps(member.headRange, newLines) || overlaps(member.baseRange, oldLines))
        )
        tag({
          tag: 'logic',
          why: `${symbol.status === 'added' ? 'new behaviour' : 'behaviour changed'} in ${symbol.kind} ${symbol.name}${member ? `.${member.name}` : ''}: ${ownChange.sample.join(' ')}`,
          source: 'rule',
          symbol: member ? `${symbol.name}.${member.name}` : symbol.name
        })
      }
    }
  }
  return { blocks: blocks.map(({ h, from, to, tags }) => ({ h, from, to, tags })), fileTags }
}

/** All tag ids of a file (file-level and per block). */
export function tagsOfFile(fileTags: FileTags): Set<TagId> {
  return new Set([
    ...fileTags.fileTags.map((fileTag) => fileTag.tag),
    ...fileTags.blocks.flatMap((block) => block.tags.map((tag) => tag.tag))
  ])
}
