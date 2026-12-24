// Shapes shared by the worker, the model builder and the panel (the panel reads the same JSON).

export type FileStatus = 'added' | 'changed' | 'deleted' | 'renamed'
export type DiffLine = [sign: '+' | '-' | ' ' | '\\', oldLine: number | null, newLine: number | null, text: string]

export type MrInfo = {
  iid: number
  title: string
  url: string
  source: string
  target: string
  state: string
  draft: boolean
  author: string | null
  projectId: number | null
  projectPath: string
  /** Which host the request is on (absent in models cached before 0.8: GitLab). */
  provider?: 'gitlab' | 'github'
}

export type BuildInput = {
  /** The TypeScript compiler module; null builds a files-only model (no symbols, no import edges). */
  ts: unknown | null
  base: string
  head: string
  startSha?: string
  mode: 'mr' | 'branch'
  mr?: MrInfo | null
  /** Runs git with these arguments in the repository and returns stdout; throws on failure. */
  git: (args: string[]) => string
  /** Change-kind rules (from the layoutRules setting's `tags` entry). */
  tagRules?: import('./tags.ts').TagRules
  /** Draw imports through barrel files (index.ts) instead of to the file that declares the name. */
  showBarrels?: boolean
  /** Column layout; default frontend. */
  layout?: import('./layout.ts').ChosenLayout | null
}

export type ModelFile = {
  id: string
  status: FileStatus
  similarity?: number
  oldPath: string | null
  path: string
  add: number
  del: number
  binary: boolean
  hunks?: { header: string; lines: DiffLine[] }[]
  project: string
  projectRoot: string
  category: string
  /** Which layout rule put the file in its column. */
  rule: string
  test: boolean
  lang: string
  stories: boolean
  order: number
  symbols: ModelSymbol[]
  /** What kind of change each block is (core/tags.ts). */
  tags?: import('./tags.ts').FileTags
}

export type ModelSymbol = {
  name: string
  kind: string
  status: 'added' | 'changed' | 'removed' | 'unchanged'
  exported?: boolean
  meta: Record<string, unknown>
  metaChanges: { key: string; base: unknown; head: unknown }[]
  members: {
    name: string
    kind: string
    status: string
    base?: string
    head?: string
    headRange?: [number, number]
    baseRange?: [number, number]
  }[]
  headRange?: [number, number]
  baseRange?: [number, number]
}

export type ReviewModel = {
  modelVersion: number
  generatedAt: string
  mode: 'mr' | 'branch'
  /** false: files-only model, built without a TypeScript compiler. */
  symbols: boolean
  mr: MrInfo | null
  refs: { base: string; head: string; mergeBase: string; start: string }
  totals: { files: number; add: number; del: number }
  statCheck: { shortstat: string; ok: boolean; hunks: boolean }
  categories: [string, string][]
  layoutColumns: [string, string, number][]
  layout: { id: string; label: string; cols: string[][]; why: string; warnings: string[] }
  files: ModelFile[]
  external: {
    id: string
    path: string
    project: string
    projectRoot: string
    category: 'unchanged'
    status: 'unchanged'
    names: string[]
  }[]
  edges: { from: string; to: string; kind: string; names: string[] }[]
  /** Imports of changed files that look internal (relative, a tsconfig alias, a workspace scope) but resolve to no file. */
  unresolved: { file: string; spec: string; why: string }[]
  unclassified: { file: string; what: string }[]
}
