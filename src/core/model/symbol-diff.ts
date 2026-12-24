// @ts-nocheck -- operates on the analyzer's untyped symbol records (see symbols.ts).
// Comparing the symbols of a file's base and head versions, and spotting symbols that moved files.

/** Members of a symbol's base and head versions, each added, removed, type-changed, body-changed or unchanged. */
export function diffMembers(baseMembers: any[] = [], headMembers: any[] = []): any[] {
  const baseByName = new Map(baseMembers.map((member) => [member.name, member]))
  const headByName = new Map(headMembers.map((member) => [member.name, member]))
  const out = []
  for (const member of headMembers) {
    const baseMember = baseByName.get(member.name)
    if (!baseMember) out.push({ name: member.name, kind: member.kind, status: 'added', head: member.summary, headRange: member.range })
    else if (baseMember.cmp !== member.cmp) {
      const sigChanged = baseMember.sig !== undefined && member.sig !== undefined && baseMember.sig !== member.sig
      out.push({
        name: member.name,
        kind: member.kind,
        status: baseMember.summary !== member.summary || sigChanged ? 'type-changed' : 'body-changed',
        base: baseMember.summary,
        head: member.summary,
        headRange: member.range,
        baseRange: baseMember.range,
        ...(sigChanged ? { baseSig: baseMember.sig, headSig: member.sig } : {}),
        ...(member.priv ? { priv: true } : {})
      })
    } else out.push({ name: member.name, kind: member.kind, status: 'unchanged', head: member.summary, headRange: member.range })
  }
  for (const member of baseMembers)
    if (!headByName.has(member.name))
      out.push({ name: member.name, kind: member.kind, status: 'removed', base: member.summary, baseRange: member.range })
  return out
}

/** Symbols of the head and the base, each with its status, member changes and metadata changes. */
export function diffSymbols(baseAnalysis: { symbols: any[] } | null, headAnalysis: { symbols: any[] } | null): any[] {
  const baseByName = new Map((baseAnalysis?.symbols ?? []).map((symbol) => [symbol.name, symbol]))
  const headByName = new Map((headAnalysis?.symbols ?? []).map((symbol) => [symbol.name, symbol]))
  const symbolChanges = []
  for (const symbol of headAnalysis?.symbols ?? []) {
    const baseSymbol = baseByName.get(symbol.name)
    const members = diffMembers(baseSymbol?.members, symbol.members)
    const status = !baseSymbol ? 'added' : baseSymbol.cmp === symbol.cmp ? 'unchanged' : 'changed'
    const metaChanges = []
    if (baseSymbol)
      for (const metaKey of new Set([...Object.keys(baseSymbol.meta ?? {}), ...Object.keys(symbol.meta ?? {})])) {
        const baseValue = JSON.stringify(baseSymbol.meta?.[metaKey])
        const headValue = JSON.stringify(symbol.meta?.[metaKey])
        if (baseValue !== headValue) metaChanges.push({ key: metaKey, base: baseSymbol.meta?.[metaKey], head: symbol.meta?.[metaKey] })
      }
    symbolChanges.push({
      name: symbol.name,
      kind: baseSymbol && baseSymbol.kind !== symbol.kind ? `${baseSymbol.kind}→${symbol.kind}` : symbol.kind,
      status,
      exported: symbol.exported,
      meta: symbol.meta ?? {},
      metaChanges,
      members,
      headRange: symbol.range,
      baseRange: baseSymbol?.range
    })
  }
  for (const symbol of baseAnalysis?.symbols ?? []) {
    if (headByName.has(symbol.name)) continue
    symbolChanges.push({
      name: symbol.name,
      kind: symbol.kind,
      status: 'removed',
      exported: symbol.exported,
      meta: symbol.meta ?? {},
      metaChanges: [],
      members: diffMembers(symbol.members, []),
      baseRange: symbol.range
    })
  }
  return symbolChanges
}

/** A symbol removed from one file and added to another (same name) gets `meta.movedTo` / `movedFrom`. */
export function markMovedSymbols(files: any[]): void {
  for (const file of files)
    for (const symbol of file.symbols) {
      if (symbol.status !== 'removed' && symbol.status !== 'added') continue
      const other = files.find(
        (otherFile) =>
          otherFile !== file &&
          otherFile.symbols.some(
            (candidate) => candidate.name === symbol.name && candidate.status === (symbol.status === 'removed' ? 'added' : 'removed')
          )
      )
      if (other) symbol.meta = { ...symbol.meta, [symbol.status === 'removed' ? 'movedTo' : 'movedFrom']: other.path }
    }
}
