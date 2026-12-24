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
  for (const o of (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, any>[]) {
    const t = o?.tags
    if (!t || typeof t !== 'object') continue
    for (const d of Array.isArray(t.disable) ? t.disable : []) if ((TAG_IDS as readonly string[]).includes(d)) rules.disable.push(d)
    for (const r of Array.isArray(t.rules) ? t.rules : []) {
      if (!r || !(TAG_IDS as readonly string[]).includes(r.tag) || typeof r.path !== 'string') {
        warnings.push('tag rules: each rule needs a known "tag" and a "path" regex.')
        continue
      }
      try {
        rules.rules.push({ tag: r.tag, path: new RegExp(r.path), why: typeof r.why === 'string' ? r.why : `custom tag rule ${r.path}` })
      } catch (e) {
        warnings.push(`tag rules: bad regex ${r.path} (${(e as Error).message}).`)
      }
    }
    for (const p of Array.isArray(t.apiPaths) ? t.apiPaths : []) {
      try {
        rules.apiPaths.push(new RegExp(p))
      } catch (e) {
        warnings.push(`tag rules: bad apiPaths regex ${p} (${(e as Error).message}).`)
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
type Tok = { k: number; t: string }
const TRIVIA = new Set<number>()
let COMMENT_KINDS = new Set<number>()
function tokenize(ts: any, text: string): { code: Tok[]; comments: string[] } {
  if (!TRIVIA.size) {
    const K = ts.SyntaxKind
    for (const k of [K.WhitespaceTrivia, K.NewLineTrivia, K.ShebangTrivia, K.ConflictMarkerTrivia]) TRIVIA.add(k)
    COMMENT_KINDS = new Set([K.SingleLineCommentTrivia, K.MultiLineCommentTrivia])
  }
  const K = ts.SyntaxKind
  const sc = ts.createScanner(ts.ScriptTarget.Latest, false, ts.LanguageVariant.Standard, text)
  const code: Tok[] = []
  const comments: string[] = []
  for (let i = 0; i < 200_000; i++) {
    let k = sc.scan()
    if (k === K.EndOfFileToken) break
    // the scanner returns '>' alone (for generics); combine '>=', '>>', '>>>' as the parser would
    if (k === K.GreaterThanToken) k = sc.reScanGreaterToken()
    if (TRIVIA.has(k)) continue
    if (COMMENT_KINDS.has(k)) {
      comments.push(sc.getTokenText().replace(/\s+/g, ' ').trim())
      continue
    }
    // quote style does not matter: strings compare by value
    const t =
      k === K.StringLiteral || k === K.NoSubstitutionTemplateLiteral
        ? `S:${sc.getTokenValue()}`
        : k === K.NumericLiteral
          ? `N:${Number(sc.getTokenValue())}`
          : sc.getTokenText()
    code.push({ k, t })
  }
  // trailing commas and semicolons (ASI) do not matter
  const out = code.filter(
    (x, i) => x.t !== ';' && !(x.t === ',' && (i === code.length - 1 || [')', ']', '}', '>'].includes(code[i + 1].t)))
  )
  return { code: out, comments }
}
const sameToks = (a: Tok[], b: Tok[]) => a.length === b.length && a.every((x, i) => x.t === b[i].t)

/** The same import statements in another order (or regrouped). */
function sameImportSet(a: Tok[], b: Tok[]) {
  const stmts = (ts: Tok[]) => {
    const out: string[] = []
    let cur: string[] = []
    for (const x of ts) {
      if (x.t === 'import' && cur.length) {
        out.push(cur.join(' '))
        cur = []
      }
      if (x.t === ';') {
        out.push(cur.join(' '))
        cur = []
        continue
      }
      cur.push(x.t)
    }
    if (cur.length) out.push(cur.join(' '))
    return out.filter(Boolean)
  }
  const sa = stmts(a)
  const sb = stmts(b)
  if (!sa.length || !sa.every((s) => s.startsWith('import ')) || !sb.every((s) => s.startsWith('import '))) return false
  // names inside braces in any order too
  const canon = (s: string) =>
    s.replace(
      /\{([^}]*)\}/,
      (_m, inner: string) =>
        `{ ${inner
          .split(',')
          .map((x) => x.trim())
          .filter(Boolean)
          .sort()
          .join(' , ')} }`
    )
  return JSON.stringify(sa.map(canon).sort()) === JSON.stringify(sb.map(canon).sort())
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
function behaviourChange(a0: Tok[], b0: Tok[]): { yes: boolean; ops: boolean; sample: string[] } {
  // import / export-from statements are wiring, not behaviour
  const code = (list: Tok[]) => {
    const out: Tok[] = []
    let skip = false
    for (const x of list) {
      if (x.t === 'import') skip = true
      if (!skip) out.push(x)
      else if (x.t === ';' || x.t.startsWith('S:')) skip = false
    }
    return out
  }
  const a = code(a0)
  const b = code(b0)
  const count = new Map<string, number>()
  for (const x of a) count.set(x.t, (count.get(x.t) ?? 0) + 1)
  for (const x of b) count.set(x.t, (count.get(x.t) ?? 0) - 1)
  const diff = [...count.entries()].filter(([, n]) => n !== 0).map(([t]) => t)
  const hits = diff.filter((t) => BEHAVIOUR.has(t) || t.startsWith('S:') || t.startsWith('N:') || /^\d/.test(t))
  return {
    yes: hits.length > 0,
    ops: hits.some((t) => BEHAVIOUR.has(t) && !['true', 'false', 'null'].includes(t)),
    sample: hits.slice(0, 4).map((t) => (t.startsWith('S:') ? `'${t.slice(2, 30)}'` : t.startsWith('N:') ? t.slice(2) : t))
  }
}

// ---------- non-TS normalisation ----------
const normLine = (l: string) => l.replace(/\s+/g, '').replace(/["'`]/g, '').replace(/,$/, '')
const isCommentLine = (l: string) => /^\s*(\/\/|\/\*|\*|\*\/|<!--|-->|#)/.test(l) || /-->\s*$/.test(l)
function deepEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a as object)
  const kb = Object.keys(b as object)
  return ka.length === kb.length && ka.every((k) => deepEqual((a as any)[k], (b as any)[k]))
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

function blocksOf(f: TagInput): (Block & { old: DiffLine[]; neu: DiffLine[] })[] {
  const out: (Block & { old: DiffLine[]; neu: DiffLine[] })[] = []
  ;(f.hunks ?? []).forEach((hk, h) => {
    let cur: (Block & { old: DiffLine[]; neu: DiffLine[] }) | null = null
    hk.lines.forEach((l, i) => {
      if (l[0] === '+' || l[0] === '-' || (l[0] === '\\' && cur)) {
        if (!cur) cur = { h, from: i, to: i, tags: [], old: [], neu: [] }
        cur.to = i
        if (l[0] === '-') cur.old.push(l)
        if (l[0] === '+') cur.neu.push(l)
      } else if (cur) {
        out.push(cur)
        cur = null
      }
    })
    if (cur) out.push(cur)
  })
  return out
}
const text = (ls: DiffLine[]) => ls.map((l) => l[3]).join('\n')
const overlaps = (r: [number, number] | undefined, lines: number[]) => !!r && lines.some((n) => n >= r[0] && n <= r[1])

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
function typeChange(s: TagInput['symbols'][number]): { breaking: boolean; what: string } {
  const ms = (s.members ?? []).filter((m) => m.status !== 'unchanged')
  const removed = ms.filter((m) => m.status === 'removed').map((m) => m.name)
  const changed = ms.filter((m) => m.status === 'type-changed')
  const nowRequired = changed.filter((m) => /\?:/.test(m.base ?? '') && !/\?:/.test(m.head ?? '')).map((m) => m.name)
  const addedReq = ms
    .filter((m) => m.status === 'added' && m.kind !== 'variant' && !/\?:/.test(m.head ?? '') && s.kind !== 'enum')
    .map((m) => m.name)
  const added = ms.filter((m) => m.status === 'added').map((m) => m.name)
  if (removed.length) return { breaking: true, what: `removed ${removed.slice(0, 3).join(', ')}` }
  if (nowRequired.length) return { breaking: true, what: `${nowRequired.slice(0, 3).join(', ')} optional → required` }
  if (changed.length)
    return {
      breaking: true,
      what: `type of ${changed
        .slice(0, 3)
        .map((m) => m.name)
        .join(', ')} changed`
    }
  if (addedReq.length) return { breaking: true, what: `new required ${addedReq.slice(0, 3).join(', ')}` }
  if (added.length) return { breaking: false, what: `added ${added.slice(0, 3).join(', ')}` }
  return { breaking: false, what: 'changed' }
}

/** Parameters of a signature string such as `(a: A, b?: B): R`, by name and optionality. */
function params(sig: unknown): { name: string; opt: boolean }[] | null {
  if (typeof sig !== 'string') return null
  const m = /^\((.*)\)/s.exec(sig)
  if (!m) return null
  const out: string[] = []
  let depth = 0
  let cur = ''
  for (const ch of m[1]) {
    if ('([{<'.includes(ch)) depth++
    if (')]}>'.includes(ch)) depth--
    if (ch === ',' && depth === 0) {
      out.push(cur)
      cur = ''
    } else cur += ch
  }
  if (cur.trim()) out.push(cur)
  return out.map((p) => {
    const t = p.trim()
    return {
      name: t
        .replace(/^(public|private|protected|readonly)\s+/, '')
        .split(/[?:=]/)[0]
        .trim(),
      opt: /^[^:=]*\?/.test(t) || t.includes('=')
    }
  })
}
function signatureChange(base: unknown, head: unknown): { breaking: boolean; what: string } {
  const a = params(base)
  const b = params(head)
  if (!a || !b) return { breaking: true, what: 'signature changed' }
  const inserted = b.findIndex((p, i) => a[i]?.name !== p.name)
  if (b.length > a.length && inserted >= 0 && inserted < a.length)
    return { breaking: true, what: `parameter ${b[inserted].name} inserted at position ${inserted + 1}` }
  const removed = a.filter((p) => !b.some((q) => q.name === p.name)).map((p) => p.name)
  if (removed.length) return { breaking: true, what: `parameter ${removed.join(', ')} removed` }
  const newReq = b
    .slice(a.length)
    .filter((p) => !p.opt)
    .map((p) => p.name)
  if (newReq.length) return { breaking: true, what: `new required parameter ${newReq.join(', ')}` }
  if (b.length > a.length)
    return {
      breaking: false,
      what: `optional parameter ${b
        .slice(a.length)
        .map((p) => p.name)
        .join(', ')} added`
    }
  return { breaking: true, what: 'parameter or return types changed' }
}

/** A changed line of the block is part of the member's parameter list / return type. */
function inSignature(b: { old: DiffLine[]; neu: DiffLine[] }, m: { baseSig?: string; headSig?: string }) {
  if (!m.baseSig && !m.headSig) return true
  const sq = (x: string) => x.replace(/\s+/g, '')
  // a parameter line has a type or default (`x: T,`); a bare `x,` is a shorthand property in the body
  return [...b.old.map((l) => [l[3], m.baseSig]), ...b.neu.map((l) => [l[3], m.headSig])].some(([t, sig]) => {
    const line = sq(t!).replace(/,$/, '')
    const full = sq(sig ?? '')
    return !!line && /[:=()]/.test(line) && !!full && (full.includes(line) || line.includes(full))
  })
}

export function tagFile(f: TagInput, ctx: TagContext): FileTags {
  const off = new Set(ctx.rules.disable)
  const fileTags: Tag[] = []
  const add = (list: Tag[], t: Tag) => {
    if (!off.has(t.tag) && !list.some((x) => x.tag === t.tag && x.symbol === t.symbol)) list.push(t)
  }
  const rule = (tag: TagId, why: string) => add(fileTags, { tag, why, source: 'rule' })
  const p = f.path
  for (const r of ctx.rules.rules) if (r.path.test(p)) rule(r.tag, r.why)
  if (LOCKFILE.test(p)) rule('deps', 'lockfile')
  if (GENERATED.test(p)) rule('generated', 'generated file (path)')
  if (f.test) rule('tests', 'test file')
  if (CONFIG.test(p)) rule('config', 'config / build file')
  if (API_FILE.test(p) || DBT_MODEL.test(p) || ctx.rules.apiPaths.some((r) => r.test(p) && !/\.tsx?$/.test(p))) {
    const removedOnly = f.add === 0 && f.del > 0
    add(fileTags, {
      tag: 'api',
      why: `${/openapi|swagger/i.test(p) ? 'OpenAPI / Swagger' : /\.avsc$|avro/.test(p) ? 'Avro / Kafka schema' : /\.proto$/.test(p) ? 'protobuf' : /graphql|\.gql$/.test(p) ? 'GraphQL schema' : DBT_MODEL.test(p) ? 'dbt model' : 'contract file'}${removedOnly || f.status === 'deleted' ? ' (lines removed: may be breaking)' : f.del === 0 ? ' (additions only)' : ''}`,
      source: 'rule',
      ...(removedOnly || f.status === 'deleted' ? { breaking: true } : f.del === 0 ? { breaking: false } : {})
    })
  }
  if (DOCS.test(p) && f.lang !== 'ts') rule('comments', 'documentation file')
  if (f.status === 'renamed' && f.add === 0 && f.del === 0) rule('rename', `moved from ${f.oldPath} (same content)`)

  const blocks = blocksOf(f)
  const ts = ctx.ts as any
  // whole-file structural compare for JSON
  let jsonSame = false
  if (f.lang === 'json' && ctx.baseText != null && ctx.headText != null) {
    try {
      jsonSame = deepEqual(JSON.parse(ctx.baseText), JSON.parse(ctx.headText))
    } catch {
      jsonSame = false
    }
  }
  // package.json: which dependency entries changed
  let depKeys: Set<string> | null = null
  if (/(^|\/)package\.json$/.test(p) && ctx.baseText != null && ctx.headText != null) {
    try {
      const a = JSON.parse(ctx.baseText)
      const b = JSON.parse(ctx.headText)
      depKeys = new Set()
      for (const sec of ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions', 'pnpm'])
        for (const k of new Set([...Object.keys(a?.[sec] ?? {}), ...Object.keys(b?.[sec] ?? {})]))
          if (JSON.stringify(a?.[sec]?.[k]) !== JSON.stringify(b?.[sec]?.[k])) depKeys.add(k)
    } catch {
      depKeys = null
    }
  }
  const tsTokens = ts && f.lang === 'ts'
  // a whole hunk can be cosmetic while its blocks are not on their own (a line moved within it)
  const hunkCosmetic = new Map<number, Tag>()
  if (tsTokens)
    (f.hunks ?? []).forEach((hk, h) => {
      const old = hk.lines.filter((l) => l[0] === '-')
      const neu = hk.lines.filter((l) => l[0] === '+')
      if (!old.length || !neu.length) return
      const A = tokenize(ts, text(old))
      const B = tokenize(ts, text(neu))
      if (sameToks(A.code, B.code))
        hunkCosmetic.set(
          h,
          JSON.stringify(A.comments) === JSON.stringify(B.comments)
            ? { tag: 'formatting', why: 'same tokens across the hunk (lines moved or re-wrapped, quotes, trailing commas)', source: 'rule' }
            : { tag: 'comments', why: 'only comments / JSDoc changed in this hunk', source: 'rule' }
        )
      else if (sameImportSet(A.code, B.code))
        hunkCosmetic.set(h, { tag: 'formatting', why: 'same imports in another order', source: 'rule' })
    })

  for (const b of blocks) {
    const oldT = text(b.old)
    const newT = text(b.neu)
    const tag = (t: Tag) => add(b.tags, t)
    // ---- formatting / comments ----
    let cosmetic = false
    if (hunkCosmetic.has(b.h)) {
      cosmetic = true
      tag(hunkCosmetic.get(b.h)!)
    } else if (tsTokens) {
      const A = tokenize(ts, oldT)
      const B = tokenize(ts, newT)
      if (sameToks(A.code, B.code)) {
        cosmetic = true
        if (JSON.stringify(A.comments) === JSON.stringify(B.comments))
          tag({
            tag: 'formatting',
            why: 'same tokens at base and head (whitespace, line breaks, quotes or trailing commas)',
            source: 'rule'
          })
        else tag({ tag: 'comments', why: A.code.length ? 'only comments / JSDoc changed' : 'comment lines only', source: 'rule' })
      } else if (sameImportSet(A.code, B.code)) {
        cosmetic = true
        tag({ tag: 'formatting', why: 'same imports in another order', source: 'rule' })
      }
    } else if (jsonSame) {
      cosmetic = true
      tag({ tag: 'formatting', why: 'JSON parses to the same value at base and head', source: 'rule' })
    } else if (!f.binary) {
      const strip = (ls: DiffLine[]) =>
        ls
          .map((l) => l[3])
          .filter((t) => t.trim() && !isCommentLine(t))
          .map(normLine)
          .join('')
      const comm = (ls: DiffLine[]) =>
        ls
          .map((l) => l[3])
          .filter((t) => isCommentLine(t))
          .map(normLine)
          .join('\n')
      if (strip(b.old) === strip(b.neu)) {
        cosmetic = true
        if (comm(b.old) === comm(b.neu))
          tag({ tag: 'formatting', why: 'same text apart from whitespace, quotes and trailing commas', source: 'rule' })
        else tag({ tag: 'comments', why: 'only comment lines changed', source: 'rule' })
      }
    }
    // ---- dependencies inside package.json / pnpm catalogs ----
    if (!cosmetic && depKeys && depKeys.size && [...b.old, ...b.neu].some((l) => [...depKeys!].some((k) => l[3].includes(`"${k}"`))))
      tag({
        tag: 'deps',
        why: `dependency ${[...depKeys]
          .filter((k) => [...b.old, ...b.neu].some((l) => l[3].includes(`"${k}"`)))
          .slice(0, 3)
          .join(', ')} changed`,
        source: 'rule'
      })
    if (
      !cosmetic &&
      /(^|\/)pnpm-workspace\.ya?ml$/.test(p) &&
      [...b.old, ...b.neu].some((l) => /^\s+['"]?[@\w][\w@/.-]*['"]?\s*:\s*['"]?(\^|~|>=?|\d|catalog:|npm:|workspace:)/.test(l[3]))
    )
      tag({ tag: 'deps', why: 'catalog / dependency version changed', source: 'rule' })
    if (!cosmetic && /(^|\/)package\.json$/.test(p) && !b.tags.some((t) => t.tag === 'deps'))
      tag({ tag: 'config', why: 'package.json fields (scripts, exports, metadata) changed', source: 'rule' })
    if (cosmetic || !tsTokens || f.test) continue

    // ---- symbols: api contract and business logic ----
    const newLines = b.neu.map((l) => l[2]!).filter((n) => n != null)
    const oldLines = b.old.map((l) => l[1]!).filter((n) => n != null)
    const A = tokenize(ts, oldT).code
    const B = tokenize(ts, newT).code
    const publicFile = ctx.entry || API_PATH.test(p) || ctx.rules.apiPaths.some((r) => r.test(p))
    for (const s of f.symbols) {
      if (s.status === 'unchanged') continue
      const hit = overlaps(s.headRange, newLines) || overlaps(s.baseRange, oldLines)
      if (!hit) continue
      const isSchema =
        /schema$/i.test(s.name) ||
        /\.schema\.ts$/.test(p) ||
        /^z\./.test(String(s.meta?.call ?? '')) ||
        /\bz\.(object|string|number|enum|array|union|boolean|literal|nativeEnum)\b/.test(newT + oldT)
      const sig = s.metaChanges?.find((m) => m.key === 'signature')
      // -- routes / path definitions (Angular routes, lazy component maps): paths are URLs others use --
      const isRoutes = s.kind === 'routes' || (s.members ?? []).some((m) => m.name.startsWith('path: '))
      if (isRoutes) {
        for (const m of s.members ?? []) {
          if (m.status === 'unchanged' || !(overlaps(m.headRange, newLines) || overlaps(m.baseRange, oldLines) || m.status === 'removed'))
            continue
          if (m.status === 'added')
            tag({ tag: 'api', why: `route ${m.name} added (additive)`, source: 'rule', symbol: s.name, breaking: false })
          else if (m.status === 'removed')
            tag({ tag: 'api', why: `route ${m.name} removed (breaking)`, source: 'rule', symbol: s.name, breaking: true })
          else tag({ tag: 'logic', why: `route ${m.name} changed (guards, loaders or data)`, source: 'rule', symbol: s.name })
        }
        if (!(s.members ?? []).some((m) => m.status !== 'unchanged'))
          tag({ tag: 'api', why: `routes ${s.name} changed`, source: 'rule', symbol: s.name })
        continue
      }
      // -- api contract --
      if (s.exported) {
        if (s.status === 'removed')
          tag({ tag: 'api', why: `exported ${s.kind} ${s.name} removed`, source: 'rule', symbol: s.name, breaking: true })
        else if (s.status === 'added' && (publicFile || isSchema || s.kind === 'routes'))
          tag({ tag: 'api', why: `new exported ${s.kind} ${s.name} (additive)`, source: 'rule', symbol: s.name, breaking: false })
        else if (s.status === 'changed') {
          if (TYPE_KINDS.has(s.kind) && (publicFile || isSchema)) {
            const c = typeChange(s)
            tag({
              tag: 'api',
              why: `${s.kind} ${s.name}: ${c.what} (${c.breaking ? 'breaking' : 'additive'})`,
              source: 'rule',
              symbol: s.name,
              breaking: c.breaking
            })
          } else if (isSchema && s.kind === 'const') {
            const removedField = b.old.some((l) => /^\s*[\w$]+\s*:/.test(l[3]))
            const fieldLines = b.neu.filter((l) => /^\s*[\w$]+\s*:/.test(l[3]))
            const optionalOnly = fieldLines.length > 0 && fieldLines.every((l) => /\.(optional|nullish|nullable|default)\(/.test(l[3]))
            const picked = fieldLines.length > 0 && fieldLines.every((l) => /:\s*true,?\s*$/.test(l[3]))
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
              why: `validation schema ${s.name}: ${what}${breaking === true ? ' (breaking)' : breaking === false ? ' (additive)' : ''}`,
              source: 'rule',
              symbol: s.name,
              ...(breaking === undefined ? {} : { breaking })
            })
          } else if (sig) {
            const c = signatureChange(sig.base, sig.head)
            tag({
              tag: 'api',
              why: `exported ${s.kind} ${s.name}: ${c.what} (${c.breaking ? 'breaking' : 'additive'})${publicFile ? '' : ' — module API used by other files'}`,
              source: 'rule',
              symbol: s.name,
              breaking: c.breaking
            })
          }
          // class members: public method signatures, Angular inputs / outputs
          for (const m of s.members ?? []) {
            if (m.status === 'unchanged') continue
            if (!(overlaps(m.headRange, newLines) || overlaps(m.baseRange, oldLines))) continue
            if (['input', 'output', 'model'].includes(m.kind) && (publicFile || /^libs\//.test(p)))
              tag({
                tag: 'api',
                why: `component ${m.kind} ${m.name} ${m.status === 'added' ? 'added' : m.status === 'removed' ? 'removed' : 'changed'} (${m.status === 'removed' || m.status === 'type-changed' || (m.status === 'added' && /required/.test(m.head ?? '')) ? 'breaking' : 'additive'})`,
                source: 'rule',
                symbol: `${s.name}.${m.name}`,
                breaking: m.status === 'removed' || m.status === 'type-changed' || (m.status === 'added' && /required/.test(m.head ?? ''))
              })
            else if (m.kind === 'method' && m.status === 'type-changed' && !m.priv && !m.name.startsWith('#') && inSignature(b, m)) {
              const c = signatureChange(
                m.baseSig ?? (m.base ?? '').replace(/^[^(]*/, ''),
                m.headSig ?? (m.head ?? '').replace(/^[^(]*/, '')
              )
              tag({
                tag: 'api',
                why: `method ${s.name}.${m.name}: ${c.what} (${c.breaking ? 'breaking' : 'additive'})`,
                source: 'rule',
                symbol: `${s.name}.${m.name}`,
                breaking: c.breaking
              })
            } else if (m.kind === 'method' && m.status === 'removed' && !m.priv && !m.name.startsWith('#'))
              tag({
                tag: 'api',
                why: `method ${s.name}.${m.name} removed (breaking)`,
                source: 'rule',
                symbol: `${s.name}.${m.name}`,
                breaking: true
              })
          }
        }
      }
      // -- business logic: behaviour tokens changed inside code (not types, not schemas) --
      // a plain const (metadata, a value map) needs operators or keywords, not only changed strings
      // behaviour of this symbol's own lines only (an added file is one block for several symbols)
      const inR = (r: [number, number] | undefined, n: number | null) => !!r && n != null && n >= r[0] && n <= r[1]
      const own = behaviourChange(
        tokenize(ts, text(b.old.filter((l) => inR(s.baseRange, l[1])))).code,
        tokenize(ts, text(b.neu.filter((l) => inR(s.headRange, l[2])))).code
      )
      if (
        FN_KINDS.has(s.kind) &&
        !isSchema &&
        own.yes &&
        !((s.kind === 'const' || /^(create|define).*Handler$|^handler$/i.test(s.name)) && !own.ops)
      ) {
        const member = (s.members ?? []).find(
          (m) => m.status !== 'unchanged' && (overlaps(m.headRange, newLines) || overlaps(m.baseRange, oldLines))
        )
        tag({
          tag: 'logic',
          why: `${s.status === 'added' ? 'new behaviour' : 'behaviour changed'} in ${s.kind} ${s.name}${member ? `.${member.name}` : ''}: ${own.sample.join(' ')}`,
          source: 'rule',
          symbol: member ? `${s.name}.${member.name}` : s.name
        })
      }
    }
  }
  return { blocks: blocks.map(({ h, from, to, tags }) => ({ h, from, to, tags })), fileTags }
}

/** All tag ids of a file (file-level and per block). */
export function tagsOfFile(t: FileTags): Set<TagId> {
  return new Set([...t.fileTags.map((x) => x.tag), ...t.blocks.flatMap((b) => b.tags.map((x) => x.tag))])
}
