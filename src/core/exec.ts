// Runs git and glab. Read-only use only: callers pass git plumbing/diff commands and `glab api` GETs.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** `opts.timeoutMs` stops a slow command (used for `git fetch`). */
export type Run = (cmd: string, args: string[], cwd: string, opts?: { timeoutMs?: number }) => string

export class ReviewError extends Error {
  code: string
  hint?: string
  constructor(code: string, message: string, hint?: string) {
    super(message)
    this.code = code
    this.hint = hint
  }
}

// Orca may start the worker without the login shell's PATH (for example when launched from the Dock).
const EXTRA_BIN = ['/opt/homebrew/bin', '/usr/local/bin', '/usr/bin', '/bin']

/** Finds an executable on PATH or in the usual Homebrew/system folders; `override` wins when set. */
export function findBinary(name: string, override?: string | null): string | null {
  if (override && override.trim()) return fs.existsSync(override.trim()) ? override.trim() : null
  const dirs = [...(process.env.PATH ?? '').split(path.delimiter).filter(Boolean), ...EXTRA_BIN]
  for (const dir of dirs) {
    const p = path.join(dir, name)
    try {
      fs.accessSync(p, fs.constants.X_OK)
      return p
    } catch {
      // keep looking
    }
  }
  return null
}

// Pin git output to what the parser expects, whatever the user's git config says.
const GIT_CONFIG = [
  '-c', 'core.quotepath=off',
  '-c', 'diff.noprefix=false',
  '-c', 'diff.mnemonicPrefix=false',
  '-c', 'diff.relative=false',
  '-c', 'color.ui=false'
]

export function makeRun(bins: { git?: string | null; glab?: string | null } = {}): Run {
  return (cmd, args, cwd, opts) => {
    const exe = cmd === 'git' ? bins.git ?? findBinary('git') : cmd === 'glab' ? bins.glab ?? findBinary('glab') : cmd
    if (!exe) {
      throw new ReviewError(
        `${cmd}_missing`,
        `Could not find \`${cmd}\` on this machine.`,
        cmd === 'glab' ? 'Install glab (brew install glab) and run `glab auth login`, or set its path in the plugin settings.' : undefined
      )
    }
    const fullArgs = cmd === 'git' ? [...GIT_CONFIG, ...args] : args
    try {
      return execFileSync(exe, fullArgs, {
        cwd,
        encoding: 'utf8',
        maxBuffer: 1 << 28,
        ...(opts?.timeoutMs ? { timeout: opts.timeoutMs, killSignal: 'SIGTERM' as const } : {}),
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          PATH: [process.env.PATH, ...EXTRA_BIN].filter(Boolean).join(path.delimiter),
          GIT_TERMINAL_PROMPT: '0',
          GIT_OPTIONAL_LOCKS: '0',
          // never wait for a password or host-key prompt: fail and let the caller say so
          GIT_SSH_COMMAND: process.env.GIT_SSH_COMMAND || 'ssh -o BatchMode=yes -o ConnectTimeout=15',
          GIT_ASKPASS: process.env.GIT_ASKPASS || 'echo',
          NO_PROMPT: '1',
          GLAB_NO_PROMPT: '1',
          // glab: never check for updates over the network.
          GLAB_CHECK_UPDATE: 'false',
          GLAB_SEND_TELEMETRY: '0'
        }
      })
    } catch (e) {
      const err = e as { stderr?: string | Buffer; message: string; code?: string; signal?: string }
      if (err.code === 'ETIMEDOUT' || (err.signal === 'SIGTERM' && opts?.timeoutMs)) {
        const t = new Error(`${cmd} ${args.slice(0, 2).join(' ')} timed out after ${Math.round((opts?.timeoutMs ?? 0) / 1000)} s`) as Error & { timeout?: boolean }
        t.timeout = true
        throw t
      }
      const stderr = String(err.stderr ?? '').trim()
      const wrapped = new Error(`${cmd} ${args.slice(0, 3).join(' ')} failed: ${stderr || err.message}`) as Error & {
        stderr?: string
      }
      wrapped.stderr = stderr
      throw wrapped
    }
  }
}
