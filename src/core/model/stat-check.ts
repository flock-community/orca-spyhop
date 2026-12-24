// @ts-nocheck -- operates on the model builder's file records before they are typed as ModelFile.
// Verifies the parsed diff against `git diff --shortstat` and each file's hunks against its numstat.

/** Totals of the files and the check result; a file whose hunks disagree with numstat goes to `unclassified`. */
export function checkTotals(
  files: any[],
  shortstat: string,
  unclassified: { file: string; what: string }[]
): { totals: { files: number; add: number; del: number }; statCheck: { shortstat: string; ok: boolean; hunks?: boolean } } {
  const totals = {
    files: files.length,
    add: files.reduce((sum, file) => sum + file.add, 0),
    del: files.reduce((sum, file) => sum + file.del, 0)
  }
  const shortstatMatch = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(shortstat)
  const statCheck: { shortstat: string; ok: boolean; hunks?: boolean } = {
    shortstat,
    ok:
      !!shortstatMatch &&
      Number(shortstatMatch[1]) === totals.files &&
      Number(shortstatMatch[2] ?? 0) === totals.add &&
      Number(shortstatMatch[3] ?? 0) === totals.del
  }
  let hunkLineCheck = true
  for (const file of files) {
    const addedLines = (file.hunks ?? []).flatMap((hunk) => hunk.lines).filter((line) => line[0] === '+').length
    const deletedLines = (file.hunks ?? []).flatMap((hunk) => hunk.lines).filter((line) => line[0] === '-').length
    if (!file.binary && (addedLines !== file.add || deletedLines !== file.del)) {
      hunkLineCheck = false
      unclassified.push({
        file: file.path,
        what: `parsed hunks +${addedLines}/-${deletedLines} differ from numstat +${file.add}/-${file.del}`
      })
    }
  }
  statCheck.hunks = hunkLineCheck
  return { totals, statCheck }
}
