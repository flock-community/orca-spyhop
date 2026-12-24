// @ts-check
// Flow tab (alpha): the call graph's view model, a small layered layout of its own (no library:
// columns per layer, file cards with function rows, stacks ordered by their connections) and the
// side panel's HTML. Pure functions, so the tests run them in Node; flow.js draws and wires them.
import { esc } from './logic.js'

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
const CH = 6.4 // px per character at 11px
const MAX_STACK = 1600 // a project box taller than this wraps into sub-columns

/**
 * @typedef {{ n: string, c: string, k: string, f: number, l: number, e: number, x: number, sig: string, en?: string, d?: string, tg?: string[], t?: string, pkg?: string, cdk?: string[], cm?: {h:number,a:number,b:number}, old?: number }} FNode
 * @typedef {{ p: string, test: number, proj?: string, pr?: string, g?: string, layer?: string, why?: string, st?: string, t?: string, root?: number }} FFile
 * @typedef {{ id: string, kind: string, label: string, parent: string|null, nodes: number[], kids: string[] }} Group
 */

/** The graph JSON from the worker, with adjacency, groups and labels. */
export function prepareFlow(/** @type {any} */ G) {
  /** @type {FNode[]} */ const N = G.nodes
  /** @type {FFile[]} */ const F = G.files
  /** @type {[number, number, number, number][]} */ const E = G.edges
  /** @type {[string, string][]} */ const layers = G.layers ?? [
    ['tests', 'Tests'],
    ['api', 'API / entry points'],
    ['services', 'Services'],
    ['repository', 'Repository'],
    ['other', 'Other'],
    ['external', 'External']
  ]
  const lidx = Object.fromEntries(layers.map((l, i) => [l[0], i]))
  /** @type {number[][]} */ const out = N.map(() => [])
  /** @type {number[][]} */ const inn = N.map(() => [])
  E.forEach((e, j) => {
    out[e[0]].push(j)
    inn[e[1]].push(j)
  })
  /** @type {Map<string, Group>} */ const groups = new Map()
  const grp = (/** @type {string} */ id, /** @type {string} */ kind, /** @type {string} */ label, /** @type {string|null} */ parent) => {
    let g = groups.get(id)
    if (!g) {
      g = { id, kind, label, parent, nodes: [], kids: [] }
      groups.set(id, g)
      if (parent) groups.get(parent)?.kids.push(id)
    }
    return g
  }
  const layerOf = (/** @type {number} */ i) =>
    N[i].k === 'external' ? 'external' : N[i].k === 'test' ? 'tests' : (F[N[i].f]?.layer ?? 'other')
  // a folder level only where a project has many files in more than one folder
  /** @type {Map<string, {files: Set<number>, folders: Set<string>}>} */ const per = new Map()
  N.forEach((n, i) => {
    if (n.f < 0) return
    const f = F[n.f]
    const k = `${layerOf(i)}|${f.proj ?? ''}`
    const x = per.get(k) ?? { files: new Set(), folders: new Set() }
    x.files.add(n.f)
    x.folders.add(f.g ?? '')
    per.set(k, x)
  })
  /** @type {Map<number, Set<string>>} */ const fileClasses = new Map()
  N.forEach((n, i) => {
    if (n.f < 0 || n.k === 'test') return
    const s = fileClasses.get(n.f) ?? new Set()
    s.add(n.c)
    fileClasses.set(n.f, s)
  })
  /** @type {string[][]} */
  const chainOf = N.map((n, i) => {
    const L = layerOf(i)
    const lid = `L:${L}`
    grp(lid, 'layer', layers[lidx[L] ?? lidx.other]?.[1] ?? L, null)
    if (n.k === 'external') {
      grp('F:ext', 'file', 'packages', lid)
      return [lid, 'F:ext']
    }
    const f = F[n.f]
    const pid = `P:${L}|${f.proj ?? ''}`
    grp(pid, 'project', f.proj || '(root)', lid)
    const ch = [lid, pid]
    let parent = pid
    const x = per.get(`${L}|${f.proj ?? ''}`)
    if (x && x.files.size > 8 && x.folders.size > 1) {
      parent = `D:${L}|${f.proj ?? ''}|${f.g ?? ''}`
      grp(parent, 'folder', `${f.g || '(top)'}/`, pid)
      ch.push(parent)
    }
    const fid = `F:${n.f}`
    grp(fid, 'file', baseName(f.p), parent)
    ch.push(fid)
    if (n.c && n.k !== 'test') {
      const cid = `C:${n.f}|${n.c}`
      grp(cid, 'class', n.c, fid)
      ch.push(cid)
    }
    return ch
  })
  chainOf.forEach((ch, i) => ch.forEach((g) => groups.get(g)?.nodes.push(i)))
  const changed = N.map((n, i) => (n.d ? i : -1)).filter((i) => i >= 0)
  const entries = N.map((n, i) => (n.en ? i : -1)).filter((i) => i >= 0)
  return {
    G,
    N,
    F,
    E,
    out,
    inn,
    groups,
    chainOf,
    layers,
    lidx,
    layerOf,
    changed,
    entries,
    diffs: G.diffs ?? {},
    rules: G.rules ?? [],
    meta: G.meta ?? {}
  }
}
/** @typedef {ReturnType<typeof prepareFlow>} Flow */

export const baseName = (/** @type {string} */ p) => p.split('/').pop() ?? p
export function fullName(/** @type {Flow} */ M, /** @type {number} */ i) {
  const n = M.N[i]
  return (n.c && n.k !== 'test' ? `${n.c}.` : '') + n.n
}
export function label(/** @type {Flow} */ M, /** @type {number} */ i) {
  const n = M.N[i]
  if (n.k === 'ctor-implicit') return 'constructor (implicit)'
  if (n.k === 'test') return `✓ ${n.n}`
  return `${n.en ? '▶ ' : ''}${n.k === 'deleted' ? '✕ ' : ''}${n.n}${n.k === 'method' || n.k === 'function' || n.k === 'arrow' || n.k === 'ctor' || n.k === 'deleted' ? '()' : ''}`
}
export const fileG = (/** @type {Flow} */ M, /** @type {number} */ i) => (M.N[i].f >= 0 ? `F:${M.N[i].f}` : 'F:ext')
const isTest = (/** @type {Flow} */ M, /** @type {number} */ i) => M.N[i].k === 'test' || (M.N[i].f >= 0 && !!M.F[M.N[i].f]?.test)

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

export function ruleTransparent(/** @type {Flow} */ M, /** @type {FlowState} */ st, /** @type {number} */ i) {
  const t = M.N[i].t
  return !!t && !st.rulesOff.has(t)
}
export function isTransparent(/** @type {Flow} */ M, /** @type {FlowState} */ st, /** @type {number} */ i) {
  return ruleTransparent(M, st, i) || st.transp.has(`n:${i}`) || M.chainOf[i].some((g) => st.transp.has(g))
}
const isHidden = (/** @type {Flow} */ M, /** @type {FlowState} */ st, /** @type {number} */ i) =>
  st.hidden.has(`n:${i}`) || M.chainOf[i].some((g) => st.hidden.has(g))

/**
 * The diff chain: the changed functions, every caller path up to them (entry points included) and
 * every callee path down from them (to externals). It does not walk on through transparent
 * (infrastructure) or hidden functions, and only through tests when tests are shown.
 */
export function diffChain(/** @type {Flow} */ M, /** @type {FlowState} */ st) {
  const start = M.changed.filter((i) => !isHidden(M, st, i) && (st.tests || !isTest(M, i)))
  /** @type {Map<number, number>} */ const dist = new Map(start.map((i) => [i, 0]))
  const walk = (/** @type {number[][]} */ adj, /** @type {0|1} */ end) => {
    /** @type {Map<number, number>} */ const seen = new Map(start.map((i) => [i, 0]))
    let front = [...start]
    for (let d = 1; front.length && d <= st.depth; d++) {
      /** @type {number[]} */ const next = []
      for (const i of front) {
        if (d > 1 && isTransparent(M, st, i) && !M.N[i].d) continue // reached, but not walked through
        for (const j of adj[i]) {
          const e = M.E[j]
          if (!st.kindOn[e[2]]) continue
          const t = e[end]
          if (seen.has(t) || isHidden(M, st, t) || (!st.tests && isTest(M, t)) || (!st.exts && M.N[t].k === 'external')) continue
          seen.set(t, d)
          if (!dist.has(t) || /** @type {number} */ (dist.get(t)) > d) dist.set(t, d)
          next.push(t)
        }
      }
      front = next
    }
  }
  walk(M.inn, 0)
  walk(M.out, 1)
  return new Set(dist.keys())
}

/** Functions within `depth` calls of `start`, up and down (edge kind filters on). */
export function neighbourhood(
  /** @type {Flow} */ M,
  /** @type {number[]} */ start,
  /** @type {number} */ depth,
  /** @type {FlowState} */ st
) {
  const set = new Set(start)
  const go = (/** @type {number[][]} */ adj, /** @type {0|1} */ end) => {
    let front = [...start]
    const seen = new Set(start)
    for (let d = 0; d < depth && front.length; d++) {
      /** @type {number[]} */ const nx = []
      for (const i of front) {
        for (const j of adj[i]) {
          const e = M.E[j]
          if (!st.kindOn[e[2]]) continue
          const t = e[end]
          if (!seen.has(t)) {
            seen.add(t)
            set.add(t)
            nx.push(t)
          }
        }
      }
      front = nx
    }
  }
  go(M.out, 1)
  go(M.inn, 0)
  return set
}

/** Which functions are drawn: filters, hidden items, the diff chain (when it hides the rest) and isolation. */
export function visibleSet(/** @type {Flow} */ M, /** @type {FlowState} */ st, /** @type {Set<number>|null} */ chain) {
  /** @type {Set<number>} */ const vis = new Set()
  for (let i = 0; i < M.N.length; i++) {
    const n = M.N[i]
    if (!st.tests && isTest(M, i)) continue
    if (!st.exts && n.k === 'external') continue
    if (isHidden(M, st, i)) continue
    if (st.view === 'chain' && !st.fade && chain && !chain.has(i)) continue
    if (st.focus && !st.focus.has(i)) continue
    if (n.k === 'external' && !M.inn[i].some((j) => st.kindOn[M.E[j][2]])) continue
    vis.add(i)
  }
  return vis
}

/** Start collapsed at file level when more functions than `threshold` would be drawn. */
export function initialCollapse(/** @type {Flow} */ M, /** @type {FlowState} */ st, /** @type {number} */ threshold) {
  st.collapsed.clear()
  const chain = st.view === 'chain' ? diffChain(M, st) : null
  const vis = visibleSet(M, st, chain)
  if (vis.size <= threshold) return false
  for (const [id, g] of M.groups) if (g.kind === 'file' && id !== 'F:ext') st.collapsed.add(id)
  return true
}

/** The box or row that stands for function i: its first collapsed group, else the function. */
function repOf(/** @type {Flow} */ M, /** @type {FlowState} */ st, /** @type {number} */ i, /** @type {Set<string>} */ forced) {
  for (const g of M.chainOf[i]) if (g.startsWith('L:') ? false : st.collapsed.has(g) && !forced.has(g)) return g
  return `n:${i}`
}

/**
 * The scene: rows (functions or collapsed boxes) inside nested boxes, laid out, and the edges between
 * the rows. Rows on the diff chain are flagged `chain` (fade mode dims the rest).
 */
export function buildScene(/** @type {Flow} */ M, /** @type {FlowState} */ st) {
  const chain = st.view === 'chain' ? diffChain(M, st) : null
  const vis = visibleSet(M, st, chain)
  // the changed functions' boxes stay open in the diff chain view
  /** @type {Set<string>} */ const forced = new Set()
  if (chain && st.view === 'chain') for (const i of M.changed) if (vis.has(i)) for (const g of M.chainOf[i]) forced.add(g)
  /** @type {Map<string, number[]>} */ const leafFns = new Map()
  for (const i of vis) {
    const r = repOf(M, st, i, forced)
    const a = leafFns.get(r)
    if (a) a.push(i)
    else leafFns.set(r, [i])
  }
  // ----- edges between drawn rows -----
  /** @type {Map<string, {id:string, a:string, b:string, kinds:number, n:number, fe:number[], chain:boolean}>} */
  const agg = new Map()
  M.E.forEach((e, j) => {
    if (!st.kindOn[e[2]] || !vis.has(e[0]) || !vis.has(e[1])) return
    const a = repOf(M, st, e[0], forced)
    const b = repOf(M, st, e[1], forced)
    if (a === b) return
    const k = `${a}\u0001${b}`
    let x = agg.get(k)
    if (!x) agg.set(k, (x = { id: `e${agg.size}`, a, b, kinds: 0, n: 0, fe: [], chain: false }))
    x.kinds |= 1 << e[2]
    x.n += e[3]
    x.fe.push(j)
    if (chain && chain.has(e[0]) && chain.has(e[1])) x.chain = true
  })
  const edges = [...agg.values()]
  return { chain, vis, leafFns, edges, forced }
}

const kindOfMask = (/** @type {number} */ m) => (m & 4 ? 2 : m & 2 ? 1 : m & 8 ? 3 : m & 16 ? 4 : 0)

/**
 * Lays the scene out: layer columns left to right, project (and folder) boxes stacked in them, file
 * cards with their function rows (methods under a class header). Two passes: the second orders
 * every stack by the mean height of what its members connect to, which removes most crossings.
 */
export function layoutScene(/** @type {Flow} */ M, /** @type {FlowState} */ st, /** @type {ReturnType<typeof buildScene>} */ sc) {
  // the tree of drawn containers
  /** @type {Map<string, {id:string, kind:string, label:string, kids:string[], rows:string[]}>} */
  const T = new Map()
  const node = (/** @type {string} */ id) => {
    let t = T.get(id)
    if (!t) {
      const g = M.groups.get(id)
      t = { id, kind: g?.kind ?? 'root', label: g?.label ?? '', kids: [], rows: [] }
      T.set(id, t)
      const parent = g?.parent ?? (id === 'root' ? null : 'root')
      if (parent !== null) node(parent).kids.push(id)
    }
    return t
  }
  node('root')
  /** @type {Map<string, {id:string, fns:number[], label:string, kind:string, parent:string}>} */
  const rows = new Map()
  for (const [r, fns] of sc.leafFns) {
    let parent
    let lab
    let kind
    if (r.startsWith('n:')) {
      const i = Number(r.slice(2))
      const ch = M.chainOf[i]
      parent = ch[ch.length - 1]
      lab = label(M, i)
      kind = 'fn'
    } else {
      const g = /** @type {Group} */ (M.groups.get(r))
      parent = /** @type {string} */ (g.parent)
      lab = `${g.label}  (${fns.length})`
      kind = `c-${g.kind}`
    }
    rows.set(r, { id: r, fns, label: lab.length > 60 ? `${lab.slice(0, 58)}…` : lab, kind, parent })
    node(parent).rows.push(r)
  }
  // a class box holds rows only; drop empty containers
  const score = (/** @type {string} */ id) => {
    const fns = rows.get(id)?.fns ?? M.groups.get(id)?.nodes ?? []
    return (fns.some((i) => M.N[i].d) ? 0 : 2) + (fns.some((i) => M.N[i].en) ? 0 : 1)
  }
  const firstLine = (/** @type {string} */ id) => {
    const fns = rows.get(id)?.fns ?? M.groups.get(id)?.nodes ?? []
    return Math.min(...fns.map((i) => M.N[i].l || 0), 1e9)
  }
  for (const t of T.values()) {
    if (t.kind === 'file' || t.kind === 'class') {
      // inside a file: module functions first, then classes, each in line order
      t.rows.sort((a, b) => firstLine(a) - firstLine(b))
      t.kids.sort((a, b) => firstLine(a) - firstLine(b))
    } else {
      t.kids.sort((a, b) => score(a) - score(b) || (T.get(a)?.label ?? '').localeCompare(T.get(b)?.label ?? ''))
      t.rows.sort((a, b) => score(a) - score(b) || (rows.get(a)?.label ?? '').localeCompare(rows.get(b)?.label ?? ''))
    }
  }
  const root = /** @type {NonNullable<ReturnType<typeof T.get>>} */ (T.get('root'))
  root.kids.sort((a, b) => (M.lidx[a.slice(2)] ?? 99) - (M.lidx[b.slice(2)] ?? 99))

  const widthOf = (/** @type {string} */ s, /** @type {number} */ extra) => Math.ceil(s.length * CH) + extra
  /** @type {Map<string, {x:number,y:number,w:number,h:number}>} */ let pos = new Map()
  const place = () => {
    pos = new Map()
    /** Measures a container and places its content at (0,0); returns size. Positions are relative, fixed below. */
    /** @type {Map<string, {w:number,h:number, items:{id:string,x:number,y:number}[]}>} */
    const rel = new Map()
    const measure = (/** @type {string} */ id) => {
      const t = /** @type {NonNullable<ReturnType<typeof T.get>>} */ (T.get(id))
      /** @type {{id:string,x:number,y:number}[]} */ const items = []
      let w = 0
      let h = 0
      if (t.kind === 'file' || t.kind === 'class') {
        // a card: header, rows, class sections
        const hdr = t.kind === 'file' ? FILE_HDR : CLASS_HDR
        let y = hdr
        const inner = []
        for (const r of t.rows) inner.push({ id: r, w: widthOf(/** @type {any} */ (rows.get(r)).label, 22), h: ROW_H, row: true })
        for (const k of t.kids) {
          const m = measure(k)
          inner.push({ id: k, w: m.w, h: m.h, row: false })
        }
        // module-level rows first, then class sections
        const ordered = [...inner.filter((x) => x.row), ...inner.filter((x) => !x.row)]
        w = Math.max(widthOf(t.label, 30), ...ordered.map((x) => x.w + (t.kind === 'file' ? 2 * PAD : PAD)), 150)
        for (const x of ordered) {
          items.push({ id: x.id, x: t.kind === 'file' ? PAD : PAD - 2, y })
          y += x.h + ROW_GAP
        }
        h = y + (t.kind === 'file' ? PAD - ROW_GAP : 2)
        w = Math.min(w, 380)
      } else {
        // a stack (layer, project, folder, root): kids and rows top to bottom, wrapped into columns
        const top = t.kind === 'layer' ? LAYER_HDR : t.kind === 'root' ? 0 : GROUP_HDR
        const gap = t.kind === 'layer' ? GAP_GROUP : GAP_FILE
        const parts = [
          ...t.rows.map((r) => ({ id: r, w: widthOf(/** @type {any} */ (rows.get(r)).label, 26), h: ROW_H + 6 })),
          ...t.kids.map((k) => ({ id: k, ...measure(k) }))
        ]
        if (t.kind === 'root') {
          let x = 0
          for (const p of parts) {
            items.push({ id: p.id, x, y: 0 })
            x += p.w + GAP_COL
            h = Math.max(h, p.h)
          }
          w = Math.max(0, x - GAP_COL)
        } else {
          const limit = t.kind === 'layer' ? Infinity : MAX_STACK
          let x = PAD
          let y = top
          let colW = 0
          for (const p of parts) {
            if (y > top && y + p.h > limit) {
              x += colW + GAP_FILE
              y = top
              colW = 0
            }
            items.push({ id: p.id, x, y })
            y += p.h + gap
            colW = Math.max(colW, p.w)
            h = Math.max(h, y - gap + PAD)
          }
          w = Math.max(x + colW + PAD, widthOf(t.label, t.kind === 'layer' ? 40 : 34))
          h = Math.max(h, top + 10)
        }
      }
      rel.set(id, { w, h, items })
      return { w, h }
    }
    measure('root')
    const fix = (/** @type {string} */ id, /** @type {number} */ ox, /** @type {number} */ oy) => {
      const r = /** @type {any} */ (rel.get(id))
      pos.set(id, { x: ox, y: oy, w: r.w, h: r.h })
      // class sections take the file card's inner width
      if (T.get(id)?.kind === 'file') for (const it of r.items) if (rel.has(it.id)) /** @type {any} */ (rel.get(it.id)).w = r.w - 2 * it.x
      for (const it of r.items) {
        if (rel.has(it.id)) fix(it.id, ox + it.x, oy + it.y)
        else {
          const parentW = r.w
          const row = rows.get(it.id)
          const inCard = T.get(id)?.kind === 'file' || T.get(id)?.kind === 'class'
          pos.set(it.id, {
            x: ox + it.x,
            y: oy + it.y,
            w: inCard ? parentW - 2 * it.x : widthOf(row?.label ?? '', 26),
            h: inCard ? ROW_H : ROW_H + 6
          })
        }
      }
    }
    fix('root', 0, 0)
  }
  place()
  // ----- second pass: order stacks by the mean y of what they connect to outside themselves -----
  if (sc.edges.length) {
    for (let pass = 0; pass < 2; pass++) {
      /** @type {Map<string, string[]>} */ const anc = new Map()
      const ancestors = (/** @type {string} */ r) => {
        let a = anc.get(r)
        if (a) return a
        a = [r]
        let p = rows.get(r)?.parent ?? M.groups.get(r)?.parent ?? null
        while (p) {
          a.push(p)
          p = M.groups.get(p)?.parent ?? null
        }
        anc.set(r, a)
        return a
      }
      const cy = (/** @type {string} */ id) => {
        const p = pos.get(id)
        return p ? p.y + p.h / 2 : 0
      }
      /** @type {Map<string, [number, number]>} */ const bary = new Map()
      for (const x of sc.edges) {
        const pa = ancestors(x.a)
        const pb = ancestors(x.b)
        const sb = new Set(pb)
        const sa = new Set(pa)
        for (const id of pa) if (!sb.has(id)) bary.set(id, [(bary.get(id)?.[0] ?? 0) + cy(x.b), (bary.get(id)?.[1] ?? 0) + 1])
        for (const id of pb) if (!sa.has(id)) bary.set(id, [(bary.get(id)?.[0] ?? 0) + cy(x.a), (bary.get(id)?.[1] ?? 0) + 1])
      }
      const key = (/** @type {string} */ id) => {
        const b = bary.get(id)
        return b ? b[0] / b[1] : cy(id) + 1e6
      }
      for (const t of T.values()) {
        if (t.kind === 'root' || t.kind === 'file' || t.kind === 'class') continue
        t.kids.sort((a, b) => key(a) - key(b))
        t.rows.sort((a, b) => key(a) - key(b))
      }
      place()
    }
  }
  // ----- boxes and rows for drawing -----
  /** @type {{id:string, kind:string, label:string, x:number, y:number, w:number, h:number, changed:string|null, collapsedKids:number}[]} */
  const boxes = []
  const walk = (/** @type {string} */ id, /** @type {number} */ depth) => {
    const t = /** @type {NonNullable<ReturnType<typeof T.get>>} */ (T.get(id))
    if (id !== 'root') {
      const p = /** @type {any} */ (pos.get(id))
      const fns = M.groups.get(id)?.nodes ?? []
      const ds = fns.filter((i) => sc.vis.has(i) && M.N[i].d).map((i) => M.N[i].d)
      boxes.push({
        id,
        kind: t.kind,
        label: t.label,
        x: p.x,
        y: p.y,
        w: p.w,
        h: p.h,
        changed: ds.length ? (ds.every((d) => d === 'added') ? 'added' : 'changed') : null,
        collapsedKids: depth
      })
    }
    for (const k of t.kids) walk(k, depth + 1)
  }
  walk('root', 0)
  const rowList = [...rows.values()].map((r) => {
    const p = /** @type {any} */ (pos.get(r.id))
    return { ...r, x: p.x, y: p.y, w: p.w, h: p.h }
  })
  const rootPos = /** @type {any} */ (pos.get('root'))
  return {
    boxes,
    rows: rowList,
    pos,
    bbox: { x: 0, y: 0, w: rootPos.w, h: rootPos.h },
    edges: sc.edges.map((x) => ({ ...x, k: kindOfMask(x.kinds), d: edgePath(pos, x.a, x.b, rows) }))
  }
}

/** A curve from the caller's right side to the callee: forward into its left side, back or within a column around the right. */
export function edgePath(
  /** @type {Map<string, {x:number,y:number,w:number,h:number}>} */ pos,
  /** @type {string} */ a,
  /** @type {string} */ b,
  /** @type {Map<string, any>} */ _rows
) {
  const p = pos.get(a)
  const q = pos.get(b)
  if (!p || !q) return ''
  const sx = p.x + p.w
  const sy = p.y + p.h / 2
  const ty = q.y + q.h / 2
  const r = (/** @type {number} */ v) => Math.round(v * 10) / 10
  if (q.x >= sx + 16) {
    const tx = q.x
    const c = Math.max(30, (tx - sx) * 0.45)
    return `M${r(sx)},${r(sy)} C${r(sx + c)},${r(sy)} ${r(tx - c)},${r(ty)} ${r(tx)},${r(ty)}`
  }
  if (q.x + q.w <= p.x - 16) {
    // a call to the left: out of the caller's left side into the callee's right side
    const s2 = p.x
    const tx = q.x + q.w
    const c = Math.max(30, (s2 - tx) * 0.45)
    return `M${r(s2)},${r(sy)} C${r(s2 - c)},${r(sy)} ${r(tx + c)},${r(ty)} ${r(tx)},${r(ty)}`
  }
  // same column: a loop on the right
  const tx = q.x + q.w
  const bulge = Math.min(140, 26 + Math.abs(ty - sy) * 0.18)
  const mx = Math.max(sx, tx) + bulge
  return `M${r(sx)},${r(sy)} C${r(mx)},${r(sy)} ${r(mx)},${r(ty)} ${r(tx)},${r(ty)}`
}

/** Rows and edges lit by a selection: callers and callees up to `depth` along the drawn edges. */
export function selectionSets(/** @type {{a:string,b:string,id:string}[]} */ edges, /** @type {string} */ id, /** @type {number} */ depth) {
  /** @type {Map<string, any[]>} */ const out = new Map()
  /** @type {Map<string, any[]>} */ const inn = new Map()
  for (const x of edges) {
    ;(out.get(x.a) ?? out.set(x.a, []).get(x.a))?.push(x)
    ;(inn.get(x.b) ?? inn.set(x.b, []).get(x.b))?.push(x)
  }
  const rowsLit = new Set([id])
  const edgesLit = new Set()
  const bfs = (/** @type {Map<string, any[]>} */ adj, /** @type {'a'|'b'} */ end) => {
    let front = [id]
    const seen = new Set([id])
    for (let d = 0; d < depth && front.length; d++) {
      /** @type {string[]} */ const nx = []
      for (const a of front) {
        for (const x of adj.get(a) ?? []) {
          edgesLit.add(x.id)
          const t = x[end]
          if (!seen.has(t)) {
            seen.add(t)
            rowsLit.add(t)
            nx.push(t)
          }
        }
      }
      front = nx
    }
  }
  bfs(out, 'b')
  bfs(inn, 'a')
  return { rowsLit, edgesLit }
}

/** Functions whose name, class or file path contains the query. */
export function searchFlow(/** @type {Flow} */ M, /** @type {string} */ q) {
  const s = q.trim().toLowerCase()
  if (!s) return []
  /** @type {number[]} */ const hits = []
  M.N.forEach((n, i) => {
    if (`${fullName(M, i)} ${n.f >= 0 ? M.F[n.f].p : (n.pkg ?? '')}`.toLowerCase().includes(s)) hits.push(i)
  })
  return hits
}

// ---------- side panel HTML ----------

const badge = (/** @type {string} */ t, cls = '') => `<span class="badge${cls ? ` ${cls}` : ''}">${esc(t)}</span>`
const dBadge = (/** @type {string|undefined} */ d) => (d ? badge(d, `fl-b-${d}`) : '')
function fnLink(/** @type {Flow} */ M, /** @type {number} */ i, extra = '') {
  const n = M.N[i]
  const where = n.f >= 0 ? `${M.F[n.f].p}:${n.l}` : n.sig
  return `<li>${extra}<a data-fn="${i}" title="${esc(where)}">${esc(fullName(M, i))}</a>${dBadge(n.d)}${n.t ? ' <span class="hint">infra</span>' : ''}</li>`
}
const kindBadge = (/** @type {number} */ k, /** @type {number} */ n) =>
  `<span class="badge fl-k${k}" title="${n} call site${n > 1 ? 's' : ''}">${esc(KLABEL[/** @type {'direct'} */ (KINDS[k])])}${n > 1 ? ` ×${n}` : ''}</span>`
export function diffHtml(/** @type {string} */ t) {
  return t
    .split('\n')
    .map((l) => `<span class="${l[0] === '+' ? 'fl-da' : l[0] === '-' ? 'fl-dd' : ''}">${esc(l) || ' '}</span>`)
    .join('\n')
}
/** The items a function or box can hide / make transparent: itself and its containers. */
export function targetsFor(/** @type {Flow} */ M, /** @type {string} */ id) {
  /** @type {[string, string][]} */ const t = []
  if (id.startsWith('n:')) t.push(['function', id])
  const g = M.groups.get(id)
  if (g) t.push([g.kind, id])
  const anc = id.startsWith('n:')
    ? M.chainOf[Number(id.slice(2))]
    : (() => {
        /** @type {string[]} */ const a = []
        let p = g?.parent ?? null
        while (p) {
          a.unshift(p)
          p = M.groups.get(p)?.parent ?? null
        }
        return a
      })()
  for (const x of [...anc].reverse()) {
    const k = M.groups.get(x)?.kind
    if (k && k !== 'layer' && !t.some((y) => y[1] === x)) t.push([k === 'class' ? 'class' : k, x])
  }
  return t
}
export function nameOf(/** @type {Flow} */ M, /** @type {string} */ id) {
  if (id.startsWith('n:')) return fullName(M, Number(id.slice(2)))
  const g = M.groups.get(id)
  return g ? `${g.kind} ${g.label}` : id
}
function actionsHtml(
  /** @type {Flow} */ M,
  /** @type {FlowState} */ st,
  /** @type {string} */ id,
  /** @type {{canComment:boolean}} */ ctx
) {
  let h = '<div class="fl-actions">'
  if (id.startsWith('n:')) {
    const i = Number(id.slice(2))
    const n = M.N[i]
    if (n.f >= 0 && !n.old)
      h += `<button class="small primary" data-act="open" data-t="${i}" title="Open ${esc(M.F[n.f].p)} at line ${n.l} in Orca's editor">Open in editor · L${n.l}</button>`
    if (n.d && n.cm && ctx.canComment)
      h += `<button class="small" data-act="comment" data-t="${i}" title="Write a draft review comment on this function's changed lines">💬 Make comment</button>`
  }
  h += `<button class="small" data-act="isolate" data-t="${esc(id)}" title="Show only this and its callers / callees (depth)">Isolate chain</button>`
  const fg = id.startsWith('n:') ? fileG(M, Number(id.slice(2))) : M.groups.get(id)?.kind !== 'layer' ? id : null
  if (fg && M.groups.has(fg))
    h += `<button class="small" data-act="toggle" data-t="${esc(fg)}">${st.collapsed.has(fg) ? 'Expand' : 'Collapse'} ${esc(M.groups.get(fg)?.kind ?? '')}</button>`
  h += '</div><div class="fl-actions">'
  for (const [k, t] of targetsFor(M, id).slice(0, 4))
    h += `<button class="small" data-act="hide" data-t="${esc(t)}" title="Hide ${esc(nameOf(M, t))}">Hide ${esc(k)}</button>`
  h += '</div><div class="fl-actions">'
  for (const [k, t] of targetsFor(M, id).slice(0, 4))
    h += `<button class="small" data-act="transp" data-t="${esc(t)}" title="Draw ${esc(nameOf(M, t))} transparent">${st.transp.has(t) ? 'Opaque' : 'Transparent'} ${esc(k)}</button>`
  return `${h}</div>`
}

/** The side panel: the selected function or box, else an overview; and the restore list. */
export function sideHtml(
  /** @type {Flow} */ M,
  /** @type {FlowState} */ st,
  /** @type {{canComment:boolean, chainSize?:number, shown?:number, layoutMs?:number}} */ ctx
) {
  const id = st.sel
  let h = ''
  if (st.focus)
    h += `<div class="fl-iso"><span>Isolated: <b>${esc(st.focusLabel)}</b> (${st.focus.size} functions)</span> <button class="small" data-act="unisolate">Show all</button></div>`
  if (id && id.startsWith('n:') && M.N[Number(id.slice(2))]) {
    const i = Number(id.slice(2))
    const n = M.N[i]
    const f = n.f >= 0 ? M.F[n.f] : null
    h += `<h2>${esc(fullName(M, i))}</h2>`
    h += `<div class="hint">${esc(n.k)}${n.x ? ' · exported' : ''}${n.en ? ` · <b>entry point (${esc(n.en)})</b>` : ''} ${dBadge(n.d)} ${(n.tg ?? []).map((t) => `<span class="tag t-${esc(t)}">${esc(t)}</span>`).join(' ')}</div>`
    if (n.t)
      h += `<div class="hint">Transparent by the <b>${esc(n.t)}</b> rule (${esc(M.rules.find((/** @type {any} */ r) => r.id === n.t)?.why ?? 'infrastructure')}): the diff chain does not walk through it.</div>`
    if (f)
      h += `<div class="hint"><code>${esc(f.p)}:${n.l}${n.e > n.l ? `-${n.e}` : ''}</code>${n.old ? ' (base version: deleted at the head)' : ''}<br>layer <code>${esc(M.layerOf(i))}</code>${f.why ? ` (${esc(f.why)})` : ''} · project <code>${esc(f.proj ?? '')}</code></div>`
    if (n.cdk?.length) h += `<div class="hint">referenced by ${n.cdk.map((p) => `<code>${esc(p)}</code>`).join(', ')}</div>`
    h += `<pre class="fl-sig">${esc(n.sig)}</pre>`
    h += actionsHtml(M, st, id, ctx)
    const ins = M.inn[i].map((j) => M.E[j])
    const outs = M.out[i].map((j) => M.E[j])
    h += `<h3>Callers (${ins.length})</h3><ul class="fl-lst">${ins.map((e) => fnLink(M, e[0], kindBadge(e[2], e[3]))).join('') || '<li class="hint">none found</li>'}</ul>`
    h += `<h3>Callees (${outs.length})</h3><ul class="fl-lst">${outs.map((e) => fnLink(M, e[1], kindBadge(e[2], e[3]))).join('') || '<li class="hint">none</li>'}</ul>`
    if (M.diffs[i])
      h += `<h3>Diff in this ${ctx.canComment || M.meta.mr ? (M.meta.mr?.provider === 'github' ? 'PR' : 'MR') : 'branch'}</h3><pre class="fl-diff">${diffHtml(M.diffs[i])}</pre>`
  } else if (id && M.groups.has(id)) {
    const g = /** @type {Group} */ (M.groups.get(id))
    h += `<h2>${esc(g.label)}</h2><div class="hint">${esc(g.kind)} · ${g.nodes.length} function${g.nodes.length === 1 ? '' : 's'}${g.kind === 'file' && id !== 'F:ext' ? `<br><code>${esc(M.F[Number(id.slice(2))]?.p ?? '')}</code>` : ''}</div>`
    h += actionsHtml(M, st, id, ctx)
    h += `<h3>Functions</h3><ul class="fl-lst">${g.nodes
      .slice(0, 300)
      .map((i) => fnLink(M, i))
      .join('')}${g.nodes.length > 300 ? `<li class="hint">… ${g.nodes.length - 300} more</li>` : ''}</ul>`
  } else {
    const c = M.meta.counts ?? {}
    h += `<h2>Flow <span class="badge fl-alpha">ALPHA</span></h2>`
    h += `<div class="hint">Functions as rows in a box per file, calls as arrows, columns by layer (API → Services → Repository → Other → External). ${st.view === 'chain' ? '<b>Diff chain:</b> the changed functions, the call paths from entry points to them and from them down to externals.' : '<b>Whole app:</b> everything in the scope.'}</div>`
    h += `<h3>How to use</h3><div class="hint">Click a function: its callers and callees light up (Depth). Double-click a file header: collapse or expand it. Right-click: hide, make transparent, isolate. Functions of common infrastructure (logging, middleware, metrics, DI setup, infra) are drawn transparent and the chain does not walk through them.</div>`
    h += `<h3>Counts</h3><div class="hint">${c.functions ?? 0} functions in ${M.F.length} files · ${c.edges ?? 0} calls (${Object.entries(
      c.edgesPerKind ?? {}
    )
      .map(([k, v]) => `${esc(KLABEL[/** @type {'direct'} */ (k)] ?? k)} ${v}`)
      .join(
        ', '
      )}) · ${M.entries.length} entry points · ${c.externals ?? 0} external packages${ctx.chainSize !== undefined ? ` · diff chain ${ctx.chainSize}` : ''}${ctx.shown !== undefined ? ` · ${ctx.shown} drawn` : ''}</div>`
    if (M.meta.scope?.why) h += `<div class="hint">Scope: ${esc(M.meta.scope.why)}.</div>`
    if (M.changed.length)
      h += `<h3>Changed (${M.changed.length})</h3><ul class="fl-lst">${M.changed
        .slice(0, 200)
        .map((i) => fnLink(M, i))
        .join('')}</ul>`
    else
      h +=
        '<h3>Changed</h3><div class="hint">No changed functions in the scope (the changes are in other files, or only in types and constants).</div>'
    if (M.entries.length)
      h += `<h3>Entry points (${M.entries.length})</h3><ul class="fl-lst">${M.entries
        .slice(0, 100)
        .map((i) => fnLink(M, i, badge(M.N[i].en ?? 'entry')))
        .join('')}</ul>`
    const un = Object.entries(c.unresolved ?? {})
    if (un.length)
      h += `<h3>Calls not resolved</h3><ul class="fl-lst">${un
        .slice(0, 8)
        .map(
          ([why, u]) =>
            `<li class="hint" title="${esc(/** @type {any} */ ((u).ex ?? []).join('\n'))}">${/** @type {any} */ (u).n} × ${esc(why)}</li>`
        )
        .join('')}</ul>`
  }
  // restore list
  const hid = [...st.hidden]
  const tr = [...st.transp]
  const rules = M.rules
  if (hid.length || tr.length || rules.length) {
    h += '<h3>Hidden and transparent</h3><ul class="fl-lst">'
    h += hid.map((x) => `<li>${badge('hidden')}<span>${esc(nameOf(M, x))}</span> <a data-restore="${esc(x)}">restore</a></li>`).join('')
    h += tr
      .map((x) => `<li>${badge('transparent')}<span>${esc(nameOf(M, x))}</span> <a data-untransp="${esc(x)}">restore</a></li>`)
      .join('')
    h += rules
      .map(
        (/** @type {any} */ r) =>
          `<li>${badge(st.rulesOff.has(r.id) ? 'rule off' : 'rule')}<span title="layoutRules → flow">${esc(r.why)} (${r.n})</span> <a data-rule="${esc(r.id)}">${st.rulesOff.has(r.id) ? 'make transparent' : 'make opaque'}</a></li>`
      )
      .join('')
    h += '</ul>'
    if (hid.length || tr.length) h += '<div class="fl-actions"><button class="small" data-act="restoreAll">Restore all</button></div>'
  }
  return h
}

/** The legend under the graph. */
export function legendHtml() {
  const lines = KINDS.map((k, i) => `<span><i class="fl-lg fl-k${i}"></i>${esc(KLABEL[/** @type {'direct'} */ (k)])}</span>`).join('')
  return `${lines}<span><b class="fl-sw fl-added"></b>added</span><span><b class="fl-sw fl-changed"></b>changed</span><span><b class="fl-sw fl-deleted"></b>deleted</span><span><b class="fl-sw fl-entry"></b>▶ entry point</span><span><b class="fl-sw fl-transp"></b>infrastructure</span>`
}
