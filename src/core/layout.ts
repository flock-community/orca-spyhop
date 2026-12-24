// Column layouts for the map: which column (category) each changed file goes to, by small ordered
// rules. Built-in layouts are `frontend` (Angular/Nx: models, store, UI, lazy…) and `backend`
// (API → Services → Repository, then models, config/infra, tests, other). The plugin setting
// `layoutRules` (JSON) can override or extend them; `layout` forces one; auto picks per MR.

/**
 * A rule matches when every field it has matches (AND). Regexes are strings (case-insensitive):
 * - name: the file name; path: the whole repo path; dir: one directory segment (the deepest
 *   segment wins among consecutive dir rules); project / root: the Nx project name / its folder;
 *   content: the file's text at head (base for a deleted file), read only when needed.
 */
export type LayoutRule = {
  column: string
  why: string
  name?: string
  path?: string
  dir?: string
  project?: string
  root?: string
  content?: string
}
/** [id, label, review weight: lower is reviewed earlier] */
export type LayoutColumn = [id: string, label: string, weight: number]
export type Layout = {
  id: string
  label: string
  columns: LayoutColumn[]
  /** Left-to-right map columns; each holds one or more column ids stacked. `unchanged` = imported files. */
  cols: string[][]
  rules: LayoutRule[]
  /** Column for files no rule matched. */
  fallback: string
}

export const FRONTEND: Layout = {
  id: 'frontend',
  label: 'Frontend (Angular / Nx)',
  columns: [
    ['models', 'Models / types', 0],
    ['store', 'Store / services', 10],
    ['ui', 'UI components', 20],
    ['lazy', 'Lazy / feature / apps', 30],
    ['translations', 'Translations', 60],
    ['serialization', 'Content serialization', 70],
    ['mock', 'Mock server', 75],
    ['e2e', 'E2E', 85],
    ['other', 'Other', 80]
  ],
  cols: [['unchanged'], ['models'], ['store'], ['ui'], ['lazy'], ['translations', 'mock', 'e2e', 'other'], ['serialization']],
  rules: [
    { column: 'serialization', path: '(^|/)[^/]*-serialization/', why: 'folder *-serialization/ (CMS content items)' },
    { column: 'serialization', project: 'serialization', why: 'project name has "serialization"' },
    { column: 'translations', path: '/i18n/|translate', name: '\\.json$', why: 'i18n / translate JSON' },
    { column: 'mock', path: 'mock-?server|/mocks?/', why: 'mock server / mocks folder' },
    { column: 'e2e', path: '(^|/)(e2e|cypress)(/|-)|-e2e$|\\.feature$|step-definitions', why: 'e2e / cypress path' },
    { column: 'e2e', project: '-e2e$', why: 'project name ends in -e2e' },
    { column: 'models', project: '-models$', why: 'project name ends in -models' },
    { column: 'models', root: '/models/', why: 'project folder models/' },
    { column: 'store', project: '-(store|effects|entity|data-access)$', why: 'project name ends in -store/-effects/-entity/-data-access' },
    { column: 'store', root: '/(store|effects|entity)/', why: 'project folder store/effects/entity' },
    { column: 'ui', project: '-ui$', why: 'project name ends in -ui' },
    { column: 'ui', root: '/ui/', why: 'project folder ui/' },
    { column: 'lazy', project: '-lazy$', why: 'project name ends in -lazy' },
    { column: 'lazy', root: '/lazy/', why: 'project folder lazy/' },
    { column: 'lazy', path: '^apps/', why: 'under apps/' }
  ],
  fallback: 'other'
}

const IMPORT = (mods: string) => `(from|require\\()\\s*['"](${mods})`

export const BACKEND: Layout = {
  id: 'backend',
  label: 'Backend layers (API → Services → Repository)',
  columns: [
    ['api', 'API', 20],
    ['services', 'Services', 10],
    ['repository', 'Repository', 5],
    ['models', 'Models / types', 0],
    ['config', 'Config / infra', 70],
    ['tests', 'Tests', 90],
    ['other', 'Other', 80]
  ],
  cols: [['api'], ['services'], ['repository'], ['models'], ['config'], ['tests', 'other'], ['unchanged']],
  rules: [
    // tests and fixtures first: a spec next to a handler is still a test
    { column: 'tests', name: '\\.(spec|test|e2e-spec|int-spec)\\.[cm]?[tj]sx?$|\\.snap$', why: 'name *.spec / *.test / snapshot' },
    { column: 'tests', name: '\\.bru$', why: 'Bruno API request (*.bru)' },
    {
      column: 'tests',
      dir: '^(__mocks__|__snapshots__|__tests__|__fixtures__|test|tests|testing|mocks|fixtures|bruno|test-utils)$',
      why: 'folder __mocks__/ test/ bruno/ …'
    },
    // config / infra by file name, then folder
    {
      column: 'config',
      name: '^(serverless(\\..*)?\\.(ts|ya?ml|json)|cdk\\.json|project\\.json|package\\.json|nx\\.json|pnpm-(lock|workspace)\\.yaml|package-lock\\.json|tsconfig.*\\.json|jest\\.(config|preset)\\.[tj]s|eslint\\.config.*|\\.env.*|webpack.*\\.js|Dockerfile|docker-compose.*\\.ya?ml|\\.gitlab-ci.*\\.ya?ml)$',
      why: 'config file name (serverless, cdk.json, project.json, package.json, tsconfig…)'
    },
    { column: 'config', dir: '^(infra|stacks|cdk|deploy|deployment|\\.gitlab)$', why: 'folder infra/ stacks/ cdk/' },
    // API request/response validation models and storage / event schema packages, by package name
    { column: 'api', path: '(^|/)[^/]*-api-models/', why: 'package *-api-models (request/response validation)' },
    {
      column: 'repository',
      path: '(^|/)[^/]*-(avro|dbt|db|kafka)-models/',
      why: 'package *-avro-models / *-db-models (storage and event schemas)'
    },
    { column: 'repository', name: '(openapi|swagger)[^/]*\\.(json|ya?ml)$', why: 'OpenAPI / Swagger document' },
    // by file name
    {
      column: 'api',
      name: '(Handler|Controller|Routes?|Lambda)\\.[tj]s$|\\.(handler|controller|routes?|lambda)\\.[tj]s$',
      why: 'name *Handler / *Controller / *.handler.ts'
    },
    {
      column: 'repository',
      name: '(Repository|TableSchema|Entity|Migration)\\.[tj]s$|\\.(repository|entity|migration)\\.[tj]s$',
      why: 'name *Repository / *Entity / *TableSchema'
    },
    {
      column: 'services',
      name: '(Service|UseCase|Client|Mapper|Adapter|Gateway)\\.[tj]s$|\\.(service|use-?case|client|mapper|adapter|gateway)\\.[tj]s$',
      why: 'name *Service / *Mapper / *Client'
    },
    // by folder: the deepest matching folder wins among these
    {
      column: 'api',
      dir: '^(handlers?|api|apis|controllers?|routes?|lambdas?|presentation|http|endpoints?|jobs?)$',
      why: 'folder handlers/ api/ controllers/ routes/'
    },
    {
      column: 'services',
      dir: '^(services?|use-?cases|application|domain|mappers?|clients?|adapters|workflows|activities|commands|queries|integration)$',
      why: 'folder services/ mappers/ domain/ use-cases/'
    },
    {
      column: 'repository',
      dir: '^(repositor(y|ies)|db|database|dynamodb|dynamo|persistence|schemas?|migrations?|entities|dbt|avro|kafka|infrastructure)$',
      why: 'folder repositories/ dynamodb/ db/ schemas/ migrations/'
    },
    { column: 'models', dir: '^(models?|types|interfaces|enums?|dtos?|value-objects|contracts)$', why: 'folder models/ types/ enums/' },
    {
      column: 'models',
      name: '\\.(model|models|types?|interface|enum|dto|schema)\\.ts$|\\.d\\.ts$',
      why: 'name *.types / *.model / *.schema.ts'
    },
    // by content
    {
      column: 'repository',
      content: IMPORT(
        '@aws-sdk/(client|lib)-dynamodb|dynamodb-onetable|dynamodb-toolbox|dynamoose|pg|mysql2?|knex|typeorm|@prisma/client|kysely|mongodb|mongoose|oracledb'
      ),
      why: 'imports a DynamoDB / SQL client'
    },
    { column: 'api', content: 'export\\s+(const|async\\s+function|function)\\s+(handler|main)\\b', why: 'exports handler(event)' },
    {
      column: 'services',
      content: IMPORT('@aws-sdk/client-(lambda|sqs|sns|eventbridge|s3|secrets-manager)|axios|got|node-fetch|undici'),
      why: 'imports a client for another system'
    },
    { column: 'other', name: '\\.(md|mdx|svg|png|drawio)$', why: 'docs and images' }
  ],
  fallback: 'other'
}

export const BUILTIN_LAYOUTS: Layout[] = [FRONTEND, BACKEND]

type Compiled = { rule: LayoutRule; re: Partial<Record<'name' | 'path' | 'dir' | 'project' | 'root' | 'content', RegExp>> }
const compileCache = new WeakMap<Layout, Compiled[]>()
function compiled(layout: Layout): Compiled[] {
  let c = compileCache.get(layout)
  if (!c) {
    c = layout.rules.map((rule) => {
      const re: Compiled['re'] = {}
      for (const k of ['name', 'path', 'dir', 'project', 'root', 'content'] as const)
        if (rule[k]) re[k] = new RegExp(rule[k] as string, 'i')
      return { rule, re }
    })
    compileCache.set(layout, c)
  }
  return c
}

export type FileFacts = { path: string; project: string; root: string; content?: () => string | null }
export type Placement = { column: string; why: string }

/** The column of one file: rules in order; consecutive dir-only rules compete on the deepest folder. */
export function classify(f: FileFacts, layout: Layout): Placement {
  const rules = compiled(layout)
  const segs = f.path.split('/').slice(0, -1)
  const name = f.path.split('/').pop() ?? f.path
  let text: string | null | undefined
  const content = () => (text === undefined ? (text = f.content?.() ?? null) : text)
  const others = (c: Compiled, skipDir: boolean) =>
    (!c.re.name || c.re.name.test(name)) &&
    (!c.re.path || c.re.path.test(f.path)) &&
    (!c.re.project || c.re.project.test(f.project)) &&
    (!c.re.root || c.re.root.test(`${f.root}/`)) &&
    (skipDir || !c.re.dir || segs.some((s) => c.re.dir!.test(s))) &&
    (!c.re.content || (content() != null && c.re.content.test(content()!)))
  for (let i = 0; i < rules.length; i++) {
    const c = rules[i]
    if (c.re.dir && Object.keys(c.re).length === 1) {
      // a run of folder-only rules: the deepest matching folder decides
      let j = i
      while (j < rules.length && rules[j].re.dir && Object.keys(rules[j].re).length === 1) j++
      let best: { depth: number; c: Compiled; seg: string } | null = null
      for (let k = i; k < j; k++) {
        for (let d = segs.length - 1; d >= 0; d--) {
          if (rules[k].re.dir!.test(segs[d])) {
            if (!best || d > best.depth) best = { depth: d, c: rules[k], seg: segs[d] }
            break
          }
        }
      }
      if (best) return { column: best.c.rule.column, why: `${best.c.rule.why} (${best.seg}/)` }
      i = j - 1
      continue
    }
    if (others(c, false)) return { column: c.rule.column, why: c.rule.why }
  }
  return { column: layout.fallback, why: 'no rule matched' }
}

const FRONTEND_HINT =
  /\.component\.(ts|html|s?css)$|\.(store|reducer|effects|selectors|actions|directive|pipe)\.ts$|\.stories\.ts$|(^|\/)libs\/.*\/(ui|lazy|feature)\/|\/i18n\/.*\.json$|(^|\/)[^/]*-serialization\//
const BACKEND_HINT =
  /(^|\/)(handlers?|controllers?|repositor(y|ies)|dynamodb|infra|stacks|mappers|use-?cases)\/|(Handler|Repository|Service|Mapper)\.ts$|(^|\/)serverless\.(ts|ya?ml)$|(^|\/)cdk\.json$|\.bru$/

export type LayoutSettings = { layout?: string | null; layoutRules?: string | null }
export type ChosenLayout = { layout: Layout; why: string; warnings: string[] }

/** Built-ins with the `layoutRules` setting applied: a JSON object or array of
 *  `{ id, label?, columns?, cols?, rules?, prependRules?, fallback?, projects? }`; `projects` lists
 *  GitLab project paths (or regexes) that always use that layout. */
export function layoutsFrom(settingsJson?: string | null): { layouts: Layout[]; byProject: [RegExp, string][]; warnings: string[] } {
  const layouts = BUILTIN_LAYOUTS.map((l) => ({ ...l }))
  const byProject: [RegExp, string][] = [] // no built-in project mapping: map yours with `projects` in layoutRules
  const warnings: string[] = []
  if (!settingsJson?.trim()) return { layouts, byProject, warnings }
  let parsed: unknown
  try {
    parsed = JSON.parse(settingsJson)
  } catch (e) {
    return { layouts, byProject, warnings: [`layoutRules setting is not JSON (${(e as Error).message}); using the built-in layouts.`] }
  }
  for (const o of (Array.isArray(parsed) ? parsed : [parsed]) as Record<string, unknown>[]) {
    if (o && typeof o === 'object' && 'tags' in o && typeof o.id !== 'string') continue // change-kind rules: core/tags.ts
    if (!o || typeof o.id !== 'string') {
      warnings.push('layoutRules: every entry needs an "id" (frontend, backend or a new one).')
      continue
    }
    const rulesOk = (x: unknown): x is LayoutRule[] => Array.isArray(x) && x.every((r) => r && typeof r.column === 'string')
    try {
      for (const r of [...((o.rules as LayoutRule[]) ?? []), ...((o.prependRules as LayoutRule[]) ?? [])])
        for (const k of ['name', 'path', 'dir', 'project', 'root', 'content'] as const) if (r[k]) new RegExp(r[k] as string)
    } catch (e) {
      warnings.push(`layoutRules "${o.id}": bad regex (${(e as Error).message}).`)
      continue
    }
    const base = layouts.find((l) => l.id === o.id)
    const next: Layout = {
      id: o.id,
      label: typeof o.label === 'string' ? o.label : (base?.label ?? o.id),
      columns: Array.isArray(o.columns) ? (o.columns as LayoutColumn[]) : (base?.columns ?? [['other', 'Other', 80]]),
      cols: Array.isArray(o.cols) ? (o.cols as string[][]) : (base?.cols ?? [['other'], ['unchanged']]),
      rules: [...(rulesOk(o.prependRules) ? o.prependRules : []), ...(rulesOk(o.rules) ? o.rules : (base?.rules ?? []))].map((r) => ({
        ...r,
        why: r.why || 'custom rule'
      })),
      fallback: typeof o.fallback === 'string' ? o.fallback : (base?.fallback ?? 'other')
    }
    if (base) layouts[layouts.indexOf(base)] = next
    else layouts.push(next)
    if (Array.isArray(o.projects))
      for (const p of o.projects)
        if (typeof p === 'string')
          byProject.unshift([new RegExp(p.includes('/') && !/[\\^$*+?()[\]{}|]/.test(p) ? `^${p.replace(/[.]/g, '\\.')}$` : p, 'i'), o.id])
  }
  return { layouts, byProject, warnings }
}

/** Picks the layout: the `layout` setting, else a project mapping, else by the MR's changed files. */
export function chooseLayout(paths: string[], projectPath: string | null, settings: LayoutSettings = {}): ChosenLayout {
  const { layouts, byProject, warnings } = layoutsFrom(settings.layoutRules)
  const byId = (id: string) => layouts.find((l) => l.id === id)
  const forced = settings.layout && settings.layout !== 'auto' ? byId(settings.layout) : undefined
  if (settings.layout && settings.layout !== 'auto' && !forced)
    warnings.push(`layout setting "${settings.layout}" is not a known layout; choosing automatically.`)
  if (forced) return { layout: forced, why: `layout setting: ${forced.id}`, warnings }
  if (projectPath) {
    for (const [re, id] of byProject) {
      const l = byId(id)
      if (l && re.test(projectPath)) return { layout: l, why: `project ${projectPath} uses the ${l.id} layout`, warnings }
    }
  }
  const fe = paths.filter((p) => FRONTEND_HINT.test(p)).length
  const be = paths.filter((p) => BACKEND_HINT.test(p)).length
  const layout = be > fe ? byId('backend')! : byId('frontend')!
  return { layout, why: `changed files look ${layout.id} (${fe} frontend-like, ${be} backend-like)`, warnings }
}
