// Runs git, glab and gh. The review writes (core/gitlab.ts, core/github.ts) guard their own endpoints.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import path from 'node:path'

/** `opts.timeoutMs` stops a slow command (used for `git fetch`). */
export type Run = (cmd: string, args: string[], cwd: string, options?: { timeoutMs?: number }) => string

/** A failure the panel shows as is: a stable `code`, a message for people and an optional hint. */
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
    const candidate = path.join(dir, name)
    try {
      fs.accessSync(candidate, fs.constants.X_OK)
      return candidate
    } catch {
      // keep looking
    }
  }
  return null
}

// Pin git output to what the parser expects, whatever the user's git config says.
const GIT_CONFIG = [
  '-c',
  'core.quotepath=off',
  '-c',
  'diff.noprefix=false',
  '-c',
  'diff.mnemonicPrefix=false',
  '-c',
  'diff.relative=false',
  '-c',
  'color.ui=false'
]

const MISSING_HINT: Record<string, string> = {
  glab: 'GitLab needs glab: install it (brew install glab) and run `glab auth login`, or set its path in the plugin settings.',
  gh: 'GitHub needs gh: install it (brew install gh) and run `gh auth login` (for GitHub Enterprise: `gh auth login --hostname <host>`), or set its path in the plugin settings.'
}

/**
 * A runner for git, glab and gh (found on PATH or the usual folders, or at `bins`) with prompts, pagers and colours off. Throws with
 * stderr on failure.
 */
export function makeRun(bins: { git?: string | null; glab?: string | null; gh?: string | null } = {}): Run {
  return (cmd, args, cwd, options) => {
    const executable =
      cmd === 'git'
        ? (bins.git ?? findBinary('git'))
        : cmd === 'glab'
          ? (bins.glab ?? findBinary('glab'))
          : cmd === 'gh'
            ? (bins.gh ?? findBinary('gh'))
            : cmd
    if (!executable) throw new ReviewError(`${cmd}_missing`, `Could not find \`${cmd}\` on this machine.`, MISSING_HINT[cmd])
    const fullArgs = cmd === 'git' ? [...GIT_CONFIG, ...args] : args
    try {
      return execFileSync(executable, fullArgs, {
        cwd,
        encoding: 'utf8',
        maxBuffer: 1 << 28,
        ...(options?.timeoutMs ? { timeout: options.timeoutMs, killSignal: 'SIGTERM' as const } : {}),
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
          GLAB_SEND_TELEMETRY: '0',
          // gh: no prompts, no update check, no pager, plain output
          GH_PROMPT_DISABLED: '1',
          GH_NO_UPDATE_NOTIFIER: '1',
          GH_PAGER: 'cat',
          NO_COLOR: '1'
        }
      })
    } catch (error) {
      const err = error as { stderr?: string | Buffer; stdout?: string | Buffer; message: string; code?: string; signal?: string }
      if (err.code === 'ETIMEDOUT' || (err.signal === 'SIGTERM' && options?.timeoutMs)) {
        const timeoutError = new Error(
          `${cmd} ${args.slice(0, 2).join(' ')} timed out after ${Math.round((options?.timeoutMs ?? 0) / 1000)} s`
        ) as Error & { timeout?: boolean }
        timeoutError.timeout = true
        throw timeoutError
      }
      const stderr = String(err.stderr ?? '').trim()
      // gh api prints GitHub's error body (the JSON message) on stdout
      const body =
        cmd === 'gh'
          ? String(err.stdout ?? '')
              .trim()
              .slice(0, 800)
          : ''
      const wrapped = new Error(
        `${cmd} ${args.slice(0, 3).join(' ')} failed: ${stderr || err.message}${body ? `\n${body}` : ''}`
      ) as Error & {
        stderr?: string
      }
      wrapped.stderr = stderr
      throw wrapped
    }
  }
}
