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

export function findOrcaCli(override?: string | null): string | null {
  if (override) return findBinary('orca', override)
  const onPath = findBinary('orca')
  if (onPath) return onPath
  for (const d of ORCA_CLI_DIRS) {
    const p = path.join(d, 'orca')
    if (fs.existsSync(p)) return p
  }
  return null
}

/** The CLI's --worktree selector: plugin API ids are already `identity:…` selectors; a
 *  `<repo>::<path>` id is the CLI's `id:` form; anything else goes by the folder. */
export function cliSelector(workspaceId: string, wsPath: string): string {
  if (/^(identity|id|folder|path|name|branch):/.test(workspaceId)) return workspaceId
  if (workspaceId.includes('::')) return `id:${workspaceId}`
  return `path:${wsPath}`
}

export type OpenResult = { opened: boolean; via?: 'orca-cli' | 'plugin-api'; line?: number | null; message?: string; code?: string }
export type CliRun = (exe: string, args: string[]) => string
export type HostCall = (method: string, params: Record<string, unknown>) => Promise<unknown>

export const defaultCliRun: CliRun = (exe, args) =>
  execFileSync(exe, args, { encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'pipe'] })

/**
 * `abs` must be inside the workspace folder `wsPath` and exist on disk (the workspace's checkout,
 * which can differ from the MR head when reviewing another branch's MR).
 */
export async function openInOrca(opts: {
  workspaceId: string
  wsPath: string
  abs: string
  line?: number | null
  cli: string | null
  cliRun?: CliRun
  host: HostCall
  mode?: 'auto' | 'plugin-api'
}): Promise<OpenResult> {
  const rel = path.relative(opts.wsPath, opts.abs).split(path.sep).join('/')
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel))
    return { opened: false, code: 'outside_workspace', message: `${opts.abs} is outside the workspace folder ${opts.wsPath}.` }
  if (!fs.existsSync(opts.abs))
    return {
      opened: false,
      code: 'missing_in_checkout',
      message: `${rel} does not exist in the workspace's checkout (${opts.wsPath}). The workspace may be on another branch or commit than the MR head.`
    }
  const line = opts.line && opts.line > 0 ? Math.floor(opts.line) : null
  let cliError: string | null = null
  if (opts.cli && opts.mode !== 'plugin-api') {
    try {
      const args = [
        'file',
        'open',
        opts.abs,
        '--worktree',
        cliSelector(opts.workspaceId, opts.wsPath),
        ...(line ? ['--line', String(line)] : []),
        '--focus',
        '--json'
      ]
      const out = (opts.cliRun ?? defaultCliRun)(opts.cli, args)
      const res = JSON.parse(out) as { ok?: boolean; error?: { code?: string; message?: string } }
      if (res.ok) return { opened: true, via: 'orca-cli', line, message: `Opened ${rel}${line ? ` at line ${line}` : ''}.` }
      cliError = res.error?.message ?? 'orca file open failed'
    } catch (e) {
      const err = e as { stdout?: string; message?: string }
      try {
        cliError = (JSON.parse(String(err.stdout ?? '')) as { error?: { message?: string } }).error?.message ?? null
      } catch {
        cliError = null
      }
      cliError = cliError ?? String(err.message ?? e).split('\n')[0]
    }
  }
  try {
    await opts.host('workspace.open', { workspaceId: opts.workspaceId })
  } catch (e) {
    const err = e as { code?: string; message?: string }
    if (err.code === 'capability_denied' || err.code === 'consent_required')
      return { opened: false, code: err.code, message: 'Opening files needs the workspace:write access this plugin asks for.' }
    // showing the workspace is best effort; editor.open may still work
  }
  try {
    await opts.host('editor.open', { workspaceId: opts.workspaceId, path: rel })
    return {
      opened: true,
      via: 'plugin-api',
      line: null,
      message: `Opened ${rel}.${line ? ` Go to line ${line} (Cmd+G / Ctrl+G): ${cliError ? `the Orca CLI could not jump there (${cliError}).` : "Orca's plugin API cannot jump to a line."}` : ''}`
    }
  } catch (e) {
    const err = e as { code?: string; message?: string }
    return {
      opened: false,
      code: err.code ?? 'failed',
      message:
        err.code === 'capability_denied' || err.code === 'consent_required'
          ? 'Opening files needs the workspace:write access this plugin asks for.'
          : `Orca could not open ${rel}: ${err.message ?? String(e)}${err.code ? ` (${err.code})` : ''}${cliError ? `; the Orca CLI also failed: ${cliError}` : ''}`
    }
  }
}
