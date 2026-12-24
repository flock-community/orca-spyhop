// AI risk analysis of an MR: builds a prompt from the model (title, description, per-file diff with
// its column, changed symbols, import edges), runs a local headless Claude Code (`claude -p`, the
// owner's own login, no tools) per chunk, validates the JSON, retries once, caches per head SHA.
// Never runs by itself: only when the panel's "Analyse risks" button asks.
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findBinary, ReviewError } from './exec.ts'
import type { ModelFile, ReviewModel } from './types.ts'

export const PROMPT_VERSION = 3
export type Risk = 'high' | 'medium' | 'low'
export type Reason = { text: string; lines: number[]; side: 'new' | 'old'; kind?: ReasonKind }
export type ReasonKind = 'logic' | 'api' | 'security' | 'data' | 'performance' | 'other'
const REASON_KINDS = ['logic', 'api', 'security', 'data', 'performance', 'other']
/** One distinct risk in a file (prompt version 3). Older results have `reasons` instead; the panel converts them. */
export type Finding = {
  severity: Risk
  /** The line range it is about, on the new (or, for removed lines, the old) side; null: the whole file. */
  lines: { start: number; end: number; side: 'new' | 'old' } | null
  title: string
  risk: string
  why: string
  check: string
  confidence: 'high' | 'medium' | 'low'
  kind?: ReasonKind
}
export type FileRisk = { path: string; risk: Risk; findings?: Finding[]; reasons?: Reason[] }
export type RiskSettings = {
  model: string
  effort: string
  /** Characters of diff per claude call. */
  chunkChars: number
  /** Characters of diff over the whole MR; files past it are skipped and listed. */
  maxChars: number
  timeoutSec: number
  maxBudgetUsd: number
  claudePath: string | null
}
export const DEFAULT_RISK_SETTINGS: RiskSettings = {
  model: 'claude-sonnet-5-5',
  effort: '',
  chunkChars: 120_000,
  maxChars: 400_000,
  timeoutSec: 300,
  maxBudgetUsd: 0,
  claudePath: null
}

export type RiskResult = {
  version: number
  key: string
  model: string
  effort: string
  head: string
  base: string
  ranAt: string
  ms: number
  summary: string
  files: FileRisk[]
  skipped: { path: string; why: string }[]
  /** Chunks that failed twice (bad JSON, error); their files have no rating. */
  failed: { files: string[]; error: string; code?: string }[]
  chunks: number
  costUsd: number | null
}

// ---------- input ----------

export type MrText = { title: string; description: string }
export type ChunkFile = { file: ModelFile; text: string }
export type Plan = { chunks: ChunkFile[][]; skipped: { path: string; why: string }[]; chars: number }

const LOCK = /(^|\/)(package-lock\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb|Cargo\.lock|poetry\.lock|composer\.lock|Gemfile\.lock)$/
const GENERATED = /\.(snap|min\.js|map)$|(^|\/)__snapshots__\//
const PER_FILE_MAX = 40_000

/** A file's part of the prompt: header, column, symbols, imports, then the numbered diff. */
export function fileText(m: ReviewModel, f: ModelFile, catLabel: Record<string, string>): string {
  const head = [`### FILE ${f.path}`]
  head.push(
    `status: ${f.status}${f.oldPath && f.oldPath !== f.path ? ` (from ${f.oldPath})` : ''} · column: ${catLabel[f.category] ?? f.category} · project: ${f.project} · +${f.add} -${f.del}${f.test ? ' · test' : ''}`
  )
  const syms = (f.symbols ?? []).filter((s) => s.status !== 'unchanged')
  if (syms.length)
    head.push(
      `symbols: ${syms
        .map(
          (s) =>
            `${s.status} ${s.kind} ${s.name}${
              s.members?.some((x) => x.status !== 'unchanged')
                ? ` (members: ${s.members
                    .filter((x) => x.status !== 'unchanged')
                    .map((x) => `${x.status} ${x.name}`)
                    .join(', ')})`
                : ''
            }`
        )
        .join('; ')}`
    )
  const out = m.edges.filter((e) => e.from === f.id).map((e) => e.to.replace(/^ext:/, ''))
  const inc = m.edges.filter((e) => e.to === f.id).map((e) => e.from)
  if (out.length) head.push(`imports: ${out.slice(0, 20).join(', ')}`)
  if (inc.length) head.push(`imported by: ${inc.slice(0, 20).join(', ')}`)
  const body: string[] = []
  if (f.binary) body.push('(binary file)')
  for (const h of f.hunks ?? []) {
    body.push(h.header)
    for (const l of h.lines) {
      if (l[0] === '+') body.push(`+${l[2]}| ${l[3]}`)
      else if (l[0] === '-') body.push(`-o${l[1]}| ${l[3]}`)
      else if (l[0] === ' ') body.push(` ${l[2]}| ${l[3]}`)
      else body.push(l[3])
    }
  }
  let diff = body.join('\n')
  if (diff.length > PER_FILE_MAX) diff = `${diff.slice(0, PER_FILE_MAX)}\n… (diff cut at ${PER_FILE_MAX} characters)`
  return `${head.join('\n')}\n${diff}\n`
}

/**
 * Chunks by column (files of one column stay together where they fit), within `chunkChars` each and
 * `maxChars` in all. Lockfiles, snapshots and binaries are skipped first; then, when over the
 * total, tests and translations, then the files latest in the review order.
 */
export function planChunks(m: ReviewModel, s: Pick<RiskSettings, 'chunkChars' | 'maxChars'>): Plan {
  const catLabel = Object.fromEntries(m.categories)
  const skipped: Plan['skipped'] = []
  const cands: ChunkFile[] = []
  for (const f of m.files) {
    if (LOCK.test(f.path)) skipped.push({ path: f.path, why: 'lockfile' })
    else if (GENERATED.test(f.path)) skipped.push({ path: f.path, why: 'generated / snapshot' })
    else if (f.binary) skipped.push({ path: f.path, why: 'binary' })
    else if (!(f.hunks ?? []).length && f.status !== 'renamed') skipped.push({ path: f.path, why: 'no diff' })
    else cands.push({ file: f, text: fileText(m, f, catLabel) })
  }
  const low = (c: ChunkFile) => (c.file.test || ['translations', 'serialization', 'mock', 'e2e', 'tests'].includes(c.file.category) ? 1 : 0)
  const keepOrder = [...cands].sort((a, b) => low(a) - low(b) || (a.file.order || 1e9) - (b.file.order || 1e9))
  let total = 0
  const kept = new Set<ChunkFile>()
  for (const c of keepOrder) {
    if (total + c.text.length > s.maxChars)
      skipped.push({ path: c.file.path, why: `over the ${s.maxChars.toLocaleString('en')}-character limit` })
    else {
      kept.add(c)
      total += c.text.length
    }
  }
  // column order of the layout, then review order inside a column
  const colIndex = new Map<string, number>()
  m.layoutColumns.forEach(([id], i) => colIndex.set(id, i))
  const sorted = cands
    .filter((c) => kept.has(c))
    .sort(
      (a, b) =>
        (colIndex.get(a.file.category) ?? 99) - (colIndex.get(b.file.category) ?? 99) || (a.file.order || 1e9) - (b.file.order || 1e9)
    )
  const chunks: ChunkFile[][] = []
  let cur: ChunkFile[] = []
  let curLen = 0
  let curCol: string | null = null
  for (const c of sorted) {
    const newCol = curCol !== null && c.file.category !== curCol
    // start a new chunk when it would overflow, or at a column change once the chunk is half full
    if (cur.length && (curLen + c.text.length > s.chunkChars || (newCol && curLen > s.chunkChars / 2))) {
      chunks.push(cur)
      cur = []
      curLen = 0
    }
    cur.push(c)
    curLen += c.text.length
    curCol = c.file.category
  }
  if (cur.length) chunks.push(cur)
  return { chunks, skipped, chars: total }
}

export const SYSTEM_PROMPT = [
  'You review a GitLab merge request for risk: where a reviewer should look hardest because a change could break behaviour, data, security, performance or other code or systems that depend on it.',
  'You only get the text in the message. You have no tools. Do not ask questions.',
  'Rate every file listed under FILES TO RATE: "high" (likely to cause a bug, outage, data loss, security issue or a breaking API/contract change), "medium" (non-trivial logic, edge cases, shared code, config with impact), or "low" (trivial, cosmetic, tests, renames, generated). The file risk is its most severe finding.',
  'findings: one per DISTINCT risk, at most 3 per file, most severe first. Never repeat the same point for several lines: one finding covers its whole line range. A low-risk file may have no findings.',
  'Each finding: severity; lines {start, end, side} = the smallest line range it is about (start = end for one line; side "old" only for removed lines, else "new"), or null when it is about the whole file; title = at most 8 words; risk = one sentence on what can go wrong; why = the evidence in this diff (name the function, condition, field or value); check = what the reviewer should verify, concrete; confidence = how sure you are.',
  'If the risk depends on something outside the diff (an enum or type in another package, a lambda name, a config value, a consumer), say exactly what to look up and where in "check". No vague statements such as "verify this is correct".',
  'Lines are written "+12| code" (added, new line 12), " 12| code" (unchanged, new line 12) or "-o12| code" (removed, old line 12).',
  'kind per finding: "logic" when it is about business logic (conditions, calculations, value mapping, state transitions) that changes behaviour, "api" for a contract other code or systems depend on, else "security", "data", "performance" or "other".',
  'summary: 2-4 sentences on the overall risk of this part of the MR and what to check first.',
  'Answer only with the JSON the schema asks for.'
].join('\n')

const SEVERITY = ['high', 'medium', 'low']
export const RISK_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['summary', 'files'],
  properties: {
    summary: { type: 'string' },
    files: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['path', 'risk', 'findings'],
        properties: {
          path: { type: 'string' },
          risk: { type: 'string', enum: SEVERITY },
          findings: {
            type: 'array',
            maxItems: 3,
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['severity', 'lines', 'title', 'risk', 'why', 'check', 'confidence', 'kind'],
              properties: {
                severity: { type: 'string', enum: SEVERITY },
                lines: {
                  anyOf: [
                    { type: 'null' },
                    {
                      type: 'object',
                      additionalProperties: false,
                      required: ['start', 'end', 'side'],
                      properties: { start: { type: 'integer' }, end: { type: 'integer' }, side: { type: 'string', enum: ['new', 'old'] } }
                    }
                  ]
                },
                title: { type: 'string' },
                risk: { type: 'string' },
                why: { type: 'string' },
                check: { type: 'string' },
                confidence: { type: 'string', enum: SEVERITY },
                kind: { type: 'string', enum: REASON_KINDS }
              }
            }
          }
        }
      }
    }
  }
} as const

export function chunkPrompt(m: ReviewModel, mr: MrText, chunk: ChunkFile[], index: number, count: number, plan: Plan): string {
  const catLabel = Object.fromEntries(m.categories)
  const desc = (mr.description || '(no description)').slice(0, 6000)
  const others = m.files.filter((f) => !chunk.some((c) => c.file === f))
  return [
    `# Merge request: ${mr.title}`,
    `## Description\n${desc}`,
    `## Size\n${m.totals.files} files, +${m.totals.add} -${m.totals.del}. This is part ${index + 1} of ${count}.`,
    others.length
      ? `## Other changed files (context only, not to rate)\n${others
          .slice(0, 200)
          .map((f) => `- ${f.path} (${catLabel[f.category] ?? f.category}, ${f.status})`)
          .join(
            '\n'
          )}${plan.skipped.length ? `\n(${plan.skipped.length} files are not analysed: lockfiles, generated or over the size limit.)` : ''}`
      : '',
    `## FILES TO RATE\n${chunk.map((c) => `- ${c.file.path}`).join('\n')}`,
    `## Diffs\n${chunk.map((c) => c.text).join('\n')}`
  ]
    .filter(Boolean)
    .join('\n\n')
}

// ---------- output ----------

export type ChunkAnswer = { summary: string; files: FileRisk[] }

/** Checks the shape; keeps only files that were asked for. Throws a short reason on bad output. */
const words = (t: string) =>
  new Set(
    t
      .toLowerCase()
      .replace(/[^a-z0-9_ ]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2)
  )
/** Near-identical texts: most of their words shared (Jaccard). */
export function similar(a: string, b: string, threshold = 0.7) {
  const A = words(a)
  const B = words(b)
  if (!A.size || !B.size) return a.trim().toLowerCase() === b.trim().toLowerCase()
  let both = 0
  for (const w of A) if (B.has(w)) both++
  return both / (A.size + B.size - both) >= threshold
}
const RANK: Record<string, number> = { high: 0, medium: 1, low: 2 }
/** One finding per distinct risk: identical or near-identical ones merge (wider range, higher severity). */
export function dedupeFindings(list: Finding[]): Finding[] {
  const out: Finding[] = []
  for (const f of list) {
    const same = out.find(
      (o) => similar(`${o.title} ${o.risk}`, `${f.title} ${f.risk}`) && (!o.lines || !f.lines || o.lines.side === f.lines.side)
    )
    if (!same) {
      out.push({ ...f })
      continue
    }
    if (RANK[f.severity] < RANK[same.severity]) same.severity = f.severity
    if (same.lines && f.lines)
      same.lines = { side: same.lines.side, start: Math.min(same.lines.start, f.lines.start), end: Math.max(same.lines.end, f.lines.end) }
    else same.lines = same.lines ?? f.lines
  }
  return out.sort((a, b) => RANK[a.severity] - RANK[b.severity])
}

/** Checks the shape; keeps only files that were asked for. Throws a short reason on bad output. */
export function validateAnswer(raw: unknown, asked: string[]): ChunkAnswer {
  const o = raw as { summary?: unknown; files?: unknown }
  if (!o || typeof o !== 'object') throw new Error('not a JSON object')
  if (typeof o.summary !== 'string') throw new Error('summary is missing')
  if (!Array.isArray(o.files)) throw new Error('files is not a list')
  const askedSet = new Set(asked)
  const files: FileRisk[] = []
  const str = (v: unknown, max = 400) => (typeof v === 'string' ? v.trim().slice(0, max) : '')
  for (const f of o.files as Record<string, unknown>[]) {
    if (!f || typeof f.path !== 'string') throw new Error('a file has no path')
    if (!SEVERITY.includes(f.risk as string)) throw new Error(`bad risk for ${f.path}`)
    if (!Array.isArray(f.findings)) throw new Error(`no findings list for ${f.path}`)
    const p = askedSet.has(f.path) ? f.path : asked.find((a) => a.endsWith(`/${f.path}`) || (f.path as string).endsWith(`/${a}`))
    if (!p) continue
    const findings: Finding[] = (f.findings as Record<string, any>[]).slice(0, 5).map((x) => {
      if (!x || !str(x.title) || !str(x.risk)) throw new Error(`a finding for ${f.path} has no title or risk`)
      if (!SEVERITY.includes(x.severity)) throw new Error(`bad severity for ${f.path}`)
      let lines: Finding['lines'] = null
      const l = x.lines
      if (l && Number.isInteger(l.start) && l.start > 0) {
        const end = Number.isInteger(l.end) && l.end >= l.start ? l.end : l.start
        lines = { start: l.start, end: Math.min(end, l.start + 400), side: l.side === 'old' ? 'old' : 'new' }
      }
      return {
        severity: x.severity,
        lines,
        title: str(x.title, 80).split(/\s+/).slice(0, 10).join(' '),
        risk: str(x.risk),
        why: str(x.why),
        check: str(x.check),
        confidence: SEVERITY.includes(x.confidence) ? x.confidence : 'medium',
        ...(REASON_KINDS.includes(x.kind) ? { kind: x.kind } : {})
      }
    })
    const deduped = dedupeFindings(findings).slice(0, 3)
    // the file risk is at least its most severe finding
    const worst = deduped.length ? deduped[0].severity : (f.risk as Risk)
    files.push({ path: p, risk: RANK[worst] < RANK[f.risk as string] ? worst : (f.risk as Risk), findings: deduped })
  }
  if (!files.length && asked.length) throw new Error('no file of the chunk was rated')
  return { summary: o.summary.trim(), files }
}

/** `claude -p --output-format json` prints one result object; the answer is `structured_output`
 *  (with --json-schema) or the `result` text. */
export function parseClaudeOutput(stdout: string): { answer: unknown; costUsd: number | null } {
  let outer: Record<string, unknown>
  try {
    outer = JSON.parse(stdout.trim())
  } catch {
    throw new Error('claude did not print JSON')
  }
  if (outer.is_error || (outer.subtype && outer.subtype !== 'success'))
    throw new Error(`claude: ${String(outer.result ?? outer.subtype ?? 'error').slice(0, 300)}`)
  const cost = typeof outer.total_cost_usd === 'number' ? outer.total_cost_usd : null
  if (outer.structured_output && typeof outer.structured_output === 'object') return { answer: outer.structured_output, costUsd: cost }
  const text = String(outer.result ?? '')
  const m = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  try {
    return { answer: JSON.parse(m ? m[1] : text), costUsd: cost }
  } catch {
    throw new Error('the answer was not valid JSON')
  }
}

// ---------- running claude ----------

/** Runs one headless call; resolves stdout. Rejects with code 'timeout' / 'cancelled' / 'claude_failed'. */
export type ClaudeRunner = (args: string[], stdin: string, opts: { signal: AbortSignal; timeoutMs: number }) => Promise<string>

export function claudeArgs(s: RiskSettings): string[] {
  const args = [
    '-p',
    '--output-format',
    'json',
    '--model',
    s.model,
    // no tools at all: it only reads what we send
    '--tools',
    '',
    '--strict-mcp-config',
    '--setting-sources',
    '',
    '--disable-slash-commands',
    '--no-session-persistence',
    '--max-turns',
    '3',
    '--system-prompt',
    SYSTEM_PROMPT,
    '--json-schema',
    JSON.stringify(RISK_SCHEMA)
  ]
  if (s.effort) args.push('--effort', s.effort)
  if (s.maxBudgetUsd > 0) args.push('--max-budget-usd', String(s.maxBudgetUsd))
  return args
}

export function makeClaudeRunner(claudePath: string | null): ClaudeRunner {
  return (args, stdin, { signal, timeoutMs }) =>
    new Promise((resolve, reject) => {
      const exe =
        claudePath ??
        findBinary('claude', null) ??
        (fs.existsSync(path.join(os.homedir(), '.claude', 'local', 'claude'))
          ? path.join(os.homedir(), '.claude', 'local', 'claude')
          : null)
      if (!exe)
        return reject(
          new ReviewError(
            'claude_missing',
            'Could not find the `claude` command (Claude Code).',
            'Install Claude Code and log in (`claude` once in a terminal), or set its path in the plugin settings.'
          )
        )
      if (signal.aborted) return reject(new ReviewError('cancelled', 'Cancelled.'))
      // An empty folder as cwd: no project CLAUDE.md or settings get pulled in.
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-claude-'))
      const env: Record<string, string | undefined> = {
        ...process.env,
        PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin'].filter(Boolean).join(path.delimiter)
      }
      delete env.CLAUDECODE
      delete env.CLAUDE_CODE_ENTRYPOINT
      const child = spawn(exe, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      let done = false
      const finish = (fn: () => void) => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        fs.rmSync(cwd, { recursive: true, force: true })
        fn()
      }
      const kill = () => {
        try {
          child.kill('SIGTERM')
          setTimeout(() => child.exitCode === null && child.kill('SIGKILL'), 2000).unref?.()
        } catch {
          // already gone
        }
      }
      const onAbort = () => {
        kill()
        finish(() => reject(new ReviewError('cancelled', 'Cancelled.')))
      }
      const timer = setTimeout(() => {
        kill()
        finish(() =>
          reject(
            new ReviewError(
              'timeout',
              `claude did not answer within ${Math.round(timeoutMs / 1000)} s.`,
              'Raise the time limit in the plugin settings, or lower the chunk size.'
            )
          )
        )
      }, timeoutMs)
      signal.addEventListener('abort', onAbort)
      child.stdout.on('data', (d) => (out += d))
      child.stderr.on('data', (d) => (err += d))
      child.on('error', (e) => finish(() => reject(new ReviewError('claude_failed', `Could not start claude: ${e.message}`))))
      child.on('close', (code) => {
        if (code === 0 || out.trim().startsWith('{')) finish(() => resolve(out))
        else
          finish(() =>
            reject(
              new ReviewError(
                'claude_failed',
                `claude exited with ${code}: ${(err || out).trim().slice(0, 400)}`,
                /log ?in|auth/i.test(err) ? 'Run `claude` once in a terminal and log in.' : undefined
              )
            )
          )
      })
      child.stdin.on('error', () => {})
      child.stdin.end(stdin)
    })
}

// ---------- the whole run ----------

export type Progress = { stage: string; done: number; total: number }

export async function analyse(opts: {
  model: ReviewModel
  mr: MrText
  settings: RiskSettings
  runner: ClaudeRunner
  signal: AbortSignal
  key: string
  onProgress?: (p: Progress) => void
  parallel?: number
}): Promise<RiskResult> {
  const t0 = Date.now()
  const { model: m, settings: s } = opts
  const plan = planChunks(m, s)
  const total = plan.chunks.length
  const args = claudeArgs(s)
  const timeoutMs = Math.max(10, s.timeoutSec) * 1000
  let done = 0
  let cost = 0
  let costKnown = false
  const answers: (ChunkAnswer | null)[] = new Array(total).fill(null)
  const failed: RiskResult['failed'] = []
  opts.onProgress?.({ stage: `Sending ${total} part${total === 1 ? '' : 's'} to ${s.model}`, done: 0, total })

  async function one(i: number) {
    const chunk = plan.chunks[i]
    const asked = chunk.map((c) => c.file.path)
    const prompt = chunkPrompt(m, opts.mr, chunk, i, total, plan)
    let lastErr = ''
    for (let attempt = 0; attempt < 2; attempt++) {
      if (opts.signal.aborted) throw new ReviewError('cancelled', 'Cancelled.')
      const text =
        attempt === 0
          ? prompt
          : `${prompt}\n\nYour previous answer was invalid (${lastErr}). Answer again with only the JSON the schema asks for, rating every file under FILES TO RATE.`
      try {
        const stdout = await opts.runner(args, text, { signal: opts.signal, timeoutMs })
        const parsed = parseClaudeOutput(stdout)
        if (parsed.costUsd != null) {
          cost += parsed.costUsd
          costKnown = true
        }
        answers[i] = validateAnswer(parsed.answer, asked)
        return
      } catch (e) {
        const err = e as ReviewError
        if (err.code === 'cancelled' || err.code === 'claude_missing') throw e
        lastErr = String(err.message ?? e).slice(0, 300)
        // a timeout is not retried: the next try would most likely time out too
        if (err.code === 'timeout' || err.code === 'claude_failed') {
          failed.push({ files: asked, error: lastErr, code: err.code })
          return
        }
      }
    }
    failed.push({ files: asked, error: lastErr, code: 'bad_output' })
  }

  const queue = plan.chunks.map((_, i) => i)
  const workers = Array.from({ length: Math.max(1, Math.min(opts.parallel ?? 2, total)) }, async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      await one(i)
      done++
      opts.onProgress?.({ stage: `Analysed ${done} of ${total} part${total === 1 ? '' : 's'}`, done, total })
    }
  })
  await Promise.all(workers)
  const files = answers.flatMap((a) => a?.files ?? [])
  const rank = { high: 0, medium: 1, low: 2 }
  files.sort((a, b) => rank[a.risk] - rank[b.risk] || a.path.localeCompare(b.path))
  const summaries = answers.filter(Boolean).map((a) => a!.summary)
  if (!summaries.length && failed.length) {
    const f = failed[0]
    throw new ReviewError(
      f.code === 'bad_output' ? 'claude_bad_output' : (f.code ?? 'claude_failed'),
      f.code === 'bad_output' ? `Claude gave no usable answer twice: ${f.error}` : f.error
    )
  }
  return {
    version: PROMPT_VERSION,
    key: opts.key,
    model: s.model,
    effort: s.effort,
    head: m.refs.head,
    base: m.refs.base,
    ranAt: new Date().toISOString(),
    ms: Date.now() - t0,
    summary: summaries.length > 1 ? summaries.map((x, i) => `Part ${i + 1}: ${x}`).join('\n\n') : (summaries[0] ?? ''),
    files,
    skipped: plan.skipped,
    failed,
    chunks: total,
    costUsd: costKnown ? Math.round(cost * 10000) / 10000 : null
  }
}

// ---------- cache on disk ----------

export function riskKey(project: string, m: ReviewModel, s: RiskSettings, version = PROMPT_VERSION) {
  return [
    project,
    m.mr?.iid ?? 'branch',
    m.refs.base,
    m.refs.head,
    s.model,
    s.effort || 'default',
    s.chunkChars,
    s.maxChars,
    `p${version}`
  ].join('|')
}

export class RiskCache {
  private dir: string | null
  constructor(dir: string | null) {
    this.dir = dir
  }
  private file(key: string) {
    return this.dir ? path.join(this.dir, 'risk', `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`) : null
  }
  get(key: string): RiskResult | null {
    const f = this.file(key)
    if (!f || !fs.existsSync(f)) return null
    try {
      const r = JSON.parse(fs.readFileSync(f, 'utf8')) as RiskResult
      return r.key === key ? r : null
    } catch {
      return null
    }
  }
  set(r: RiskResult) {
    const f = this.file(r.key)
    if (!f) return
    try {
      fs.mkdirSync(path.dirname(f), { recursive: true })
      fs.writeFileSync(f, JSON.stringify(r))
    } catch {
      // only costs a re-run
    }
  }
}

export function riskSettingsFrom(all: Record<string, unknown>): RiskSettings {
  const num = (v: unknown, d: number, min: number, max: number) =>
    typeof v === 'number' && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : d
  const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '')
  const D = DEFAULT_RISK_SETTINGS
  return {
    model: str(all.riskModel) || D.model,
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(str(all.riskEffort)) ? str(all.riskEffort) : '',
    chunkChars: num(all.riskChunkChars, D.chunkChars, 10_000, 600_000),
    maxChars: num(all.riskMaxChars, D.maxChars, 10_000, 3_000_000),
    timeoutSec: num(all.riskTimeoutSec, D.timeoutSec, 30, 1800),
    maxBudgetUsd: num(all.riskMaxBudgetUsd, D.maxBudgetUsd, 0, 100),
    claudePath: str(all.claudePath) || null
  }
}
