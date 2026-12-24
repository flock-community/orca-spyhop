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
export function fileText(model: ReviewModel, file: ModelFile, columnLabels: Record<string, string>): string {
  const head = [`### FILE ${file.path}`]
  head.push(
    `status: ${file.status}${file.oldPath && file.oldPath !== file.path ? ` (from ${file.oldPath})` : ''} · column: ${columnLabels[file.category] ?? file.category} · project: ${file.project} · +${file.add} -${file.del}${file.test ? ' · test' : ''}`
  )
  const changedSymbols = (file.symbols ?? []).filter((symbol) => symbol.status !== 'unchanged')
  if (changedSymbols.length)
    head.push(
      `symbols: ${changedSymbols
        .map(
          (symbol) =>
            `${symbol.status} ${symbol.kind} ${symbol.name}${
              symbol.members?.some((member) => member.status !== 'unchanged')
                ? ` (members: ${symbol.members
                    .filter((member) => member.status !== 'unchanged')
                    .map((member) => `${member.status} ${member.name}`)
                    .join(', ')})`
                : ''
            }`
        )
        .join('; ')}`
    )
  const importsOut = model.edges.filter((edge) => edge.from === file.id).map((edge) => edge.to.replace(/^ext:/, ''))
  const importedBy = model.edges.filter((edge) => edge.to === file.id).map((edge) => edge.from)
  if (importsOut.length) head.push(`imports: ${importsOut.slice(0, 20).join(', ')}`)
  if (importedBy.length) head.push(`imported by: ${importedBy.slice(0, 20).join(', ')}`)
  const body: string[] = []
  if (file.binary) body.push('(binary file)')
  for (const hunk of file.hunks ?? []) {
    body.push(hunk.header)
    for (const line of hunk.lines) {
      if (line[0] === '+') body.push(`+${line[2]}| ${line[3]}`)
      else if (line[0] === '-') body.push(`-o${line[1]}| ${line[3]}`)
      else if (line[0] === ' ') body.push(` ${line[2]}| ${line[3]}`)
      else body.push(line[3])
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
export function planChunks(model: ReviewModel, settings: Pick<RiskSettings, 'chunkChars' | 'maxChars'>): Plan {
  const catLabel = Object.fromEntries(model.categories)
  const skipped: Plan['skipped'] = []
  const candidates: ChunkFile[] = []
  for (const file of model.files) {
    if (LOCK.test(file.path)) skipped.push({ path: file.path, why: 'lockfile' })
    else if (GENERATED.test(file.path)) skipped.push({ path: file.path, why: 'generated / snapshot' })
    else if (file.binary) skipped.push({ path: file.path, why: 'binary' })
    else if (!(file.hunks ?? []).length && file.status !== 'renamed') skipped.push({ path: file.path, why: 'no diff' })
    else candidates.push({ file, text: fileText(model, file, catLabel) })
  }
  const isLowPriority = (candidate: ChunkFile) =>
    candidate.file.test || ['translations', 'serialization', 'mock', 'e2e', 'tests'].includes(candidate.file.category) ? 1 : 0
  const keepOrder = [...candidates].sort(
    (left, right) => isLowPriority(left) - isLowPriority(right) || (left.file.order || 1e9) - (right.file.order || 1e9)
  )
  let total = 0
  const kept = new Set<ChunkFile>()
  for (const candidate of keepOrder) {
    if (total + candidate.text.length > settings.maxChars)
      skipped.push({ path: candidate.file.path, why: `over the ${settings.maxChars.toLocaleString('en')}-character limit` })
    else {
      kept.add(candidate)
      total += candidate.text.length
    }
  }
  // column order of the layout, then review order inside a column
  const colIndex = new Map<string, number>()
  model.layoutColumns.forEach(([id], i) => colIndex.set(id, i))
  const sorted = candidates
    .filter((candidate) => kept.has(candidate))
    .sort(
      (left, right) =>
        (colIndex.get(left.file.category) ?? 99) - (colIndex.get(right.file.category) ?? 99) ||
        (left.file.order || 1e9) - (right.file.order || 1e9)
    )
  const chunks: ChunkFile[][] = []
  let current: ChunkFile[] = []
  let currentLength = 0
  let currentColumn: string | null = null
  for (const candidate of sorted) {
    const columnChanges = currentColumn !== null && candidate.file.category !== currentColumn
    // start a new chunk when it would overflow, or at a column change once the chunk is half full
    if (
      current.length &&
      (currentLength + candidate.text.length > settings.chunkChars || (columnChanges && currentLength > settings.chunkChars / 2))
    ) {
      chunks.push(current)
      current = []
      currentLength = 0
    }
    current.push(candidate)
    currentLength += candidate.text.length
    currentColumn = candidate.file.category
  }
  if (current.length) chunks.push(current)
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

/** The prompt for one chunk: the request's title and description, the files to rate with their diffs, and the other files for context. */
export function chunkPrompt(model: ReviewModel, request: MrText, chunk: ChunkFile[], index: number, count: number, plan: Plan): string {
  const catLabel = Object.fromEntries(model.categories)
  const description = (request.description || '(no description)').slice(0, 6000)
  const others = model.files.filter((file) => !chunk.some((candidate) => candidate.file === file))
  return [
    `# Merge request: ${request.title}`,
    `## Description\n${description}`,
    `## Size\n${model.totals.files} files, +${model.totals.add} -${model.totals.del}. This is part ${index + 1} of ${count}.`,
    others.length
      ? `## Other changed files (context only, not to rate)\n${others
          .slice(0, 200)
          .map((other) => `- ${other.path} (${catLabel[other.category] ?? other.category}, ${other.status})`)
          .join(
            '\n'
          )}${plan.skipped.length ? `\n(${plan.skipped.length} files are not analysed: lockfiles, generated or over the size limit.)` : ''}`
      : '',
    `## FILES TO RATE\n${chunk.map((candidate) => `- ${candidate.file.path}`).join('\n')}`,
    `## Diffs\n${chunk.map((candidate) => candidate.text).join('\n')}`
  ]
    .filter(Boolean)
    .join('\n\n')
}

// ---------- output ----------

export type ChunkAnswer = { summary: string; files: FileRisk[] }

/** Checks the shape; keeps only files that were asked for. Throws a short reason on bad output. */
const words = (text: string) =>
  new Set(
    text
      .toLowerCase()
      .replace(/[^a-z0-9_ ]+/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length > 2)
  )
/** Near-identical texts: most of their words shared (Jaccard). */
export function similar(left: string, right: string, threshold = 0.7) {
  const leftWords = words(left)
  const rightWords = words(right)
  if (!leftWords.size || !rightWords.size) return left.trim().toLowerCase() === right.trim().toLowerCase()
  let both = 0
  for (const word of leftWords) if (rightWords.has(word)) both++
  return both / (leftWords.size + rightWords.size - both) >= threshold
}
const RANK: Record<string, number> = { high: 0, medium: 1, low: 2 }
/** One finding per distinct risk: identical or near-identical ones merge (wider range, higher severity). */
export function dedupeFindings(list: Finding[]): Finding[] {
  const out: Finding[] = []
  for (const finding of list) {
    const same = out.find(
      (kept) =>
        similar(`${kept.title} ${kept.risk}`, `${finding.title} ${finding.risk}`) &&
        (!kept.lines || !finding.lines || kept.lines.side === finding.lines.side)
    )
    if (!same) {
      out.push({ ...finding })
      continue
    }
    if (RANK[finding.severity] < RANK[same.severity]) same.severity = finding.severity
    if (same.lines && finding.lines)
      same.lines = {
        side: same.lines.side,
        start: Math.min(same.lines.start, finding.lines.start),
        end: Math.max(same.lines.end, finding.lines.end)
      }
    else same.lines = same.lines ?? finding.lines
  }
  return out.sort((left, right) => RANK[left.severity] - RANK[right.severity])
}

/** Checks the shape; keeps only files that were asked for. Throws a short reason on bad output. */
export function validateAnswer(raw: unknown, asked: string[]): ChunkAnswer {
  const output = raw as { summary?: unknown; files?: unknown }
  if (!output || typeof output !== 'object') throw new Error('not a JSON object')
  if (typeof output.summary !== 'string') throw new Error('summary is missing')
  if (!Array.isArray(output.files)) throw new Error('files is not a list')
  const askedSet = new Set(asked)
  const files: FileRisk[] = []
  const text = (value: unknown, max = 400) => (typeof value === 'string' ? value.trim().slice(0, max) : '')
  for (const file of output.files as Record<string, unknown>[]) {
    if (!file || typeof file.path !== 'string') throw new Error('a file has no path')
    if (!SEVERITY.includes(file.risk as string)) throw new Error(`bad risk for ${file.path}`)
    if (!Array.isArray(file.findings)) throw new Error(`no findings list for ${file.path}`)
    const askedPath = askedSet.has(file.path)
      ? file.path
      : asked.find((asked) => asked.endsWith(`/${file.path}`) || (file.path as string).endsWith(`/${asked}`))
    if (!askedPath) continue
    const findings: Finding[] = (file.findings as Record<string, any>[]).slice(0, 5).map((finding) => {
      if (!finding || !text(finding.title) || !text(finding.risk)) throw new Error(`a finding for ${file.path} has no title or risk`)
      if (!SEVERITY.includes(finding.severity)) throw new Error(`bad severity for ${file.path}`)
      let lines: Finding['lines'] = null
      const rawLines = finding.lines
      if (rawLines && Number.isInteger(rawLines.start) && rawLines.start > 0) {
        const end = Number.isInteger(rawLines.end) && rawLines.end >= rawLines.start ? rawLines.end : rawLines.start
        lines = { start: rawLines.start, end: Math.min(end, rawLines.start + 400), side: rawLines.side === 'old' ? 'old' : 'new' }
      }
      return {
        severity: finding.severity,
        lines,
        title: text(finding.title, 80).split(/\s+/).slice(0, 10).join(' '),
        risk: text(finding.risk),
        why: text(finding.why),
        check: text(finding.check),
        confidence: SEVERITY.includes(finding.confidence) ? finding.confidence : 'medium',
        ...(REASON_KINDS.includes(finding.kind) ? { kind: finding.kind } : {})
      }
    })
    const deduped = dedupeFindings(findings).slice(0, 3)
    // the file risk is at least its most severe finding
    const worst = deduped.length ? deduped[0].severity : (file.risk as Risk)
    files.push({ path: askedPath, risk: RANK[worst] < RANK[file.risk as string] ? worst : (file.risk as Risk), findings: deduped })
  }
  if (!files.length && asked.length) throw new Error('no file of the chunk was rated')
  return { summary: output.summary.trim(), files }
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
  const match = /```(?:json)?\s*([\s\S]*?)```/.exec(text)
  try {
    return { answer: JSON.parse(match ? match[1] : text), costUsd: cost }
  } catch {
    throw new Error('the answer was not valid JSON')
  }
}

// ---------- running claude ----------

/** Runs one headless call; resolves stdout. Rejects with code 'timeout' / 'cancelled' / 'claude_failed'. */
export type ClaudeRunner = (args: string[], stdin: string, options: { signal: AbortSignal; timeoutMs: number }) => Promise<string>

/**
 * The `claude -p` arguments: JSON output with the schema, no tools, no MCP servers, no session; model, effort and budget from the
 * settings.
 */
export function claudeArgs(settings: RiskSettings): string[] {
  const args = [
    '-p',
    '--output-format',
    'json',
    '--model',
    settings.model,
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
  if (settings.effort) args.push('--effort', settings.effort)
  if (settings.maxBudgetUsd > 0) args.push('--max-budget-usd', String(settings.maxBudgetUsd))
  return args
}

/** Runs the local `claude` with the prompt on stdin; stops it on cancel or after the time limit. */
export function makeClaudeRunner(claudePath: string | null): ClaudeRunner {
  return (args, stdin, { signal, timeoutMs }) =>
    new Promise((resolve, reject) => {
      const executable =
        claudePath ??
        findBinary('claude', null) ??
        (fs.existsSync(path.join(os.homedir(), '.claude', 'local', 'claude'))
          ? path.join(os.homedir(), '.claude', 'local', 'claude')
          : null)
      if (!executable)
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
      const child = spawn(executable, args, { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] })
      let out = ''
      let err = ''
      let done = false
      const finish = (settle: () => void) => {
        if (done) return
        done = true
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
        fs.rmSync(cwd, { recursive: true, force: true })
        settle()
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
      child.stdout.on('data', (data) => (out += data))
      child.stderr.on('data', (data) => (err += data))
      child.on('error', (error) => finish(() => reject(new ReviewError('claude_failed', `Could not start claude: ${error.message}`))))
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

/** Runs the risk analysis: one claude call per chunk (a bad answer is retried once), then one result with the files' risks and findings. */
export async function analyse(options: {
  model: ReviewModel
  mr: MrText
  settings: RiskSettings
  runner: ClaudeRunner
  signal: AbortSignal
  key: string
  onProgress?: (progress: Progress) => void
  parallel?: number
}): Promise<RiskResult> {
  const startedAt = Date.now()
  const { model: model, settings: settings } = options
  const plan = planChunks(model, settings)
  const total = plan.chunks.length
  const args = claudeArgs(settings)
  const timeoutMs = Math.max(10, settings.timeoutSec) * 1000
  let done = 0
  let cost = 0
  let costKnown = false
  const answers: (ChunkAnswer | null)[] = new Array(total).fill(null)
  const failed: RiskResult['failed'] = []
  options.onProgress?.({ stage: `Sending ${total} part${total === 1 ? '' : 's'} to ${settings.model}`, done: 0, total })

  async function one(i: number) {
    const chunk = plan.chunks[i]
    const asked = chunk.map((candidate) => candidate.file.path)
    const prompt = chunkPrompt(model, options.mr, chunk, i, total, plan)
    let lastError = ''
    for (let attempt = 0; attempt < 2; attempt++) {
      if (options.signal.aborted) throw new ReviewError('cancelled', 'Cancelled.')
      const text =
        attempt === 0
          ? prompt
          : `${prompt}\n\nYour previous answer was invalid (${lastError}). Answer again with only the JSON the schema asks for, rating every file under FILES TO RATE.`
      try {
        const stdout = await options.runner(args, text, { signal: options.signal, timeoutMs })
        const parsed = parseClaudeOutput(stdout)
        if (parsed.costUsd != null) {
          cost += parsed.costUsd
          costKnown = true
        }
        answers[i] = validateAnswer(parsed.answer, asked)
        return
      } catch (error) {
        const err = error as ReviewError
        if (err.code === 'cancelled' || err.code === 'claude_missing') throw error
        lastError = String(err.message ?? error).slice(0, 300)
        // a timeout is not retried: the next try would most likely time out too
        if (err.code === 'timeout' || err.code === 'claude_failed') {
          failed.push({ files: asked, error: lastError, code: err.code })
          return
        }
      }
    }
    failed.push({ files: asked, error: lastError, code: 'bad_output' })
  }

  const queue = plan.chunks.map((_, i) => i)
  const workers = Array.from({ length: Math.max(1, Math.min(options.parallel ?? 2, total)) }, async () => {
    for (let i = queue.shift(); i !== undefined; i = queue.shift()) {
      await one(i)
      done++
      options.onProgress?.({ stage: `Analysed ${done} of ${total} part${total === 1 ? '' : 's'}`, done, total })
    }
  })
  await Promise.all(workers)
  const files = answers.flatMap((answer) => answer?.files ?? [])
  const rank = { high: 0, medium: 1, low: 2 }
  files.sort((left, right) => rank[left.risk] - rank[right.risk] || left.path.localeCompare(right.path))
  const summaries = answers.filter(Boolean).map((answer) => answer!.summary)
  if (!summaries.length && failed.length) {
    const firstFailure = failed[0]
    throw new ReviewError(
      firstFailure.code === 'bad_output' ? 'claude_bad_output' : (firstFailure.code ?? 'claude_failed'),
      firstFailure.code === 'bad_output' ? `Claude gave no usable answer twice: ${firstFailure.error}` : firstFailure.error
    )
  }
  return {
    version: PROMPT_VERSION,
    key: options.key,
    model: settings.model,
    effort: settings.effort,
    head: model.refs.head,
    base: model.refs.base,
    ranAt: new Date().toISOString(),
    ms: Date.now() - startedAt,
    summary: summaries.length > 1 ? summaries.map((summary, i) => `Part ${i + 1}: ${summary}`).join('\n\n') : (summaries[0] ?? ''),
    files,
    skipped: plan.skipped,
    failed,
    chunks: total,
    costUsd: costKnown ? Math.round(cost * 10000) / 10000 : null
  }
}

// ---------- cache on disk ----------

/** The risk result's cache key: project, request, SHAs, model, effort, size limits and the prompt version. */
export function riskKey(project: string, model: ReviewModel, settings: RiskSettings, version = PROMPT_VERSION) {
  return [
    project,
    model.mr?.iid ?? 'branch',
    model.refs.base,
    model.refs.head,
    settings.model,
    settings.effort || 'default',
    settings.chunkChars,
    settings.maxChars,
    `p${version}`
  ].join('|')
}

/** Risk results by key, on disk. */
export class RiskCache {
  private dir: string | null
  constructor(dir: string | null) {
    this.dir = dir
  }
  private file(key: string) {
    return this.dir ? path.join(this.dir, 'risk', `${createHash('sha256').update(key).digest('hex').slice(0, 32)}.json`) : null
  }
  get(key: string): RiskResult | null {
    const filePath = this.file(key)
    if (!filePath || !fs.existsSync(filePath)) return null
    try {
      const result = JSON.parse(fs.readFileSync(filePath, 'utf8')) as RiskResult
      return result.key === key ? result : null
    } catch {
      return null
    }
  }
  set(result: RiskResult) {
    const filePath = this.file(result.key)
    if (!filePath) return
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true })
      fs.writeFileSync(filePath, JSON.stringify(result))
    } catch {
      // only costs a re-run
    }
  }
}

/** The risk settings from the plugin settings, clamped to their ranges. */
export function riskSettingsFrom(all: Record<string, unknown>): RiskSettings {
  const numberSetting = (value: unknown, fallback: number, min: number, max: number) =>
    typeof value === 'number' && Number.isFinite(value) ? Math.min(max, Math.max(min, value)) : fallback
  const textSetting = (value: unknown) => (typeof value === 'string' ? value.trim() : '')
  const DEFAULTS = DEFAULT_RISK_SETTINGS
  return {
    model: textSetting(all.riskModel) || DEFAULTS.model,
    effort: ['low', 'medium', 'high', 'xhigh', 'max'].includes(textSetting(all.riskEffort)) ? textSetting(all.riskEffort) : '',
    chunkChars: numberSetting(all.riskChunkChars, DEFAULTS.chunkChars, 10_000, 600_000),
    maxChars: numberSetting(all.riskMaxChars, DEFAULTS.maxChars, 10_000, 3_000_000),
    timeoutSec: numberSetting(all.riskTimeoutSec, DEFAULTS.timeoutSec, 30, 1800),
    maxBudgetUsd: numberSetting(all.riskMaxBudgetUsd, DEFAULTS.maxBudgetUsd, 0, 100),
    claudePath: textSetting(all.claudePath) || null
  }
}
