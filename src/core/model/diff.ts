// Parsing `git diff` output: the changed files (name-status + numstat) and each file's hunks.
import type { DiffLine, FileStatus } from '../types.ts'

/** A changed file as `git diff --name-status` / `--numstat` describe it, before any analysis. */
export type ChangedFileStats = {
  id: string
  status: FileStatus
  similarity: number | undefined
  oldPath: string | null
  path: string
  add: number
  del: number
  binary: boolean
}

const STATUS_BY_LETTER: Record<string, FileStatus> = { A: 'added', M: 'changed', D: 'deleted', R: 'renamed', C: 'renamed' }

/** Pairs the `--name-status -M` and `--numstat -M` lines (same order) into one entry per file. */
export function parseChangedFiles(nameStatus: string[], numstat: string[]): ChangedFileStats[] {
  return nameStatus.map((line, i) => {
    const parts = line.split('\t')
    const statusLetter = parts[0][0]
    const oldPath = statusLetter === 'R' || statusLetter === 'C' ? parts[1] : statusLetter === 'A' ? null : parts[1]
    const newPath = statusLetter === 'R' || statusLetter === 'C' ? parts[2] : statusLetter === 'D' ? null : parts[1]
    const lineStats = numstat[i].split('\t')
    return {
      id: `f${i}`,
      status: STATUS_BY_LETTER[statusLetter] ?? 'changed',
      similarity: statusLetter === 'R' ? Number(parts[0].slice(1)) : undefined,
      oldPath,
      path: (newPath ?? oldPath) as string,
      add: lineStats[0] === '-' ? 0 : Number(lineStats[0]),
      del: lineStats[1] === '-' ? 0 : Number(lineStats[1]),
      binary: lineStats[0] === '-'
    }
  })
}

/** The hunks of one file's section of a unified diff, with old / new line numbers per line. */
export function parseFileHunks(chunk: string): { header: string; lines: DiffLine[] }[] {
  const lines = chunk.split('\n')
  const hunks: { header: string; lines: DiffLine[] }[] = []
  let hunk: { header: string; lines: DiffLine[] } | null = null
  let oldLine = 0
  let newLine = 0
  for (const line of lines) {
    const hunkHeader = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(line)
    if (hunkHeader) {
      oldLine = Number(hunkHeader[1])
      newLine = Number(hunkHeader[2])
      hunk = { header: line, lines: [] }
      hunks.push(hunk)
      continue
    }
    if (!hunk) continue
    if (line.startsWith('+')) hunk.lines.push(['+', null, newLine++, line.slice(1)])
    else if (line.startsWith('-')) hunk.lines.push(['-', oldLine++, null, line.slice(1)])
    else if (line.startsWith(' ')) hunk.lines.push([' ', oldLine++, newLine++, line.slice(1)])
    else if (line.startsWith('\\')) hunk.lines.push(['\\', null, null, line])
  }
  return hunks
}

/** Sets `hunks` on every file that has a section in the full unified diff. */
export function attachHunks(files: (ChangedFileStats & { hunks?: unknown })[], fullDiff: string): void {
  const diffChunks = fullDiff.split(/^(?=diff --git )/m).filter(Boolean)
  for (const chunk of diffChunks) {
    const match = /^diff --git a\/(.+?) b\/(.+)$/m.exec(chunk)
    if (!match) continue
    const file = files.find((candidate) => candidate.path === match[2] || candidate.oldPath === match[1])
    if (file) file.hunks = parseFileHunks(chunk)
  }
}
