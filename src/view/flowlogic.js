// @ts-check
// Flow tab (alpha): the call graph's view model, a small layered layout of its own (no library:
// columns per layer, file cards with function rows, stacks ordered by their connections) and the
// side panel's HTML. Pure functions, so the tests run them in Node; flow.js draws and wires them.
import { escapeHtml } from './html.js'

export const KINDS = ['direct', 'di', 'interface', 'callback', 'external']
export const KLABEL = { direct: 'direct', di: 'via DI', interface: 'via interface', callback: 'callback', external: 'external' }

// sizes in px
const ROW_H = 20
const ROW_GAP = 3
const FILE_HDR = 22
const CLASS_HDR = 17
const PAD = 7
const GROUP_HDR = 22
const LAYER_HDR = 30
const GAP_FILE = 10
const GAP_GROUP = 14
const GAP_COL = 120
const CHAR_WIDTH = 6.4 // px per character at 11px
const MAX_STACK = 1600 // a project box taller than this wraps into sub-columns

/**
 * @typedef {{ n: string, c: string, k: string, f: number, l: number, e: number, x: number, sig: string, en?: string, d?: string, tg?: string[], t?: string, pkg?: string, cdk?: string[], cm?: {h:number,a:number,b:number}, old?: number }} FNode
 * @typedef {{ p: string, test: number, proj?: string, pr?: string, g?: string, layer?: string, why?: string, st?: string, t?: string, root?: number }} FFile
 * @typedef {{ id: string, kind: string, label: string, parent: string|null, nodes: number[], kids: string[] }} Group
 */

/** The graph JSON from the worker, with adjacency, groups and labels. */
export function prepareFlow(/** @type {any} */ graph) {
  /** @type {FNode[]} */ const nodes = graph.nodes
  /** @type {FFile[]} */ const files = graph.files
  /** @type {[number, number, number, number][]} */ const edges = graph.edges
  /** @type {[string, string][]} */ const layers = graph.layers ?? [
    ['tests', 'Tests'],
    ['api', 'API / entry points'],
    ['services', 'Services'],
    ['repository', 'Repository'],
    ['other', 'Other'],
    ['external', 'External']
  ]
  const layerIndex = Object.fromEntries(layers.map((layer, i) => [layer[0], i]))
  /** @type {number[][]} */ const out = nodes.map(() => [])
  /** @type {number[][]} */ const incoming = nodes.map(() => [])
  edges.forEach((edge, edgeIndex) => {
    out[edge[0]].push(edgeIndex)
    incoming[edge[1]].push(edgeIndex)
  })
  /** @type {Map<string, Group>} */ const groups = new Map()
  const ensureGroup = (
    /** @type {string} */ id,
    /** @type {string} */ kind,
    /** @type {string} */ label,
    /** @type {string|null} */ parent
  ) => {
    let group = groups.get(id)
    if (!group) {
      group = { id, kind, label, parent, nodes: [], kids: [] }
      groups.set(id, group)
      if (parent) groups.get(parent)?.kids.push(id)
    }
    return group
  }
  const layerOf = (/** @type {number} */ i) =>
    nodes[i].k === 'external' ? 'external' : nodes[i].k === 'test' ? 'tests' : (files[nodes[i].f]?.layer ?? 'other')
  // a folder level only where a project has many files in more than one folder
  /** @type {Map<string, {files: Set<number>, folders: Set<string>}>} */ const per = new Map()
  nodes.forEach((node, i) => {
    if (node.f < 0) return
    const file = files[node.f]
    const key = `${layerOf(i)}|${file.proj ?? ''}`
    const folderInfo = per.get(key) ?? { files: new Set(), folders: new Set() }
    folderInfo.files.add(node.f)
    folderInfo.folders.add(file.g ?? '')
    per.set(key, folderInfo)
  })
  /** @type {Map<number, Set<string>>} */ const fileClasses = new Map()
  nodes.forEach((node) => {
    if (node.f < 0 || node.k === 'test') return
    const classes = fileClasses.get(node.f) ?? new Set()
    classes.add(node.c)
    fileClasses.set(node.f, classes)
  })
  /** @type {string[][]} */
  const chainOf = nodes.map((node, i) => {
    const layer = layerOf(i)
    const layerId = `L:${layer}`
    ensureGroup(layerId, 'layer', layers[layerIndex[layer] ?? layerIndex.other]?.[1] ?? layer, null)
    if (node.k === 'external') {
      ensureGroup('F:ext', 'file', 'packages', layerId)
      return [layerId, 'F:ext']
    }
    const file = files[node.f]
    const projectId = `P:${layer}|${file.proj ?? ''}`
    ensureGroup(projectId, 'project', file.proj || '(root)', layerId)
    const chain = [layerId, projectId]
    let parent = projectId
    const folderInfo = per.get(`${layer}|${file.proj ?? ''}`)
    if (folderInfo && folderInfo.files.size > 8 && folderInfo.folders.size > 1) {
      parent = `D:${layer}|${file.proj ?? ''}|${file.g ?? ''}`
      ensureGroup(parent, 'folder', `${file.g || '(top)'}/`, projectId)
      chain.push(parent)
    }
    const fid = `F:${node.f}`
    ensureGroup(fid, 'file', baseName(file.p), parent)
    chain.push(fid)
    if (node.c && node.k !== 'test') {
      const cid = `C:${node.f}|${node.c}`
      ensureGroup(cid, 'class', node.c, fid)
      chain.push(cid)
    }
    return chain
  })
  chainOf.forEach((chain, i) => chain.forEach((groupId) => groups.get(groupId)?.nodes.push(i)))
  const changed = nodes.map((node, i) => (node.d ? i : -1)).filter((i) => i >= 0)
  const entries = nodes.map((node, i) => (node.en ? i : -1)).filter((i) => i >= 0)
  return {
    graph,
    nodes,
    files,
    edges,
    out,
    inn: incoming,
    groups,
    chainOf,
    layers,
    lidx: layerIndex,
    layerOf,
    changed,
    entries,
    diffs: graph.diffs ?? {},
    rules: graph.rules ?? [],
    meta: graph.meta ?? {}
  }
}
/** @typedef {ReturnType<typeof prepareFlow>} Flow */

export const baseName = (/** @type {string} */ filePath) => filePath.split('/').pop() ?? filePath
/** A function's name with its class: `Class.method`. */
export function fullName(/** @type {Flow} */ flow, /** @type {number} */ i) {
  const node = flow.nodes[i]
  return (node.c && node.k !== 'test' ? `${node.c}.` : '') + node.n
}
/** A function's label in the graph: entry and deleted marks, name, () for callables. */
export function label(/** @type {Flow} */ flow, /** @type {number} */ i) {
  const node = flow.nodes[i]
  if (node.k === 'ctor-implicit') return 'constructor (implicit)'
  if (node.k === 'test') return `✓ ${node.n}`
  return `${node.en ? '▶ ' : ''}${node.k === 'deleted' ? '✕ ' : ''}${node.n}${node.k === 'method' || node.k === 'function' || node.k === 'arrow' || node.k === 'ctor' || node.k === 'deleted' ? '()' : ''}`
}
/** The id of a function's file box (F:<file index>, or F:ext for packages). */
export const fileGroupId = (/** @type {Flow} */ flow, /** @type {number} */ i) => (flow.nodes[i].f >= 0 ? `F:${flow.nodes[i].f}` : 'F:ext')
const isTest = (/** @type {Flow} */ flow, /** @type {number} */ i) =>
  flow.nodes[i].k === 'test' || (flow.nodes[i].f >= 0 && !!flow.files[flow.nodes[i].f]?.test)

/** The view state flow.js keeps (and tests build). */
export function defaultFlowState() {
  return {
    /** chain: the diff chain of the request; all: the whole scope */
    view: /** @type {'chain'|'all'} */ ('chain'),
    fade: false,
    depth: Infinity,
    tests: false,
    exts: true,
    kindOn: KINDS.map(() => true),
    /** @type {Set<string>} */ hidden: new Set(),
    /** @type {Set<string>} */ transp: new Set(),
    /** rules turned off (their functions drawn opaque) @type {Set<string>} */ rulesOff: new Set(),
    /** @type {Set<string>} */ collapsed: new Set(),
    /** @type {Set<number>|null} */ focus: null,
    focusLabel: '',
    /** @type {string|null} */ sel: null,
    q: ''
  }
}
/** @typedef {ReturnType<typeof defaultFlowState>} FlowState */

export function ruleTransparent(/** @type {Flow} */ flow, /** @type {FlowState} */ flowState, /** @type {number} */ i) {
  const rule = flow.nodes[i].t
  return !!rule && !flowState.rulesOff.has(rule)
}
/** Whether a function is see-through: by a rule, or made so by the person (itself or a containing box). */
export function isTransparent(/** @type {Flow} */ flow, /** @type {FlowState} */ flowState, /** @type {number} */ i) {
  return (
    ruleTransparent(flow, flowState, i) ||
    flowState.transp.has(`n:${i}`) ||
    flow.chainOf[i].some((groupId) => flowState.transp.has(groupId))
  )
}
const isHidden = (/** @type {Flow} */ flow, /** @type {FlowState} */ flowState, /** @type {number} */ i) =>
  flowState.hidden.has(`n:${i}`) || flow.chainOf[i].some((groupId) => flowState.hidden.has(groupId))

/**
 * The diff chain: the changed functions, every caller path up to them (entry points included) and
 * every callee path down from them (to externals). It does not walk on through transparent
 * (infrastructure) or hidden functions, and only through tests when tests are shown.
 */
export function diffChain(/** @type {Flow} */ flow, /** @type {FlowState} */ flowState) {
  const start = flow.changed.filter((i) => !isHidden(flow, flowState, i) && (flowState.tests || !isTest(flow, i)))
  /** @type {Map<number, number>} */ const dist = new Map(start.map((i) => [i, 0]))
  const walk = (/** @type {number[][]} */ adj, /** @type {0|1} */ end) => {
    /** @type {Map<number, number>} */ const seen = new Map(start.map((i) => [i, 0]))
    let front = [...start]
    for (let depth = 1; front.length && depth <= flowState.depth; depth++) {
      /** @type {number[]} */ const next = []
      for (const i of front) {
        if (depth > 1 && isTransparent(flow, flowState, i) && !flow.nodes[i].d) continue // reached, but not walked through
        for (const j of adj[i]) {
          const edge = flow.edges[j]
          if (!flowState.kindOn[edge[2]]) continue
          const target = edge[end]
          if (
            seen.has(target) ||
            isHidden(flow, flowState, target) ||
            (!flowState.tests && isTest(flow, target)) ||
            (!flowState.exts && flow.nodes[target].k === 'external')
          )
            continue
          seen.set(target, depth)
          if (!dist.has(target) || /** @type {number} */ (dist.get(target)) > depth) dist.set(target, depth)
          next.push(target)
        }
      }
      front = next
    }
  }
  walk(flow.inn, 0)
  walk(flow.out, 1)
  return new Set(dist.keys())
}

/** Functions within `depth` calls of `start`, up and down (edge kind filters on). */
export function neighbourhood(
  /** @type {Flow} */ flow,
  /** @type {number[]} */ start,
  /** @type {number} */ depth,
  /** @type {FlowState} */ flowState
) {
  const set = new Set(start)
  const walk = (/** @type {number[][]} */ adj, /** @type {0|1} */ end) => {
    let front = [...start]
    const seen = new Set(start)
    for (let step = 0; step < depth && front.length; step++) {
      /** @type {number[]} */ const next = []
      for (const i of front) {
        for (const j of adj[i]) {
          const edge = flow.edges[j]
          if (!flowState.kindOn[edge[2]]) continue
          const target = edge[end]
          if (!seen.has(target)) {
            seen.add(target)
            set.add(target)
            next.push(target)
          }
        }
      }
      front = next
    }
  }
  walk(flow.out, 1)
  walk(flow.inn, 0)
  return set
}

/** Which functions are drawn: filters, hidden items, the diff chain (when it hides the rest) and isolation. */
export function visibleSet(/** @type {Flow} */ flow, /** @type {FlowState} */ flowState, /** @type {Set<number>|null} */ chain) {
  /** @type {Set<number>} */ const vis = new Set()
  for (let i = 0; i < flow.nodes.length; i++) {
    const node = flow.nodes[i]
    if (!flowState.tests && isTest(flow, i)) continue
    if (!flowState.exts && node.k === 'external') continue
    if (isHidden(flow, flowState, i)) continue
    if (flowState.view === 'chain' && !flowState.fade && chain && !chain.has(i)) continue
    if (flowState.focus && !flowState.focus.has(i)) continue
    if (node.k === 'external' && !flow.inn[i].some((j) => flowState.kindOn[flow.edges[j][2]])) continue
    vis.add(i)
  }
  return vis
}

/** Start collapsed at file level when more functions than `threshold` would be drawn. */
export function initialCollapse(/** @type {Flow} */ flow, /** @type {FlowState} */ flowState, /** @type {number} */ threshold) {
  flowState.collapsed.clear()
  const chain = flowState.view === 'chain' ? diffChain(flow, flowState) : null
  const vis = visibleSet(flow, flowState, chain)
  if (vis.size <= threshold) return false
  for (const [id, group] of flow.groups) if (group.kind === 'file' && id !== 'F:ext') flowState.collapsed.add(id)
  return true
}

/** The box or row that stands for function i: its first collapsed group, else the function. */
function representativeOf(
  /** @type {Flow} */ flow,
  /** @type {FlowState} */ flowState,
  /** @type {number} */ i,
  /** @type {Set<string>} */ forced
) {
  for (const groupId of flow.chainOf[i])
    if (groupId.startsWith('L:') ? false : flowState.collapsed.has(groupId) && !forced.has(groupId)) return groupId
  return `n:${i}`
}

/**
 * The scene: rows (functions or collapsed boxes) inside nested boxes, laid out, and the edges between
 * the rows. Rows on the diff chain are flagged `chain` (fade mode dims the rest).
 */
export function buildScene(/** @type {Flow} */ flow, /** @type {FlowState} */ flowState) {
  const chain = flowState.view === 'chain' ? diffChain(flow, flowState) : null
  const visible = visibleSet(flow, flowState, chain)
  // the changed functions' boxes stay open in the diff chain view
  /** @type {Set<string>} */ const forced = new Set()
  if (chain && flowState.view === 'chain')
    for (const i of flow.changed) if (visible.has(i)) for (const groupId of flow.chainOf[i]) forced.add(groupId)
  /** @type {Map<string, number[]>} */ const leafFns = new Map()
  for (const i of visible) {
    const representative = representativeOf(flow, flowState, i, forced)
    const list = leafFns.get(representative)
    if (list) list.push(i)
    else leafFns.set(representative, [i])
  }
  // ----- edges between drawn rows -----
  /** @type {Map<string, {id:string, a:string, b:string, kinds:number, n:number, fe:number[], chain:boolean}>} */
  const agg = new Map()
  flow.edges.forEach((edge, j) => {
    if (!flowState.kindOn[edge[2]] || !visible.has(edge[0]) || !visible.has(edge[1])) return
    const from = representativeOf(flow, flowState, edge[0], forced)
    const to = representativeOf(flow, flowState, edge[1], forced)
    if (from === to) return
    const key = `${from}\u0001${to}`
    let merged = agg.get(key)
    if (!merged) agg.set(key, (merged = { id: `e${agg.size}`, a: from, b: to, kinds: 0, n: 0, fe: [], chain: false }))
    merged.kinds |= 1 << edge[2]
    merged.n += edge[3]
    merged.fe.push(j)
    if (chain && chain.has(edge[0]) && chain.has(edge[1])) merged.chain = true
  })
  const edges = [...agg.values()]
  return { chain, vis: visible, leafFns, edges, forced }
}

const kindOfMask = (/** @type {number} */ mask) => (mask & 4 ? 2 : mask & 2 ? 1 : mask & 8 ? 3 : mask & 16 ? 4 : 0)

/**
 * Lays the scene out: layer columns left to right, project (and folder) boxes stacked in them, file
 * cards with their function rows (methods under a class header). Two passes: the second orders
 * every stack by the mean height of what its members connect to, which removes most crossings.
 */
export function layoutScene(
  /** @type {Flow} */ flow,
  /** @type {FlowState} */ flowState,
  /** @type {ReturnType<typeof buildScene>} */ scene
) {
  // the tree of drawn containers
  /** @type {Map<string, {id:string, kind:string, label:string, kids:string[], rows:string[]}>} */
  const containers = new Map()
  const node = (/** @type {string} */ id) => {
    let container = containers.get(id)
    if (!container) {
      const group = flow.groups.get(id)
      container = { id, kind: group?.kind ?? 'root', label: group?.label ?? '', kids: [], rows: [] }
      containers.set(id, container)
      const parent = group?.parent ?? (id === 'root' ? null : 'root')
      if (parent !== null) node(parent).kids.push(id)
    }
    return container
  }
  node('root')
  /** @type {Map<string, {id:string, fns:number[], label:string, kind:string, parent:string}>} */
  const rows = new Map()
  for (const [rowId, fns] of scene.leafFns) {
    let parent
    let rowLabel
    let kind
    if (rowId.startsWith('n:')) {
      const i = Number(rowId.slice(2))
      const chain = flow.chainOf[i]
      parent = chain[chain.length - 1]
      rowLabel = label(flow, i)
      kind = 'fn'
    } else {
      const group = /** @type {Group} */ (flow.groups.get(rowId))
      parent = /** @type {string} */ (group.parent)
      rowLabel = `${group.label}  (${fns.length})`
      kind = `c-${group.kind}`
    }
    rows.set(rowId, { id: rowId, fns, label: rowLabel.length > 60 ? `${rowLabel.slice(0, 58)}…` : rowLabel, kind, parent })
    node(parent).rows.push(rowId)
  }
  // a class box holds rows only; drop empty containers
  const score = (/** @type {string} */ id) => {
    const fns = rows.get(id)?.fns ?? flow.groups.get(id)?.nodes ?? []
    return (fns.some((i) => flow.nodes[i].d) ? 0 : 2) + (fns.some((i) => flow.nodes[i].en) ? 0 : 1)
  }
  const firstLine = (/** @type {string} */ id) => {
    const fns = rows.get(id)?.fns ?? flow.groups.get(id)?.nodes ?? []
    return Math.min(...fns.map((i) => flow.nodes[i].l || 0), 1e9)
  }
  for (const container of containers.values()) {
    if (container.kind === 'file' || container.kind === 'class') {
      // inside a file: module functions first, then classes, each in line order
      container.rows.sort((left, right) => firstLine(left) - firstLine(right))
      container.kids.sort((left, right) => firstLine(left) - firstLine(right))
    } else {
      container.kids.sort(
        (left, right) => score(left) - score(right) || (containers.get(left)?.label ?? '').localeCompare(containers.get(right)?.label ?? '')
      )
      container.rows.sort(
        (left, right) => score(left) - score(right) || (rows.get(left)?.label ?? '').localeCompare(rows.get(right)?.label ?? '')
      )
    }
  }
  const root = /** @type {NonNullable<ReturnType<typeof containers.get>>} */ (containers.get('root'))
  root.kids.sort((left, right) => (flow.lidx[left.slice(2)] ?? 99) - (flow.lidx[right.slice(2)] ?? 99))

  const widthOf = (/** @type {string} */ text, /** @type {number} */ extra) => Math.ceil(text.length * CHAR_WIDTH) + extra
  /** @type {Map<string, {x:number,y:number,w:number,h:number}>} */ let positions = new Map()
  const place = () => {
    positions = new Map()
    /** Measures a container and places its content at (0,0); returns size. Positions are relative, fixed below. */
    /** @type {Map<string, {w:number,h:number, items:{id:string,x:number,y:number}[]}>} */
    const rel = new Map()
    const measure = (/** @type {string} */ id) => {
      const container = /** @type {NonNullable<ReturnType<typeof containers.get>>} */ (containers.get(id))
      /** @type {{id:string,x:number,y:number}[]} */ const items = []
      let width
      let height = 0
      if (container.kind === 'file' || container.kind === 'class') {
        // a card: header, rows, class sections
        const hdr = container.kind === 'file' ? FILE_HDR : CLASS_HDR
        let y = hdr
        const inner = []
        for (const rowId of container.rows)
          inner.push({ id: rowId, w: widthOf(/** @type {any} */ (rows.get(rowId)).label, 22), h: ROW_H, row: true })
        for (const kidId of container.kids) {
          const size = measure(kidId)
          inner.push({ id: kidId, w: size.w, h: size.h, row: false })
        }
        // module-level rows first, then class sections
        const ordered = [...inner.filter((item) => item.row), ...inner.filter((item) => !item.row)]
        width = Math.max(widthOf(container.label, 30), ...ordered.map((item) => item.w + (container.kind === 'file' ? 2 * PAD : PAD)), 150)
        for (const item of ordered) {
          items.push({ id: item.id, x: container.kind === 'file' ? PAD : PAD - 2, y })
          y += item.h + ROW_GAP
        }
        height = y + (container.kind === 'file' ? PAD - ROW_GAP : 2)
        width = Math.min(width, 380)
      } else {
        // a stack (layer, project, folder, root): kids and rows top to bottom, wrapped into columns
        const top = container.kind === 'layer' ? LAYER_HDR : container.kind === 'root' ? 0 : GROUP_HDR
        const gap = container.kind === 'layer' ? GAP_GROUP : GAP_FILE
        const parts = [
          ...container.rows.map((rowId) => ({ id: rowId, w: widthOf(/** @type {any} */ (rows.get(rowId)).label, 26), h: ROW_H + 6 })),
          ...container.kids.map((kidId) => ({ id: kidId, ...measure(kidId) }))
        ]
        if (container.kind === 'root') {
          let x = 0
          for (const part of parts) {
            items.push({ id: part.id, x, y: 0 })
            x += part.w + GAP_COL
            height = Math.max(height, part.h)
          }
          width = Math.max(0, x - GAP_COL)
        } else {
          const limit = container.kind === 'layer' ? Infinity : MAX_STACK
          let x = PAD
          let y = top
          let colW = 0
          for (const part of parts) {
            if (y > top && y + part.h > limit) {
              x += colW + GAP_FILE
              y = top
              colW = 0
            }
            items.push({ id: part.id, x, y })
            y += part.h + gap
            colW = Math.max(colW, part.w)
            height = Math.max(height, y - gap + PAD)
          }
          width = Math.max(x + colW + PAD, widthOf(container.label, container.kind === 'layer' ? 40 : 34))
          height = Math.max(height, top + 10)
        }
      }
      rel.set(id, { w: width, h: height, items })
      return { w: width, h: height }
    }
    measure('root')
    const fix = (/** @type {string} */ id, /** @type {number} */ originX, /** @type {number} */ originY) => {
      const measured = /** @type {any} */ (rel.get(id))
      positions.set(id, { x: originX, y: originY, w: measured.w, h: measured.h })
      // class sections take the file card's inner width
      if (containers.get(id)?.kind === 'file')
        for (const item of measured.items) if (rel.has(item.id)) /** @type {any} */ (rel.get(item.id)).w = measured.w - 2 * item.x
      for (const item of measured.items) {
        if (rel.has(item.id)) fix(item.id, originX + item.x, originY + item.y)
        else {
          const parentW = measured.w
          const row = rows.get(item.id)
          const inCard = containers.get(id)?.kind === 'file' || containers.get(id)?.kind === 'class'
          positions.set(item.id, {
            x: originX + item.x,
            y: originY + item.y,
            w: inCard ? parentW - 2 * item.x : widthOf(row?.label ?? '', 26),
            h: inCard ? ROW_H : ROW_H + 6
          })
        }
      }
    }
    fix('root', 0, 0)
  }
  place()
  // ----- second pass: order stacks by the mean y of what they connect to outside themselves -----
  if (scene.edges.length) {
    for (let pass = 0; pass < 2; pass++) {
      /** @type {Map<string, string[]>} */ const anc = new Map()
      const ancestors = (/** @type {string} */ id) => {
        let list = anc.get(id)
        if (list) return list
        list = [id]
        let parent = rows.get(id)?.parent ?? flow.groups.get(id)?.parent ?? null
        while (parent) {
          list.push(parent)
          parent = flow.groups.get(parent)?.parent ?? null
        }
        anc.set(id, list)
        return list
      }
      const centerY = (/** @type {string} */ id) => {
        const position = positions.get(id)
        return position ? position.y + position.h / 2 : 0
      }
      /** @type {Map<string, [number, number]>} */ const bary = new Map()
      for (const edge of scene.edges) {
        const fromAncestors = ancestors(edge.a)
        const toAncestors = ancestors(edge.b)
        const toSet = new Set(toAncestors)
        const fromSet = new Set(fromAncestors)
        for (const id of fromAncestors)
          if (!toSet.has(id)) bary.set(id, [(bary.get(id)?.[0] ?? 0) + centerY(edge.b), (bary.get(id)?.[1] ?? 0) + 1])
        for (const id of toAncestors)
          if (!fromSet.has(id)) bary.set(id, [(bary.get(id)?.[0] ?? 0) + centerY(edge.a), (bary.get(id)?.[1] ?? 0) + 1])
      }
      const key = (/** @type {string} */ id) => {
        const barycenter = bary.get(id)
        return barycenter ? barycenter[0] / barycenter[1] : centerY(id) + 1e6
      }
      for (const container of containers.values()) {
        if (container.kind === 'root' || container.kind === 'file' || container.kind === 'class') continue
        container.kids.sort((left, right) => key(left) - key(right))
        container.rows.sort((left, right) => key(left) - key(right))
      }
      place()
    }
  }
  // ----- boxes and rows for drawing -----
  /** @type {{id:string, kind:string, label:string, x:number, y:number, w:number, h:number, changed:string|null, collapsedKids:number}[]} */
  const boxes = []
  const walk = (/** @type {string} */ id, /** @type {number} */ depth) => {
    const container = /** @type {NonNullable<ReturnType<typeof containers.get>>} */ (containers.get(id))
    if (id !== 'root') {
      const position = /** @type {any} */ (positions.get(id))
      const fns = flow.groups.get(id)?.nodes ?? []
      const diffStates = fns.filter((i) => scene.vis.has(i) && flow.nodes[i].d).map((i) => flow.nodes[i].d)
      boxes.push({
        id,
        kind: container.kind,
        label: container.label,
        x: position.x,
        y: position.y,
        w: position.w,
        h: position.h,
        changed: diffStates.length ? (diffStates.every((state) => state === 'added') ? 'added' : 'changed') : null,
        collapsedKids: depth
      })
    }
    for (const kidId of container.kids) walk(kidId, depth + 1)
  }
  walk('root', 0)
  const rowList = [...rows.values()].map((row) => {
    const position = /** @type {any} */ (positions.get(row.id))
    return { ...row, x: position.x, y: position.y, w: position.w, h: position.h }
  })
  const rootPos = /** @type {any} */ (positions.get('root'))
  return {
    boxes,
    rows: rowList,
    positions,
    bbox: { x: 0, y: 0, w: rootPos.w, h: rootPos.h },
    edges: scene.edges.map((edge) => ({ ...edge, k: kindOfMask(edge.kinds), d: edgePath(positions, edge.a, edge.b, rows) }))
  }
}

/** A curve from the caller's right side to the callee: forward into its left side, back or within a column around the right. */
export function edgePath(
  /** @type {Map<string, {x:number,y:number,w:number,h:number}>} */ positions,
  /** @type {string} */ fromId,
  /** @type {string} */ toId,
  /** @type {Map<string, any>} */ _rows
) {
  const fromBox = positions.get(fromId)
  const toBox = positions.get(toId)
  if (!fromBox || !toBox) return ''
  const startX = fromBox.x + fromBox.w
  const startY = fromBox.y + fromBox.h / 2
  const endY = toBox.y + toBox.h / 2
  const round = (/** @type {number} */ value) => Math.round(value * 10) / 10
  if (toBox.x >= startX + 16) {
    const endX = toBox.x
    const bend = Math.max(30, (endX - startX) * 0.45)
    return `M${round(startX)},${round(startY)} C${round(startX + bend)},${round(startY)} ${round(endX - bend)},${round(endY)} ${round(endX)},${round(endY)}`
  }
  if (toBox.x + toBox.w <= fromBox.x - 16) {
    // a call to the left: out of the caller's left side into the callee's right side
    const startLeft = fromBox.x
    const endX = toBox.x + toBox.w
    const bend = Math.max(30, (startLeft - endX) * 0.45)
    return `M${round(startLeft)},${round(startY)} C${round(startLeft - bend)},${round(startY)} ${round(endX + bend)},${round(endY)} ${round(endX)},${round(endY)}`
  }
  // same column: a loop on the right
  const loopEndX = toBox.x + toBox.w
  const bulge = Math.min(140, 26 + Math.abs(endY - startY) * 0.18)
  const loopX = Math.max(startX, loopEndX) + bulge
  return `M${round(startX)},${round(startY)} C${round(loopX)},${round(startY)} ${round(loopX)},${round(endY)} ${round(loopEndX)},${round(endY)}`
}

/** Rows and edges lit by a selection: callers and callees up to `depth` along the drawn edges. */
export function selectionSets(/** @type {{a:string,b:string,id:string}[]} */ edges, /** @type {string} */ id, /** @type {number} */ depth) {
  /** @type {Map<string, any[]>} */ const out = new Map()
  /** @type {Map<string, any[]>} */ const inn = new Map()
  for (const edge of edges) {
    ;(out.get(edge.a) ?? out.set(edge.a, []).get(edge.a))?.push(edge)
    ;(inn.get(edge.b) ?? inn.set(edge.b, []).get(edge.b))?.push(edge)
  }
  const rowsLit = new Set([id])
  const edgesLit = new Set()
  const bfs = (/** @type {Map<string, any[]>} */ adj, /** @type {'a'|'b'} */ end) => {
    let front = [id]
    const seen = new Set([id])
    for (let step = 0; step < depth && front.length; step++) {
      /** @type {string[]} */ const next = []
      for (const id of front) {
        for (const edge of adj.get(id) ?? []) {
          edgesLit.add(edge.id)
          const target = edge[end]
          if (!seen.has(target)) {
            seen.add(target)
            rowsLit.add(target)
            next.push(target)
          }
        }
      }
      front = next
    }
  }
  bfs(out, 'b')
  bfs(inn, 'a')
  return { rowsLit, edgesLit }
}

/** Functions whose name, class or file path contains the query. */
export function searchFlow(/** @type {Flow} */ flow, /** @type {string} */ query) {
  const needle = query.trim().toLowerCase()
  if (!needle) return []
  /** @type {number[]} */ const hits = []
  flow.nodes.forEach((node, i) => {
    if (`${fullName(flow, i)} ${node.f >= 0 ? flow.files[node.f].p : (node.pkg ?? '')}`.toLowerCase().includes(needle)) hits.push(i)
  })
  return hits
}

// ---------- side panel HTML ----------

const badge = (/** @type {string} */ text, cls = '') => `<span class="badge${cls ? ` ${cls}` : ''}">${escapeHtml(text)}</span>`
const diffBadge = (/** @type {string|undefined} */ state) => (state ? badge(state, `fl-b-${state}`) : '')
function functionLink(/** @type {Flow} */ flow, /** @type {number} */ i, extra = '') {
  const node = flow.nodes[i]
  const where = node.f >= 0 ? `${flow.files[node.f].p}:${node.l}` : node.sig
  return `<li>${extra}<a data-fn="${i}" title="${escapeHtml(where)}">${escapeHtml(fullName(flow, i))}</a>${diffBadge(node.d)}${node.t ? ' <span class="hint">infra</span>' : ''}</li>`
}
const kindBadge = (/** @type {number} */ kindIndex, /** @type {number} */ count) =>
  `<span class="badge fl-k${kindIndex}" title="${count} call site${count > 1 ? 's' : ''}">${escapeHtml(KLABEL[/** @type {'direct'} */ (KINDS[kindIndex])])}${count > 1 ? ` ×${count}` : ''}</span>`
/** A function's diff as HTML lines (added, removed, context). */
export function diffHtml(/** @type {string} */ text) {
  return text
    .split('\n')
    .map((line) => `<span class="${line[0] === '+' ? 'fl-da' : line[0] === '-' ? 'fl-dd' : ''}">${escapeHtml(line) || ' '}</span>`)
    .join('\n')
}
/** The items a function or box can hide / make transparent: itself and its containers. */
export function targetsFor(/** @type {Flow} */ flow, /** @type {string} */ id) {
  /** @type {[string, string][]} */ const targets = []
  if (id.startsWith('n:')) targets.push(['function', id])
  const group = flow.groups.get(id)
  if (group) targets.push([group.kind, id])
  const anc = id.startsWith('n:')
    ? flow.chainOf[Number(id.slice(2))]
    : (() => {
        /** @type {string[]} */ const ancestors = []
        let parent = group?.parent ?? null
        while (parent) {
          ancestors.unshift(parent)
          parent = flow.groups.get(parent)?.parent ?? null
        }
        return ancestors
      })()
  for (const groupId of [...anc].reverse()) {
    const kind = flow.groups.get(groupId)?.kind
    if (kind && kind !== 'layer' && !targets.some((target) => target[1] === groupId))
      targets.push([kind === 'class' ? 'class' : kind, groupId])
  }
  return targets
}
/** The display name of a node or box id. */
export function nameOf(/** @type {Flow} */ flow, /** @type {string} */ id) {
  if (id.startsWith('n:')) return fullName(flow, Number(id.slice(2)))
  const group = flow.groups.get(id)
  return group ? `${group.kind} ${group.label}` : id
}
function actionsHtml(
  /** @type {Flow} */ flow,
  /** @type {FlowState} */ flowState,
  /** @type {string} */ id,
  /** @type {{canComment:boolean}} */ options
) {
  let html = '<div class="fl-actions">'
  if (id.startsWith('n:')) {
    const i = Number(id.slice(2))
    const node = flow.nodes[i]
    if (node.f >= 0 && !node.old)
      html += `<button class="small primary" data-act="open" data-t="${i}" title="Open ${escapeHtml(flow.files[node.f].p)} at line ${node.l} in Orca's editor">Open in editor · L${node.l}</button>`
    if (node.d && node.cm && options.canComment)
      html += `<button class="small" data-act="comment" data-t="${i}" title="Write a draft review comment on this function's changed lines">💬 Make comment</button>`
  }
  html += `<button class="small" data-act="isolate" data-t="${escapeHtml(id)}" title="Show only this and its callers / callees (depth)">Isolate chain</button>`
  const fileGroup = id.startsWith('n:') ? fileGroupId(flow, Number(id.slice(2))) : flow.groups.get(id)?.kind !== 'layer' ? id : null
  if (fileGroup && flow.groups.has(fileGroup))
    html += `<button class="small" data-act="toggle" data-t="${escapeHtml(fileGroup)}">${flowState.collapsed.has(fileGroup) ? 'Expand' : 'Collapse'} ${escapeHtml(flow.groups.get(fileGroup)?.kind ?? '')}</button>`
  html += '</div><div class="fl-actions">'
  for (const [kind, targetId] of targetsFor(flow, id).slice(0, 4))
    html += `<button class="small" data-act="hide" data-t="${escapeHtml(targetId)}" title="Hide ${escapeHtml(nameOf(flow, targetId))}">Hide ${escapeHtml(kind)}</button>`
  html += '</div><div class="fl-actions">'
  for (const [kind, targetId] of targetsFor(flow, id).slice(0, 4))
    html += `<button class="small" data-act="transp" data-t="${escapeHtml(targetId)}" title="Draw ${escapeHtml(nameOf(flow, targetId))} transparent">${flowState.transp.has(targetId) ? 'Opaque' : 'Transparent'} ${escapeHtml(kind)}</button>`
  return `${html}</div>`
}

/** The side panel: the selected function or box, else an overview; and the restore list. */
export function sideHtml(
  /** @type {Flow} */ flow,
  /** @type {FlowState} */ flowState,
  /** @type {{canComment:boolean, chainSize?:number, shown?:number, layoutMs?:number}} */ options
) {
  const id = flowState.sel
  let html = ''
  if (flowState.focus)
    html += `<div class="fl-iso"><span>Isolated: <b>${escapeHtml(flowState.focusLabel)}</b> (${flowState.focus.size} functions)</span> <button class="small" data-act="unisolate">Show all</button></div>`
  if (id && id.startsWith('n:') && flow.nodes[Number(id.slice(2))]) {
    const i = Number(id.slice(2))
    const node = flow.nodes[i]
    const file = node.f >= 0 ? flow.files[node.f] : null
    html += `<h2>${escapeHtml(fullName(flow, i))}</h2>`
    html += `<div class="hint">${escapeHtml(node.k)}${node.x ? ' · exported' : ''}${node.en ? ` · <b>entry point (${escapeHtml(node.en)})</b>` : ''} ${diffBadge(node.d)} ${(node.tg ?? []).map((tag) => `<span class="tag t-${escapeHtml(tag)}">${escapeHtml(tag)}</span>`).join(' ')}</div>`
    if (node.t)
      html += `<div class="hint">Transparent by the <b>${escapeHtml(node.t)}</b> rule (${escapeHtml(flow.rules.find((/** @type {any} */ rule) => rule.id === node.t)?.why ?? 'infrastructure')}): the diff chain does not walk through it.</div>`
    if (file)
      html += `<div class="hint"><code>${escapeHtml(file.p)}:${node.l}${node.e > node.l ? `-${node.e}` : ''}</code>${node.old ? ' (base version: deleted at the head)' : ''}<br>layer <code>${escapeHtml(flow.layerOf(i))}</code>${file.why ? ` (${escapeHtml(file.why)})` : ''} · project <code>${escapeHtml(file.proj ?? '')}</code></div>`
    if (node.cdk?.length)
      html += `<div class="hint">referenced by ${node.cdk.map((stackPath) => `<code>${escapeHtml(stackPath)}</code>`).join(', ')}</div>`
    html += `<pre class="fl-sig">${escapeHtml(node.sig)}</pre>`
    html += actionsHtml(flow, flowState, id, options)
    const ins = flow.inn[i].map((j) => flow.edges[j])
    const outs = flow.out[i].map((j) => flow.edges[j])
    html += `<h3>Callers (${ins.length})</h3><ul class="fl-lst">${ins.map((edge) => functionLink(flow, edge[0], kindBadge(edge[2], edge[3]))).join('') || '<li class="hint">none found</li>'}</ul>`
    html += `<h3>Callees (${outs.length})</h3><ul class="fl-lst">${outs.map((edge) => functionLink(flow, edge[1], kindBadge(edge[2], edge[3]))).join('') || '<li class="hint">none</li>'}</ul>`
    if (flow.diffs[i])
      html += `<h3>Diff in this ${options.canComment || flow.meta.mr ? (flow.meta.mr?.provider === 'github' ? 'PR' : 'MR') : 'branch'}</h3><pre class="fl-diff">${diffHtml(flow.diffs[i])}</pre>`
  } else if (id && flow.groups.has(id)) {
    const group = /** @type {Group} */ (flow.groups.get(id))
    html += `<h2>${escapeHtml(group.label)}</h2><div class="hint">${escapeHtml(group.kind)} · ${group.nodes.length} function${group.nodes.length === 1 ? '' : 's'}${group.kind === 'file' && id !== 'F:ext' ? `<br><code>${escapeHtml(flow.files[Number(id.slice(2))]?.p ?? '')}</code>` : ''}</div>`
    html += actionsHtml(flow, flowState, id, options)
    html += `<h3>Functions</h3><ul class="fl-lst">${group.nodes
      .slice(0, 300)
      .map((i) => functionLink(flow, i))
      .join('')}${group.nodes.length > 300 ? `<li class="hint">… ${group.nodes.length - 300} more</li>` : ''}</ul>`
  } else {
    const counts = flow.meta.counts ?? {}
    html += `<h2>Flow <span class="badge fl-alpha">ALPHA</span></h2>`
    html += `<div class="hint">Functions as rows in a box per file, calls as arrows, columns by layer (API → Services → Repository → Other → External). ${flowState.view === 'chain' ? '<b>Diff chain:</b> the changed functions, the call paths from entry points to them and from them down to externals.' : '<b>Whole app:</b> everything in the scope.'}</div>`
    html += `<h3>How to use</h3><div class="hint">Click a function: its callers and callees light up (Depth). Double-click a file header: collapse or expand it. Right-click: hide, make transparent, isolate. Functions of common infrastructure (logging, middleware, metrics, DI setup, infra) are drawn transparent and the chain does not walk through them.</div>`
    html += `<h3>Counts</h3><div class="hint">${counts.functions ?? 0} functions in ${flow.files.length} files · ${counts.edges ?? 0} calls (${Object.entries(
      counts.edgesPerKind ?? {}
    )
      .map(([kind, count]) => `${escapeHtml(KLABEL[/** @type {'direct'} */ (kind)] ?? kind)} ${count}`)
      .join(
        ', '
      )}) · ${flow.entries.length} entry points · ${counts.externals ?? 0} external packages${options.chainSize !== undefined ? ` · diff chain ${options.chainSize}` : ''}${options.shown !== undefined ? ` · ${options.shown} drawn` : ''}</div>`
    if (flow.meta.scope?.why) html += `<div class="hint">Scope: ${escapeHtml(flow.meta.scope.why)}.</div>`
    if (flow.changed.length)
      html += `<h3>Changed (${flow.changed.length})</h3><ul class="fl-lst">${flow.changed
        .slice(0, 200)
        .map((i) => functionLink(flow, i))
        .join('')}</ul>`
    else
      html +=
        '<h3>Changed</h3><div class="hint">No changed functions in the scope (the changes are in other files, or only in types and constants).</div>'
    if (flow.entries.length)
      html += `<h3>Entry points (${flow.entries.length})</h3><ul class="fl-lst">${flow.entries
        .slice(0, 100)
        .map((i) => functionLink(flow, i, badge(flow.nodes[i].en ?? 'entry')))
        .join('')}</ul>`
    const unresolved = Object.entries(counts.unresolved ?? {})
    if (unresolved.length)
      html += `<h3>Calls not resolved</h3><ul class="fl-lst">${unresolved
        .slice(0, 8)
        .map(
          ([why, entry]) =>
            `<li class="hint" title="${escapeHtml(/** @type {any} */ (entry.ex ?? []).join('\n'))}">${/** @type {any} */ (entry).n} × ${escapeHtml(why)}</li>`
        )
        .join('')}</ul>`
  }
  // restore list
  const hid = [...flowState.hidden]
  const transparent = [...flowState.transp]
  const rules = flow.rules
  if (hid.length || transparent.length || rules.length) {
    html += '<h3>Hidden and transparent</h3><ul class="fl-lst">'
    html += hid
      .map(
        (id) => `<li>${badge('hidden')}<span>${escapeHtml(nameOf(flow, id))}</span> <a data-restore="${escapeHtml(id)}">restore</a></li>`
      )
      .join('')
    html += transparent
      .map(
        (id) =>
          `<li>${badge('transparent')}<span>${escapeHtml(nameOf(flow, id))}</span> <a data-untransp="${escapeHtml(id)}">restore</a></li>`
      )
      .join('')
    html += rules
      .map(
        (/** @type {any} */ rule) =>
          `<li>${badge(flowState.rulesOff.has(rule.id) ? 'rule off' : 'rule')}<span title="layoutRules → flow">${escapeHtml(rule.why)} (${rule.n})</span> <a data-rule="${escapeHtml(rule.id)}">${flowState.rulesOff.has(rule.id) ? 'make transparent' : 'make opaque'}</a></li>`
      )
      .join('')
    html += '</ul>'
    if (hid.length || transparent.length)
      html += '<div class="fl-actions"><button class="small" data-act="restoreAll">Restore all</button></div>'
  }
  return html
}

/** The legend under the graph. */
export function legendHtml() {
  const lines = KINDS.map(
    (kind, i) => `<span><i class="fl-lg fl-k${i}"></i>${escapeHtml(KLABEL[/** @type {'direct'} */ (kind)])}</span>`
  ).join('')
  return `${lines}<span><b class="fl-sw fl-added"></b>added</span><span><b class="fl-sw fl-changed"></b>changed</span><span><b class="fl-sw fl-deleted"></b>deleted</span><span><b class="fl-sw fl-entry"></b>▶ entry point</span><span><b class="fl-sw fl-transp"></b>infrastructure</span>`
}
