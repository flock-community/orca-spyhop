// Opening a file of the reviewed workspace in Orca's editor.
//
// Why the old button "did nothing": `editor.open` opens the file as a tab of that workspace but
// never changes what is on screen (Orca's docs: "`workspace.open` shows the workspace"), so when the
// panel reviews any workspace other than the one in view, or the tab lands behind the current one,
// nothing visible happens while the call still answers `{ opened: true }`.
//
// Now: Orca's own CLI first (`orca file open <path> --worktree id:<id> --line N --focus`), which
// brings the person to the file at the line; else the plugin API: `workspace.open` (shows the
// workspace), then `editor.open`. Any refusal reaches the panel with its code.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'
import { findBinary } from './exec.ts'

export const ORCA_CLI_DIRS = ['/Applications/Orca.app/Contents/Resources/bin']

/** The Orca CLI: the override, PATH, then the app bundle. */
export function findOrcaCli(override?: string | null): string | null {
  if (override) return findBinary('orca', override)
  const onPath = findBinary('orca')
  if (onPath) return onPath
  for (const dir of ORCA_CLI_DIRS) {
    const candidate = path.join(dir, 'orca')
    if (fs.existsSync(candidate)) return candidate
  }
  return null
}

/** The CLI's --worktree selector: plugin API ids are already `identity:…` selectors; a
 *  `<repo>::<path>` id is the CLI's `id:` form; anything else goes by the folder. */
export function cliSelector(workspaceId: string, workspacePath: string): string {
  if (/^(identity|id|folder|path|name|branch):/.test(workspaceId)) return workspaceId
  if (workspaceId.includes('::')) return `id:${workspaceId}`
  return `path:${workspacePath}`
}

export type OpenResult = { opened: boolean; via?: 'orca-cli' | 'plugin-api'; line?: number | null; message?: string; code?: string }
export type CliRun = (executable: string, args: string[]) => string
export type HostCall = (method: string, params: Record<string, unknown>) => Promise<unknown>

/** Runs the Orca CLI with a 15 s limit. */
export const defaultCliRun: CliRun = (executable, args) =>
  execFileSync(executable, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })

/**
 * `absolutePath` must be inside the workspace folder `workspacePath` and exist on disk (the workspace's checkout,
 * which can differ from the MR head when reviewing another branch's MR).
 */
export async function openInOrca(options: {
  workspaceId: string
  workspacePath: string
  absolutePath: string
  line?: number | null
  cliPath: string | null
  cliRun?: CliRun
  host: HostCall
  mode?: 'auto' | 'plugin-api'
}): Promise<OpenResult> {
  const relativePath = path.relative(options.workspacePath, options.absolutePath).split(path.sep).join('/')
  if (!relativePath || relativePath.startsWith('..') || path.isAbsolute(relativePath))
    return {
      opened: false,
      code: 'outside_workspace',
      message: `${options.absolutePath} is outside the workspace folder ${options.workspacePath}.`
    }
  if (!fs.existsSync(options.absolutePath))
    return {
      opened: false,
      code: 'missing_in_checkout',
      message: `${relativePath} does not exist in the workspace's checkout (${options.workspacePath}). The workspace may be on another branch or commit than the MR head.`
    }
  const line = options.line && options.line > 0 ? Math.floor(options.line) : null
  let cliError: string | null = null
  if (options.cliPath && options.mode !== 'plugin-api') {
    try {
      const args = [
        'file',
        'open',
        options.absolutePath,
        '--worktree',
        cliSelector(options.workspaceId, options.workspacePath),
        ...(line ? ['--line', String(line)] : []),
        '--focus',
        '--json'
      ]
      const out = (options.cliRun ?? defaultCliRun)(options.cliPath, args)
      const answer = JSON.parse(out) as { ok?: boolean; error?: { code?: string; message?: string } }
      if (answer.ok) return { opened: true, via: 'orca-cli', line, message: `Opened ${relativePath}${line ? ` at line ${line}` : ''}.` }
      cliError = answer.error?.message ?? 'orca file open failed'
    } catch (error) {
      const err = error as { stdout?: string; message?: string }
      try {
        cliError = (JSON.parse(String(err.stdout ?? '')) as { error?: { message?: string } }).error?.message ?? null
      } catch {
        cliError = null
      }
      cliError = cliError ?? String(err.message ?? error).split('\n')[0]
    }
  }
  try {
    await options.host('workspace.open', { workspaceId: options.workspaceId })
  } catch (error) {
    const err = error as { code?: string; message?: string }
    if (err.code === 'capability_denied' || err.code === 'consent_required')
      return { opened: false, code: err.code, message: 'Opening files needs the workspace:write access this plugin asks for.' }
    // showing the workspace is best effort; editor.open may still work
  }
  try {
    await options.host('editor.open', { workspaceId: options.workspaceId, path: relativePath })
    return {
      opened: true,
      via: 'plugin-api',
      line: null,
      message: `Opened ${relativePath}.${line ? ` Go to line ${line} (Cmd+G / Ctrl+G): ${cliError ? `the Orca CLI could not jump there (${cliError}).` : "Orca's plugin API cannot jump to a line."}` : ''}`
    }
  } catch (error) {
    const err = error as { code?: string; message?: string }
    return {
      opened: false,
      code: err.code ?? 'failed',
      message:
        err.code === 'capability_denied' || err.code === 'consent_required'
          ? 'Opening files needs the workspace:write access this plugin asks for.'
          : `Orca could not open ${relativePath}: ${err.message ?? String(error)}${err.code ? ` (${err.code})` : ''}${cliError ? `; the Orca CLI also failed: ${cliError}` : ''}`
    }
  }
}
