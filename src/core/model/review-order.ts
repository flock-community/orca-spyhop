// @ts-nocheck -- operates on the model builder's file records before they are typed as ModelFile.
// The review order: models and types first, then stores and services, UI, routes, templates and
// styles, translations, tests; within a step, a file's dependencies before the file.

/** Sets `order` (1-based) on every file. `columnWeight` is each layout column's rank. */
export function assignReviewOrder(
  files: any[],
  edges: { from: string; to: string; kind: string }[],
  columnWeight: Record<string, number>
): void {
  const reviewRank = (file) => {
    if (file.test) return 90
    if (file.lang === 'md') return 95
    if (file.stories) return 88
    const columnRank = columnWeight[file.category] ?? 80
    const symbolKinds = file.symbols.map((symbol) => symbol.kind).join(' ')
    if (file.lang === 'ts' && /\/index\.ts$/.test(file.path)) return columnRank + 1
    if (file.lang === 'ts' && /interface|type|enum/.test(symbolKinds) && !/component|service|class/.test(symbolKinds))
      return Math.min(columnRank, 2)
    if (/service|effects|reducer|selector|action/.test(symbolKinds)) return Math.min(columnRank + 2, 15)
    if (/guard|routes|providers/.test(symbolKinds)) return 35
    if (file.lang === 'ts' && /component/.test(symbolKinds)) return columnRank + 3
    if (file.lang === 'html') return columnRank + 5
    if (file.lang === 'scss') return columnRank + 6
    if (file.stories) return 88
    return columnRank + 4
  }
  // within a role, dependencies first (topological by import edges)
  const dependencies = new Map(files.map((file) => [file.id, new Set()]))
  for (const edge of edges)
    if (dependencies.has(edge.from) && dependencies.has(edge.to) && edge.kind !== 'uses') dependencies.get(edge.from).add(edge.to)
  const depthById = new Map()
  const dependencyDepth = (id, seen = new Set()) => {
    if (depthById.has(id)) return depthById.get(id)
    if (seen.has(id)) return 0
    seen.add(id)
    let maxDepth = 0
    for (const dependencyId of dependencies.get(id) ?? []) maxDepth = Math.max(maxDepth, dependencyDepth(dependencyId, seen) + 1)
    depthById.set(id, maxDepth)
    return maxDepth
  }
  const order = [...files].sort(
    (left, right) =>
      reviewRank(left) - reviewRank(right) || dependencyDepth(left.id) - dependencyDepth(right.id) || left.path.localeCompare(right.path)
  )
  order.forEach((file, i) => (file.order = i + 1))
}
