// @ts-check
// Pure view logic for the Spyhop panel: no DOM, no Orca. Builds layout data and HTML strings
// from the review model, so it runs (and is tested) in Node as well as in the panel frame.
import * as R from './review.js'
import * as T from './tags.js'

/** @param {unknown} s */
export const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => /** @type {Record<string,string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  )
/** @param {string} p */
export const baseName = (p) => p.split('/').pop() ?? p
/** @param {string} s */
export const shortSha = (s) => String(s ?? '').slice(0, 10)
/** @param {string} s @param {number} n */
export const trunc = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s)

export const STATUSES = ['added', 'changed', 'renamed', 'deleted']
export const STATUS_SIGN = /** @type {Record<string,string>} */ ({ added: '+', changed: '~', removed: '−' })
export const STATUS_VAR = /** @type {Record<string,string>} */ ({
  added: 'add',
  changed: 'chg',
  deleted: 'del',
  renamed: 'ren',
  unchanged: 'unc'
})

/** Indexes the model once. @param {any} data */
export function prepare(data) {
  const files = data.files
  const ext = data.external.map((/** @type {any} */ n) => ({ ...n, category: 'unchanged', symbols: [], add: 0, del: 0 }))
  for (const f of files) f.tagsEff = T.effectiveTags(f, null)
  const all = [...files, ...ext]
  const byId = new Map(all.map((n) => [n.id, n]))
  /** @type {Record<string,string>} */
  const catLabel = Object.fromEntries([...data.categories, ['unchanged', 'Unchanged files (imported)']])
  return { data, files, ext, all, byId, catLabel, cats: [...data.categories.map((/** @type {any} */ c) => c[0]), 'unchanged'] }
}

/** @param {any} f */
export const changedSyms = (f) => (f.symbols || []).filter((/** @type {any} */ s) => s.status !== 'unchanged')

export function defaultFilters() {
  return {
    st: new Set(STATUSES),
    hideTests: false,
    hideStories: false,
    hideI18n: false,
    showExt: true,
    showSyms: true,
    q: '',
    riskOnly: /** @type {Set<string>|null} */ (null),
    tagOnly: /** @type {Set<string>} */ (new Set()),
    tagHide: /** @type {Set<string>} */ (new Set())
  }
}

/** @param {any} n @param {ReturnType<typeof defaultFilters>} filt */
export function visible(n, filt) {
  // "only high / medium risk": the paths kept, nothing else (no unchanged imports either)
  if (filt.riskOnly && !filt.riskOnly.has(n.path)) return false
  // change kinds: "only" keeps files with that tag (no unchanged imports); "hide" drops files whose every change is hidden
  if (filt.tagOnly?.size && n.category === 'unchanged') return false
  if (
    (filt.tagOnly?.size || filt.tagHide?.size) &&
    n.category !== 'unchanged' &&
    !T.fileVisibleByTags(n.tagsEff ?? T.effectiveTags(n, null), { only: filt.tagOnly, hide: filt.tagHide })
  )
    return false
  if (n.category === 'unchanged') return filt.showExt && !(filt.hideTests && n.test)
  if (!filt.st.has(n.status)) return false
  if (filt.hideTests && n.test) return false
  if (filt.hideStories && n.stories) return false
  if (filt.hideI18n && (n.category === 'translations' || n.category === 'serialization')) return false
  return true
}
/** @param {any} n @param {ReturnType<typeof defaultFilters>} filt */
export const matches = (n, filt) =>
  !!filt.q &&
  (n.path.toLowerCase().includes(filt.q) || (n.symbols || []).some((/** @type {any} */ s) => s.name.toLowerCase().includes(filt.q)))

// ---------- layout ----------
export const COLS = [['unchanged'], ['models'], ['store'], ['ui'], ['lazy'], ['translations', 'mock', 'e2e', 'other'], ['serialization']]
export const L = { NODE_W: 330, NODE_H: 34, SYM_H: 17, GAP: 6, PAD: 10, G_HEAD: 30, P_HEAD: 22, COL_GAP: 140, GROUP_GAP: 30 }

/**
 * Columns of category groups, project boxes inside, file nodes inside those.
 * @param {ReturnType<typeof prepare>} m @param {ReturnType<typeof defaultFilters>} filt @param {Set<string>} collapsed
 */
export function computeLayout(m, filt, collapsed) {
  const { NODE_W, NODE_H, SYM_H, GAP, PAD, G_HEAD, P_HEAD, COL_GAP, GROUP_GAP } = L
  /** @type {Map<string, {x:number,y:number,w:number,h:number,id:string}>} */
  const pos = new Map()
  /** @type {any[]} */
  const boxes = []
  /** @type {Map<string, {x:number,y:number,w:number,h:number,id:string}>} */
  const anchors = new Map()
  let x = 0
  for (const col of m.data.layout?.cols ?? COLS) {
    let y = 0
    let used = false
    for (const cat of col) {
      const nodes = m.all.filter((n) => n.category === cat && visible(n, filt))
      if (!nodes.length) continue
      used = true
      const gid = `g:${cat}`
      const gx = x
      const gy = y
      const projects = [...new Set(nodes.map((n) => n.project))].sort()
      const add = nodes.reduce((s, n) => s + (n.add || 0), 0)
      const del = nodes.reduce((s, n) => s + (n.del || 0), 0)
      if (collapsed.has(gid)) {
        const h = 54
        boxes.push({
          kind: 'g',
          id: gid,
          cat,
          x: gx,
          y: gy,
          w: NODE_W + PAD * 2,
          h,
          label: m.catLabel[cat] ?? cat,
          count: nodes.length,
          add,
          del,
          collapsed: true
        })
        nodes.forEach((n) => anchors.set(n.id, { x: gx, y: gy, w: NODE_W + PAD * 2, h, id: gid }))
        y += h + GROUP_GAP
        continue
      }
      let cy = gy + G_HEAD
      const pboxes = []
      for (const p of projects) {
        const pid = `p:${cat}:${p}`
        const pn = nodes.filter((n) => n.project === p).sort((a, b) => (a.order ?? 999) - (b.order ?? 999) || a.path.localeCompare(b.path))
        const py = cy
        if (collapsed.has(pid)) {
          const h = P_HEAD + 8
          pboxes.push({ kind: 'p', id: pid, x: gx + PAD / 2, y: py, w: NODE_W + PAD, h, label: p, count: pn.length, collapsed: true })
          pn.forEach((n) => anchors.set(n.id, { x: gx + PAD / 2, y: py, w: NODE_W + PAD, h, id: pid }))
          cy += h + GAP
          continue
        }
        let ny = py + P_HEAD
        for (const n of pn) {
          const syms = filt.showSyms ? changedSyms(n) : []
          const h = NODE_H + (syms.length ? syms.length * SYM_H + 4 : 0)
          const r = { x: gx + PAD, y: ny, w: NODE_W, h, id: n.id }
          pos.set(n.id, r)
          anchors.set(n.id, r)
          ny += h + GAP
        }
        pboxes.push({ kind: 'p', id: pid, x: gx + PAD / 2, y: py, w: NODE_W + PAD, h: ny - py + 2, label: p, count: pn.length })
        cy = ny + 8
      }
      boxes.push({
        kind: 'g',
        id: gid,
        cat,
        x: gx,
        y: gy,
        w: NODE_W + PAD * 2,
        h: cy - gy + 4,
        label: m.catLabel[cat] ?? cat,
        count: nodes.length,
        add,
        del
      })
      boxes.push(...pboxes)
      y = cy + GROUP_GAP
    }
    if (used) x += NODE_W + PAD * 2 + COL_GAP
  }
  return { pos, boxes, anchors }
}

/**
 * Import edges between visible anchors, merged per pair, with an SVG path each.
 * @param {ReturnType<typeof prepare>} m @param {ReturnType<typeof computeLayout>} layout @param {ReturnType<typeof defaultFilters>} filt
 */
export function edgePaths(m, layout, filt) {
  /** @type {Map<string, any>} */
  const agg = new Map()
  for (const e of m.data.edges) {
    const a = m.byId.get(e.from)
    const b = m.byId.get(e.to)
    if (!a || !b || !visible(a, filt) || !visible(b, filt)) continue
    const A = layout.anchors.get(a.id)
    const B = layout.anchors.get(b.id)
    if (!A || !B || A.id === B.id) continue
    const k = `${A.id}|${B.id}`
    const x = agg.get(k) || { A, B, kinds: new Set(), names: [], ends: new Set(), unchanged: b.status === 'unchanged' }
    x.kinds.add(e.kind)
    x.names.push(`${baseName(a.path)} → ${baseName(b.path)} [${e.kind}]: ${e.names.join(', ')}`)
    x.ends.add(a.id)
    x.ends.add(b.id)
    agg.set(k, x)
  }
  const out = []
  for (const x of agg.values()) {
    const { A, B } = x
    const ay = A.y + Math.min(17, A.h / 2)
    const by = B.y + Math.min(17, B.h / 2)
    let d
    if (Math.abs(A.x - B.x) < 5) {
      const sx = A.x + A.w
      const ex = B.x + B.w
      const bulge = 40 + Math.min(120, Math.abs(by - ay) / 4)
      d = `M${sx},${ay} C${sx + bulge},${ay} ${ex + bulge},${by} ${ex + 2},${by}`
    } else if (B.x > A.x) {
      const sx = A.x + A.w
      const ex = B.x
      const c = (ex - sx) / 2
      d = `M${sx},${ay} C${sx + c},${ay} ${ex - c},${by} ${ex - 2},${by}`
    } else {
      const sx = A.x
      const ex = B.x + B.w
      const c = (sx - ex) / 2
      d = `M${sx},${ay} C${sx - c},${ay} ${ex + c},${by} ${ex + 2},${by}`
    }
    const kind = x.kinds.has('import')
      ? 'import'
      : x.kinds.has('uses')
        ? 'uses'
        : x.kinds.has('asset')
          ? 'asset'
          : x.kinds.has('re-export')
            ? 're-export'
            : 'type-import'
    out.push({ d, kind, faded: x.unchanged, ends: [...x.ends], title: x.names.join('\n') })
  }
  return out
}

// ---------- syntax highlighting ----------
const KW =
  'import|from|export|const|let|var|function|return|if|else|for|while|of|in|new|class|interface|type|extends|implements|readonly|private|protected|public|static|async|await|true|false|null|undefined|as|typeof|keyof|this|void|enum|default|switch|case|break|continue|throw|try|catch|finally|satisfies|declare|abstract|get|set|yield|describe|it|expect|beforeEach|afterEach'
/** @type {Record<string, [RegExp, string][]>} */
const RULES = {
  ts: [
    [/\/\/.*$|\/\*.*?\*\/|\/\*.*$|^\s*\*.*$/y, 'com'],
    [/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`?/y, 'str'],
    [/@\w+/y, 'dec'],
    [new RegExp(`\\b(?:${KW})\\b`, 'y'), 'kw'],
    [/\b\d+(?:\.\d+)?\b/y, 'num'],
    [/\b[A-Z][A-Za-z0-9_]*\b/y, 'type']
  ],
  html: [
    [/<!--.*?-->|<!--.*$/y, 'com'],
    [/<\/?[\w-]+|\/?>/y, 'tag'],
    [/'[^']*'|"[^"]*"/y, 'str'],
    [/\{\{.*?\}\}/y, 'dec'],
    [/@(?:if|else|for|switch|case|default|defer|let|empty)\b/y, 'kw'],
    [/[\w\-[\]()*#@.:]+(?==)/y, 'attr']
  ],
  scss: [
    [/\/\/.*$|\/\*.*?\*\/|\/\*.*$/y, 'com'],
    [/'[^']*'|"[^"]*"/y, 'str'],
    [/\$[\w-]+/y, 'dec'],
    [/@[\w-]+/y, 'kw'],
    [/(?<=^\s*)[\w-]+(?=\s*:[^:])/y, 'attr'],
    [/#[0-9a-fA-F]{3,8}\b|\b\d+(?:\.\d+)?(?:px|rem|em|%|vh|vw|s|ms)?\b/y, 'num'],
    [/[.&][\w-]+|:{1,2}[\w-]+/y, 'tag']
  ],
  json: [
    [/"(?:\\.|[^"\\])*"(?=\s*:)/y, 'attr'],
    [/"(?:\\.|[^"\\])*"/y, 'str'],
    [/\b(?:true|false|null)\b/y, 'kw'],
    [/-?\b\d+(?:\.\d+)?\b/y, 'num']
  ],
  yaml: [
    [/#.*$/y, 'com'],
    [/(?<=^\s*-?\s*)[^:#'"\s][^:#]*?(?=:(\s|$))/y, 'attr'],
    [/'[^']*'|"[^"]*"/y, 'str'],
    [/\b(?:true|false|null)\b/y, 'kw'],
    [/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b|\{[0-9A-F-]{36}\}/y, 'num']
  ],
  md: [
    [/^#+ .*$/y, 'kw'],
    [/`[^`]*`/y, 'str'],
    [/\*\*[^*]+\*\*/y, 'type'],
    [/\[[^\]]*\]\([^)]*\)/y, 'dec']
  ]
}
/** @param {string} line @param {string} lang */
export function hl(line, lang) {
  const rules = RULES[lang]
  if (!rules) return esc(line)
  let out = ''
  let i = 0
  let plain = ''
  while (i < line.length) {
    /** @type {[string,string]|null} */
    let hit = null
    for (const [re, cls] of rules) {
      re.lastIndex = i
      const mm = re.exec(line)
      if (mm && mm.index === i && mm[0].length) {
        hit = [mm[0], cls]
        break
      }
    }
    if (hit) {
      out += esc(plain) + `<span class="tk-${hit[1]}">${esc(hit[0])}</span>`
      plain = ''
      i += hit[0].length
    } else {
      // jump over a whole word so keyword rules only fire at word starts
      const w = /^[A-Za-z0-9_$]+/.exec(line.slice(i))
      const step = w ? w[0].length : 1
      plain += line.slice(i, i + step)
      i += step
    }
  }
  return out + esc(plain)
}

// ---------- diffs ----------
/** @param {[number,number]|null|undefined} r @param {number|null} n */
const inRange = (r, n) => !!r && n != null && n >= r[0] && n <= r[1]
/** Lines of a symbol's head range (new side) and base range (old side). @param {any} hr @param {any} br */
export const rangeKeep = (hr, br) => (/** @type {any[]} */ l) =>
  (l[0] !== '-' && inRange(hr, l[2])) || (l[0] === '-' && inRange(br, l[1])) || (l[0] === ' ' && !hr && inRange(br, l[1]))

/** @param {any} f @param {((l:any[]) => boolean) | null} keep */
/**
 * The diff of a file as a table, unified or side by side. `keep` filters lines (a symbol's range).
 * Rows carry their hunk / line indices (`data-h` + `data-i`, or `data-l` / `data-r` per side) so
 * the panel can select lines for a comment; `opts.after(h, i)` adds a full-width row (threads,
 * drafts, the comment box) after the row holding that line; `opts.cls(h, i)` adds classes (risk
 * markers, the selected range).
 * @param {any} f @param {((l:any[]) => boolean)|null} keep
 * `opts.chip(h, i)` puts change-kind chips at the start of a line, `opts.gut(h, i)` a class on its
 * gutter cell (the coloured bar), and `opts.collapse(h)` replaces a whole hunk by one row of HTML.
 * @param {{view?: 'unified'|'split', after?: (h:number, i:number) => string|{full?:string,left?:string,right?:string}, cls?: (h:number, i:number) => string, chip?: (h:number, i:number) => string, gut?: (h:number, i:number) => string, collapse?: (h:number) => string|null}} [opts]
 */
export function diffTable(f, keep, opts = {}) {
  const split = opts.view === 'split'
  const after = opts.after ?? (() => '')
  const cls = opts.cls ?? (() => '')
  const chip = opts.chip ?? (() => '')
  const gut = opts.gut ?? (() => '')
  const cols = split ? 5 : 4
  /** @type {string[]} */
  const rows = []
  ;(f.hunks || []).forEach((/** @type {any} */ hk, /** @type {number} */ h) => {
    const entries = /** @type {[number, any[]][]} */ (
      hk.lines
        .map((/** @type {any[]} */ l, /** @type {number} */ i) => [i, l])
        .filter((/** @type {[number, any[]]} */ e) => !keep || keep(e[1]))
    )
    if (!entries.length) return
    rows.push(
      split
        ? `<tr class="h"><td class="ln"></td><td class="code" colspan="4">${esc(hk.header)}</td></tr>`
        : `<tr class="h"><td class="ln"></td><td class="ln"></td><td class="sg"></td><td class="code">${esc(hk.header)}</td></tr>`
    )
    const folded = opts.collapse?.(h)
    if (folded) {
      rows.push(`<tr class="hcoll" data-h="${h}"><td colspan="${cols}">${folded}</td></tr>`)
      return
    }
    const pairs = R.pairChanged(hk.lines)
    /** @type {Map<number, any>} */
    const wd = new Map()
    const words = (/** @type {number} */ i) => {
      if (wd.has(i)) return wd.get(i)
      const j = pairs.get(i)
      const l = hk.lines[i]
      const res =
        j === undefined
          ? null
          : l[0] === '-'
            ? (R.wordDiff(l[3], hk.lines[j][3])?.a ?? null)
            : (R.wordDiff(hk.lines[j][3], l[3])?.b ?? null)
      wd.set(i, res)
      return res
    }
    const code = (/** @type {number} */ i) => {
      const l = hk.lines[i]
      if (l[0] === '\\') return esc(l[3])
      const w = l[0] === '+' || l[0] === '-' ? words(i) : null
      return chip(h, i) + (w ? R.wordHtml(w) : hl(l[3], f.lang))
    }
    /** after(h, i) may give { full, left, right }: split view puts left / right on their own side */
    const extra = (/** @type {number[]} */ ...is) => {
      let full = ''
      let left = ''
      let right = ''
      for (const i of new Set(is)) {
        const x = /** @type {any} */ (after(h, i))
        if (typeof x === 'string') full += x
        else if (x) {
          full += x.full ?? ''
          left += x.left ?? ''
          right += x.right ?? ''
        }
      }
      let out = full ? `<tr class="extra"><td colspan="${cols}">${full}</td></tr>` : ''
      if (left || right)
        out += split
          ? `<tr class="extra side"><td colspan="2">${left}</td><td class="mid"></td><td colspan="2">${right}</td></tr>`
          : `<tr class="extra"><td colspan="${cols}">${left}${right}</td></tr>`
      return out
    }
    if (!split) {
      let prev = null
      for (const [i, l] of entries) {
        if (keep && prev !== null && i !== prev + 1) rows.push('<tr class="gap"><td colspan="4">⋯</td></tr>')
        prev = i
        const c = l[0] === '+' ? 'a' : l[0] === '-' ? 'd' : ''
        const ln = l[2] ?? ''
        rows.push(
          `<tr class="${c} ${cls(h, i)}" data-h="${h}" data-i="${i}"${ln !== '' && l[0] !== '-' ? ` data-line="${ln}"` : ''}><td class="ln lo" title="Comment on this line (Shift: extend)">${l[1] ?? ''}</td><td class="ln ln-new" title="Comment on this line (Shift: extend)">${l[0] === '-' ? '' : ln}</td><td class="sg ${gut(h, i)}">${l[0] === ' ' ? '' : esc(l[0])}</td><td class="code">${code(i)}</td></tr>`
        )
        rows.push(extra(i))
      }
      return
    }
    for (const row of R.splitRows(entries)) {
      if ('gap' in row) {
        rows.push(`<tr class="gap"><td colspan="5">⋯</td></tr>`)
        continue
      }
      const L = row.l === null ? null : hk.lines[row.l]
      const Rl = row.r === null ? null : hk.lines[row.r]
      const ctx = row.l !== null && row.l === row.r
      const left = L
        ? `<td class="ln lo${cls(h, /** @type {number} */ (row.l)) ? ' ' + cls(h, /** @type {number} */ (row.l)) : ''}" data-side="l" title="Comment on this line (Shift: extend)">${L[0] === '\\' ? '' : (L[1] ?? '')}</td><td class="code ${L[0] === '-' ? 'd' : ''}">${code(/** @type {number} */ (row.l))}</td>`
        : '<td class="ln fill"></td><td class="code fill"></td>'
      const right = Rl
        ? `<td class="ln ln-new${!ctx && cls(h, /** @type {number} */ (row.r)) ? ' ' + cls(h, /** @type {number} */ (row.r)) : ''}" data-side="r" title="Comment on this line (Shift: extend)">${Rl[0] === '\\' ? '' : (Rl[2] ?? '')}</td><td class="code ${Rl[0] === '+' ? 'a' : ''}">${code(/** @type {number} */ (row.r))}</td>`
        : '<td class="ln fill"></td><td class="code fill"></td>'
      const line = Rl && Rl[0] !== '\\' ? Rl[2] : null
      const rowCls = [ctx ? cls(h, /** @type {number} */ (row.l)) : ''].join(' ')
      const g = [row.l, row.r].map((x) => (x === null ? '' : gut(h, x))).find(Boolean) ?? ''
      rows.push(
        `<tr class="sp ${rowCls}" data-h="${h}"${row.l !== null ? ` data-l="${row.l}"` : ''}${row.r !== null ? ` data-r="${row.r}"` : ''}${line ? ` data-line="${line}"` : ''}>${left}<td class="mid ${g}"></td>${right}</tr>`
      )
      rows.push(extra(.../** @type {number[]} */ ([row.l, row.r].filter((x) => x !== null))))
    }
  })
  if (!rows.length) return '<p class="hint">No changed lines in this range.</p>'
  return split
    ? `<table class="diff split"><colgroup><col style="width:42px"><col><col style="width:4px"><col style="width:42px"><col></colgroup>${rows.join('')}</table>`
    : `<table class="diff"><colgroup><col style="width:42px"><col style="width:42px"><col style="width:14px"><col></colgroup>${rows.join('')}</table>`
}

/** The first changed line on the new side: where "open in editor" should go. @param {any} f @param {any} [sym] */
export function changedLine(f, sym) {
  if (sym?.headRange) {
    for (const h of f.hunks || []) for (const l of h.lines) if (l[0] === '+' && inRange(sym.headRange, l[2])) return l[2]
    return sym.headRange[0]
  }
  for (const h of f.hunks || []) for (const l of h.lines) if (l[0] === '+') return l[2]
  for (const h of f.hunks || []) {
    const mm = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(h.header)
    if (mm) return Math.max(1, Number(mm[1]))
  }
  return null
}

// ---------- side panel HTML ----------
/** @param {any} s @param {boolean} withLinks */
export function memberHtml(s, withLinks) {
  const ms = (s.members || []).filter((/** @type {any} */ mm) => mm.status !== 'unchanged' || s.status === 'added')
  const unch = (s.members || []).filter((/** @type {any} */ mm) => mm.status === 'unchanged').length
  if (!ms.length && !s.metaChanges?.length)
    return unch && s.status === 'changed' ? `<div class="mem hint">${unch} members unchanged (body / implementation changed)</div>` : ''
  let h = '<div class="mem">'
  for (const c of s.metaChanges || [])
    h += `<div class="bg-changed">@${esc(c.key)}: <s>${esc(JSON.stringify(c.base))}</s> <span class="arrow">→</span> ${esc(JSON.stringify(c.head))}</div>`
  for (const mm of ms) {
    const label = mm.status === 'type-changed' ? `${esc(mm.base)} <span class="arrow">→</span> ${esc(mm.head)}` : esc(mm.head ?? mm.base)
    const link =
      withLinks && (mm.headRange || mm.baseRange)
        ? ` data-mh="${mm.headRange || ''}" data-mb="${mm.baseRange || ''}" class="bg-${mm.status} click" title="Show the diff of this member"`
        : ` class="bg-${mm.status}"`
    h += `<div${link}><span class="st-${mm.status}">${/** @type {Record<string,string>} */ ({ added: '+', removed: '−', 'type-changed': '~', 'body-changed': '~', unchanged: ' ' })[mm.status] ?? ''}</span> <span class="kind">${esc(mm.kind)}</span> ${label}${mm.status === 'body-changed' ? ' <span class="hint">(body changed)</span>' : ''}</div>`
  }
  if (unch && s.status !== 'added') h += `<div class="hint">+ ${unch} unchanged member${unch > 1 ? 's' : ''}</div>`
  return h + '</div>'
}

/** @param {any} s */
export function metaHtml(s) {
  const rows = Object.entries(s.meta || {}).filter(([k]) => k !== 'assets')
  if (!rows.length && !s.exported) return ''
  return `<table class="meta">${s.exported ? '<tr><td>export</td><td>yes</td></tr>' : ''}${rows
    .map(([k, v]) => `<tr><td>${esc(k)}</td><td class="mono">${esc(Array.isArray(v) ? v.join(', ') : v)}</td></tr>`)
    .join('')}</table>`
}

/** @param {ReturnType<typeof prepare>} m @param {any} f */
export function fileHeadHtml(m, f) {
  return `<b>${esc(baseName(f.path))}</b> <span class="badge st-${f.status}">${f.status}${f.similarity ? ` ${f.similarity}%` : ''}</span>${
    f.status !== 'unchanged' ? ` <span class="st-added">+${f.add}</span> <span class="st-deleted">−${f.del}</span>` : ''
  }<div class="hint mono">${esc(f.path)}${f.oldPath && f.oldPath !== f.path ? `<br>from ${esc(f.oldPath)}` : ''}</div><div class="hint">project <code>${esc(f.project)}</code> · ${esc(m.catLabel[f.category] ?? f.category)}${
    f.order ? ` · review step #${f.order}` : ''
  }${f.rule ? `<br>column rule: ${esc(f.rule)}` : ''}</div>`
}

/** @param {ReturnType<typeof prepare>} m @param {any} f */
export function relatedHtml(m, f) {
  const out = m.data.edges.filter((/** @type {any} */ e) => e.from === f.id)
  const inn = m.data.edges.filter((/** @type {any} */ e) => e.to === f.id)
  const li = (/** @type {any} */ e, /** @type {string} */ other) => {
    const o = m.byId.get(other)
    return `<div><a data-open="${esc(o.id)}">${esc(baseName(o.path))}</a> <span class="kind">${esc(e.kind)}</span> <span class="hint">${esc(e.names.join(', '))}</span></div>`
  }
  return (
    (out.length ? `<h3>Imports (${out.length})</h3>${out.map((/** @type {any} */ e) => li(e, e.to)).join('')}` : '') +
    (inn.length ? `<h3>Used by (${inn.length})</h3>${inn.map((/** @type {any} */ e) => li(e, e.from)).join('')}` : '')
  )
}

/** Body of the detail drawer for a file. @param {ReturnType<typeof prepare>} m @param {any} f @param {any} [dopts] */
export function fileBodyHtml(m, f, dopts = {}) {
  let h = ''
  const syms = f.symbols || []
  if (syms.length) {
    const ch = syms.filter((/** @type {any} */ s) => s.status !== 'unchanged')
    const un = syms.filter((/** @type {any} */ s) => s.status === 'unchanged')
    h += `<h3>Symbols (${ch.length} changed${un.length ? `, ${un.length} unchanged` : ''})</h3><table class="syms">`
    for (const s of [...ch, ...un])
      h += `<tr class="click ${s.status === 'unchanged' ? 'unch' : ''}" data-sym="${esc(s.name)}"><td class="c-st st-${s.status}">${s.status}</td><td class="c-kind"><span class="kind">${esc(s.kind)}</span></td><td><b class="mono">${esc(s.name)}</b>${memberHtml(s, false)}</td></tr>`
    h += '</table>'
  } else if (f.lang === 'ts' && m.data.symbols === false && f.status !== 'unchanged')
    h += `<p class="hint">Files-only view: no TypeScript compiler was found, so symbols and imports are not shown.</p>`
  else if (f.lang !== 'ts' && f.status !== 'unchanged')
    h += `<p class="hint">${esc(String(f.lang).toUpperCase())} file — shown with line counts only (no symbol analysis).</p>`
  h += relatedHtml(m, f)
  if (f.status === 'unchanged')
    h += `<p class="hint">This file is not changed by the ${hostWords(m.data?.mr?.provider).short}. It is shown because a changed file imports it.</p>`
  else h += `<h3>Diff</h3>${dopts.top ?? ''}${f.binary ? '<p class="hint">Binary file.</p>' : diffTable(f, null, dopts)}`
  return h
}

/** Body of the detail drawer for one symbol. @param {any} f @param {any} s @param {any} [dopts] */
export function symbolBodyHtml(f, s, dopts = {}) {
  let h = `<div class="crumbs"><a data-open="${esc(f.id)}">← all of ${esc(baseName(f.path))}</a></div>`
  h += `<h3><span class="st-${s.status}">${s.status}</span> <span class="kind">${esc(s.kind)}</span> <span class="mono sym-name">${esc(s.name)}</span></h3>`
  h += `<div class="hint">${s.headRange ? `head lines ${s.headRange[0]}–${s.headRange[1]}` : ''}${s.baseRange ? ` · base lines ${s.baseRange[0]}–${s.baseRange[1]}` : ''}</div>`
  h += metaHtml(s) + memberHtml(s, true)
  h += `<h3>Diff of this symbol</h3>${dopts.top ?? ''}<div id="symDiff">${diffTable(f, rangeKeep(s.headRange, s.baseRange), dopts)}</div>`
  return h
}

/** Per-category and per-kind tables. @param {ReturnType<typeof prepare>} m */
export function statsHtml(m) {
  let h = '<table class="counts"><tr><th>Category</th><th>Files</th><th>+</th><th>−</th><th title="Changed TS symbols">Sym</th></tr>'
  for (const c of m.cats) {
    const fs = c === 'unchanged' ? m.ext : m.files.filter((/** @type {any} */ f) => f.category === c)
    if (!fs.length) continue
    const u = c === 'unchanged'
    h += `<tr><td>${esc(m.catLabel[c] ?? c)}</td><td>${fs.length}</td><td class="st-added">${u ? '' : fs.reduce((/** @type {number} */ s, /** @type {any} */ f) => s + f.add, 0)}</td><td class="st-deleted">${u ? '' : fs.reduce((/** @type {number} */ s, /** @type {any} */ f) => s + f.del, 0)}</td><td>${u ? '' : fs.reduce((/** @type {number} */ s, /** @type {any} */ f) => s + changedSyms(f).length, 0)}</td></tr>`
  }
  /** @type {Record<string, number>} */
  const st = {}
  for (const f of m.files) st[f.status] = (st[f.status] || 0) + 1
  h += `<tr><td colspan="5" class="left">${Object.entries(st)
    .map(([k, v]) => `<span class="st-${k}">${v} ${k}</span>`)
    .join(' · ')}</td></tr></table>`
  /** @type {Record<string, Record<string, number>>} */
  const kinds = {}
  for (const f of m.files)
    for (const s of f.symbols || []) {
      const k = (kinds[s.kind] ||= { added: 0, changed: 0, removed: 0, unchanged: 0 })
      k[s.status]++
    }
  h +=
    '<h2>Symbols by kind</h2><table class="counts"><tr><th>Kind</th><th class="st-added">add</th><th class="st-changed">chg</th><th class="st-removed">del</th><th class="st-unchanged">same</th></tr>'
  for (const [k, v] of Object.entries(kinds).sort(
    (a, b) => b[1].added + b[1].changed + b[1].removed - (a[1].added + a[1].changed + a[1].removed)
  ))
    h += `<tr><td><span class="kind">${esc(k)}</span></td><td>${v.added || ''}</td><td>${v.changed || ''}</td><td>${v.removed || ''}</td><td>${v.unchanged || ''}</td></tr>`
  return h + '</table>'
}

/** Suggested review order. @param {ReturnType<typeof prepare>} m @param {ReturnType<typeof defaultFilters>} filt */
export function orderHtml(m, filt) {
  const fs = [...m.files].sort((a, b) => a.order - b.order).filter((f) => visible(f, filt) && (!filt.q || matches(f, filt)))
  if (!fs.length) return '<p class="hint">No file matches the filters.</p>'
  return `<ol class="order">${fs
    .map(
      (f) =>
        `<li value="${f.order}" data-id="${esc(f.id)}" title="${esc(f.path)}"><span class="st-${f.status}">●</span> ${esc(baseName(f.path))} <span class="grp">${esc(m.catLabel[f.category] ?? f.category)}${f.test ? ' · test' : ''} · <span class="st-added">+${f.add}</span> <span class="st-deleted">−${f.del}</span></span></li>`
    )
    .join('')}</ol>`
}

/** Flat list of changed symbols, in review order, filtered by the search text. @param {ReturnType<typeof prepare>} m @param {ReturnType<typeof defaultFilters>} filt */
export function symbolListHtml(m, filt) {
  const rows = []
  for (const f of [...m.files].sort((a, b) => a.order - b.order)) {
    if (!visible(f, filt)) continue
    for (const s of changedSyms(f)) {
      if (
        filt.q &&
        !s.name.toLowerCase().includes(filt.q) &&
        !f.path.toLowerCase().includes(filt.q) &&
        !s.kind.toLowerCase().includes(filt.q)
      )
        continue
      const mc = (s.members || []).filter((/** @type {any} */ x) => x.status !== 'unchanged').length
      rows.push(
        `<tr class="click" data-file="${esc(f.id)}" data-sym="${esc(s.name)}"><td class="c-sg st-${s.status}">${STATUS_SIGN[s.status] ?? ''}</td><td class="c-kind"><span class="kind">${esc(s.kind)}</span></td><td><b class="mono">${esc(s.name)}</b>${mc && s.status === 'changed' ? ` <span class="hint">(${mc} member${mc > 1 ? 's' : ''})</span>` : ''}${s.meta?.movedTo || s.meta?.movedFrom ? ' <span class="st-renamed">(moved)</span>' : ''}<div class="hint">${esc(baseName(f.path))}</div></td></tr>`
      )
    }
  }
  if (!rows.length) return '<p class="hint">No changed TypeScript symbol matches.</p>'
  return `<table class="syms">${rows.join('')}</table>`
}

/** @param {any} data */
export function unclassifiedHtml(data) {
  return data.unclassified.length
    ? '<ul class="uncl">' +
        data.unclassified.map((/** @type {any} */ u) => `<li><code>${esc(baseName(u.file))}</code>: ${esc(u.what)}</li>`).join('') +
        '</ul>'
    : 'Everything was classified.'
}

/** Internal-looking imports that resolved to no file (so no edge is drawn). @param {any} data */
export function unresolvedHtml(data) {
  const u = data.unresolved ?? []
  return u.length
    ? '<ul class="uncl">' +
        u
          .map(
            (/** @type {any} */ x) =>
              `<li title="${esc(x.file)}"><code>${esc(baseName(x.file))}</code> imports <code>${esc(x.spec)}</code>: ${esc(x.why)}</li>`
          )
          .join('') +
        '</ul>'
    : 'Every internal import resolved to a file.'
}

/** The "matches git diff --stat" badge. @param {any} data */
export function totalsHtml(data) {
  const sc = data.statCheck
  const ok = sc.ok && sc.hunks
  return `<b>${data.totals.files}</b> files · <span class="st-added">+${data.totals.add}</span> <span class="st-deleted">−${data.totals.del}</span> <span class="badge ${ok ? 'ok' : 'bad'}" title="git diff --shortstat: ${esc(sc.shortstat)}">${ok ? '✓ matches git diff --stat' : '✗ differs from git diff --stat'}</span>`
}

export function legendHtml(withRisk = false) {
  const line = (/** @type {string} */ dash, /** @type {string} */ color = 'var(--edge)', w = 1.4) =>
    `<svg width="26" height="8"><path d="M0,4 H26" stroke="${color}"${dash ? ` stroke-dasharray="${dash}"` : ''} stroke-width="${w}"/></svg>`
  return `<span><span class="sw" style="background:var(--add)"></span>added</span><span><span class="sw" style="background:var(--chg)"></span>changed</span><span><span class="sw" style="background:var(--del)"></span>deleted</span><span><span class="sw" style="background:var(--ren)"></span>renamed</span><span><span class="sw" style="background:var(--unc)"></span>unchanged (imported)</span><span>${line('')} import</span><span>${line('5 3')} type import</span><span>${line('8 2 2 2')} re-export</span><span>${line('1 3', 'var(--edge)', 1.8)} template/style</span><span>${line('', 'var(--ren)')} uses selector</span>${withRisk ? '<span><span class="sw risk-sw-high"></span>high risk</span><span><span class="sw risk-sw-medium"></span>medium risk</span>' : ''}<span><span class="cm-badge-sw">💬</span> open / ✓ resolved threads</span><span class="hint">Arrow: importer → imported · #n review order · click selects (Esc / empty click clears) · wheel zoom, drag pan</span>`
}

// ---------- code host words ----------
/**
 * What GitLab and GitHub call things: merge request MR !7, pull request PR #7. Unknown: GitLab's
 * (models cached before 0.8 have no provider and were all GitLab).
 * @param {string|null|undefined} provider
 */
export function hostWords(provider) {
  return provider === 'github'
    ? { host: 'GitHub', request: 'pull request', short: 'PR', sign: '#', cli: 'gh', drafts: 'a pending review' }
    : { host: 'GitLab', request: 'merge request', short: 'MR', sign: '!', cli: 'glab', drafts: 'draft notes' }
}
/** `!7` (GitLab) or `#7` (GitHub). @param {string|null|undefined} provider @param {number|string|null|undefined} n */
export const reqRef = (provider, n) => `${hostWords(provider).sign}${n ?? '?'}`

// ---------- workspace picker ----------
/**
 * @typedef {{ id: string, name: string, project: string, path: string, branch: string|null, lastActivityAt: number|null, provider?: string|null, mr: {iid:number,title:string,target:string}|null }} PickWs
 */

/** Finds a workspace by id, or by folder when Orca's id changed. @param {PickWs[]} list @param {{id?:string|null,path?:string|null}|null|undefined} ref */
export function findWorkspace(list, ref) {
  if (!ref) return null
  return list.find((w) => w.id === ref.id) ?? (ref.path ? list.find((w) => w.path === ref.path) : undefined) ?? null
}

/**
 * The workspace to show when the panel opens: the last one picked, else the most recently active
 * one with an open MR, else the focused one, else the most recently active.
 * @param {PickWs[]} list @param {{ picked?: {id?:string|null,path?:string|null}|null, focusedId?: string|null }} opts
 */
export function chooseWorkspace(list, opts) {
  const picked = findWorkspace(list, opts.picked)
  if (picked) return picked.id
  const recent = [...list].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))
  const withMr = recent.find((w) => w.mr)
  if (withMr) return withMr.id
  if (opts.focusedId && list.some((w) => w.id === opts.focusedId)) return opts.focusedId
  return recent[0]?.id ?? null
}

/** @param {PickWs} w @param {string} q */
const wsMatches = (w, q) =>
  !q ||
  [w.name, w.branch ?? '', w.project, baseName(w.path), w.mr ? `${reqRef(w.provider, w.mr.iid)} ${w.mr.iid} ${w.mr.title}` : ''].some((x) =>
    x.toLowerCase().includes(q)
  )

/** @param {PickWs|null|undefined} w */
export function workspaceLabel(w) {
  if (!w) return 'Pick a workspace'
  return `${w.name}${w.branch ? ` · ${w.branch}` : ''}${w.mr ? ` · ${reqRef(w.provider, w.mr.iid)}` : ''}`
}

/**
 * The picker list: grouped by project, newest activity first, filtered by the search text.
 * @param {PickWs[]} list @param {string} q @param {string|null} currentId @param {string|null} focusedId
 */
export function workspaceMenuHtml(list, q, currentId, focusedId) {
  const query = q.trim().toLowerCase().replace(/^[!#]/, '')
  /** @type {Map<string, PickWs[]>} */
  const groups = new Map()
  for (const w of [...list].sort((a, b) => (b.lastActivityAt ?? 0) - (a.lastActivityAt ?? 0))) {
    if (!wsMatches(w, query)) continue
    if (!groups.has(w.project)) groups.set(w.project, [])
    groups.get(w.project)?.push(w)
  }
  if (!groups.size) return `<p class="hint ws-empty">${list.length ? 'No workspace matches.' : 'No Git workspaces found in Orca.'}</p>`
  let h = ''
  for (const [project, ws] of [...groups].sort((a, b) => a[0].localeCompare(b[0]))) {
    h += `<div class="ws-group"><div class="ws-proj">${esc(project)} <span class="hint">${ws.length}</span></div>`
    for (const w of ws)
      h += `<button type="button" class="ws-item${w.id === currentId ? ' sel' : ''}" data-ws="${esc(w.id)}" title="${esc(w.path)}"><span class="ws-name">${esc(w.name)}</span>${w.mr ? ` <span class="badge ws-mr" title="${esc(`${hostWords(w.provider).short} ${reqRef(w.provider, w.mr.iid)}: ${w.mr.title}`)}">${reqRef(w.provider, w.mr.iid)}</span>` : ''}${w.id === focusedId ? ' <span class="hint">focused</span>' : ''}<span class="ws-branch mono">${esc(w.branch ?? '(detached)')}</span></button>`
    h += '</div>'
  }
  return h
}

/** Small text naming the compiler that built the symbols. @param {{version:string,source:string,from:string}|null|undefined} t */
export function tsSourceText(t) {
  if (!t) return 'files only (no TypeScript found)'
  const where = t.source === 'workspace' ? 'workspace' : t.source === 'global' ? 'global npm' : `${t.source} ${baseName(t.from)}`
  return `TS ${esc(t.version)} from ${esc(where)}`
}

/** Which layout is used and, per column, which rules placed the files there. @param {any} data */
export function layoutRulesHtml(data) {
  const lay = data.layout
  if (!lay) return ''
  /** @type {Map<string, Map<string, number>>} */
  const per = new Map()
  for (const f of data.files) {
    const k = f.category
    if (!per.has(k)) per.set(k, new Map())
    const m = /** @type {Map<string, number>} */ (per.get(k))
    m.set(f.rule ?? '?', (m.get(f.rule ?? '?') ?? 0) + 1)
  }
  let h = `<div class="hint"><b>${esc(lay.label)}</b> · ${esc(lay.why)}</div>`
  for (const w of lay.warnings ?? []) h += `<div class="note">${esc(w)}</div>`
  h += '<table class="counts rules">'
  for (const [id, label] of data.categories) {
    const rules = per.get(id)
    if (!rules) continue
    const n = [...rules.values()].reduce((a, b) => a + b, 0)
    h += `<tr><th class="left">${esc(label)}</th><th>${n}</th></tr>`
    for (const [why, c] of [...rules].sort((a, b) => b[1] - a[1])) h += `<tr><td class="left rule">${esc(why)}</td><td>${c}</td></tr>`
  }
  return h + '</table><div class="hint">Tune with the plugin settings “Map layout” and “Layout rules (JSON)”.</div>'
}

/** The suggested-order hint, from the layout's column weights. @param {any} data */
export function orderHint(data) {
  if (!data.layout || data.layout.id === 'frontend')
    return 'models → store / services → UI → lazy / routes / guards → templates & styles → translations → content serialization → tests. Within a step, dependencies first.'
  const used = new Set(data.files.map((/** @type {any} */ f) => f.category))
  const labels = (data.layoutColumns ?? data.categories.map((/** @type {any} */ c) => [c[0], c[1], 0])).filter((/** @type {any} */ c) =>
    used.has(c[0])
  )
  return `${labels.map((/** @type {any} */ c) => c[1]).join(' → ')}. Types and schemas first; within a step, dependencies first; tests last.`
}

/** "fetched 1.2 s · " / "fetch failed · " for the header. @param {any} f */
export function fetchText(f) {
  if (!f || f.skipped) return ''
  return f.ok
    ? `fetched ${esc(f.what)} in ${(f.ms / 1000).toFixed(1)} s · `
    : `<span class="st-deleted" title="${esc(f.error ?? '')}">fetch failed (using the clone as it is)</span> · `
}

/** The note when the workspace is on the request's branch but not at its head. @param {any} c @param {string} [short] MR or PR */
export function checkoutNoteHtml(c, short = 'MR') {
  if (!c || (!c.behind && !c.ahead)) return ''
  if (!c.behind)
    return `<div class="note">Your checkout has ${c.ahead} local commit${c.ahead > 1 ? 's' : ''} that the ${short} head does not (not pushed yet?). Files open from your checkout.</div>`
  const n = `${c.behind} commit${c.behind > 1 ? 's' : ''}`
  return `<div class="note behind">Your checkout is behind the ${short} head (${n}). ${c.canUpdate ? `<button class="small primary" id="updateCheckout" title="git merge --ff-only to the ${short} head: only a fast-forward, nothing local is lost">Update checkout</button>` : `<span class="hint">Cannot update here: ${esc(c.why)}.</span>`}</div>`
}

/** Orca theme variables captured for the pop-out window (it has no Orca tokens of its own). */
export const ORCA_TOKENS = [
  'background',
  'foreground',
  'card',
  'card-foreground',
  'popover',
  'popover-foreground',
  'primary',
  'primary-foreground',
  'secondary',
  'secondary-foreground',
  'muted',
  'muted-foreground',
  'accent',
  'accent-foreground',
  'destructive',
  'border',
  'input',
  'ring',
  'radius',
  'font-sans',
  'font-mono'
].map((n) => `--orca-${n}`)

/**
 * Which workspace / MR an editor tab (.spyhop JSON) or the pop-out boot data points at; null when
 * it is not a pointer. @param {unknown} src JSON text or an object
 * @returns {{workspaceId:string, mode:string, mr:number|null}|null}
 */
export function pointerFrom(src) {
  let o = src
  if (typeof src === 'string') {
    try {
      o = JSON.parse(src)
    } catch {
      return null
    }
  }
  const p = /** @type {any} */ (o)
  if (!p || typeof p !== 'object' || typeof p.workspaceId !== 'string' || !p.workspaceId) return null
  const mode = ['auto', 'mr', 'branch'].includes(p.mode) ? p.mode : 'auto'
  const mr = Number.isInteger(p.mr) && p.mr > 0 ? p.mr : null
  return { workspaceId: p.workspaceId, mode: mode === 'mr' && !mr ? 'auto' : mode, mr }
}

/**
 * A hint for errors that come from the panel ↔ worker channel rather than the review itself
 * (a timeout, the worker gone, the plugin changed or waiting for approval). @param {{code?:string, message?:string}} err
 */
export function channelHint(err) {
  const code = String(err?.code ?? '')
  const msg = String(err?.message ?? '')
  if (
    /^(timeout|unavailable|unknown_method|not_permitted|consent_required|capability_denied|plugin_disabled|approval_required|bad_answer|action_failed)$/.test(
      code
    ) ||
    /approv|disabled|not running|no handler|timed out/i.test(msg)
  )
    return 'The plugin may have been changed, stopped or need approval: reopen the panel, or run `orca plugin dev load <plugin folder> --json` and approve what it lists (Settings → Plugins works too), then Retry.'
  return ''
}
