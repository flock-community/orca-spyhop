// @ts-check
// Pure view logic for the Spyhop panel: no DOM, no Orca. Builds layout data and HTML strings
// from the review model, so it runs (and is tested) in Node as well as in the panel frame.
import * as reviewView from './review.js'
import * as tagView from './tags.js'
import { escapeHtml } from './html.js'

export { escapeHtml }
/** @param {string} filePath */
export const baseName = (filePath) => filePath.split('/').pop() ?? filePath
/** @param {string} sha */
export const shortSha = (sha) => String(sha ?? '').slice(0, 10)
/** @param {string} text @param {number} maxLength */
export const truncate = (text, maxLength) => (text.length > maxLength ? text.slice(0, maxLength - 1) + '…' : text)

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
  const externalFiles = data.external.map((/** @type {any} */ externalNode) => ({
    ...externalNode,
    category: 'unchanged',
    symbols: [],
    add: 0,
    del: 0
  }))
  for (const file of files) file.tagsEff = tagView.effectiveTags(file, null)
  const all = [...files, ...externalFiles]
  const byId = new Map(all.map((node) => [node.id, node]))
  /** @type {Record<string,string>} */
  const catLabel = Object.fromEntries([...data.categories, ['unchanged', 'Unchanged files (imported)']])
  return {
    data,
    files,
    ext: externalFiles,
    all,
    byId,
    catLabel,
    cats: [...data.categories.map((/** @type {any} */ category) => category[0]), 'unchanged']
  }
}

/** @param {any} file */
export const changedSymbols = (file) => (file.symbols || []).filter((/** @type {any} */ symbol) => symbol.status !== 'unchanged')

/** The default filters: every status, no hidden groups, no search, no risk or change-kind filter. */
export function defaultFilters() {
  return {
    statuses: new Set(STATUSES),
    hideTests: false,
    hideStories: false,
    hideI18n: false,
    showExt: true,
    showSyms: true,
    query: '',
    riskOnly: /** @type {Set<string>|null} */ (null),
    tagOnly: /** @type {Set<string>} */ (new Set()),
    tagHide: /** @type {Set<string>} */ (new Set())
  }
}

/** @param {any} node @param {ReturnType<typeof defaultFilters>} filters */
export function visible(node, filters) {
  // "only high / medium risk": the paths kept, nothing else (no unchanged imports either)
  if (filters.riskOnly && !filters.riskOnly.has(node.path)) return false
  // change kinds: "only" keeps files with that tag (no unchanged imports); "hide" drops files whose every change is hidden
  if (filters.tagOnly?.size && node.category === 'unchanged') return false
  if (
    (filters.tagOnly?.size || filters.tagHide?.size) &&
    node.category !== 'unchanged' &&
    !tagView.fileVisibleByTags(node.tagsEff ?? tagView.effectiveTags(node, null), { only: filters.tagOnly, hide: filters.tagHide })
  )
    return false
  if (node.category === 'unchanged') return filters.showExt && !(filters.hideTests && node.test)
  if (!filters.statuses.has(node.status)) return false
  if (filters.hideTests && node.test) return false
  if (filters.hideStories && node.stories) return false
  if (filters.hideI18n && (node.category === 'translations' || node.category === 'serialization')) return false
  return true
}
/** @param {any} node @param {ReturnType<typeof defaultFilters>} filters */
export const matches = (node, filters) =>
  !!filters.query &&
  (node.path.toLowerCase().includes(filters.query) ||
    (node.symbols || []).some((/** @type {any} */ symbol) => symbol.name.toLowerCase().includes(filters.query)))

// ---------- layout ----------
export const COLS = [['unchanged'], ['models'], ['store'], ['ui'], ['lazy'], ['translations', 'mock', 'e2e', 'other'], ['serialization']]
export const LAYOUT = { NODE_W: 330, NODE_H: 34, SYM_H: 17, GAP: 6, PAD: 10, G_HEAD: 30, P_HEAD: 22, COL_GAP: 140, GROUP_GAP: 30 }

/**
 * Columns of category groups, project boxes inside, file nodes inside those.
 * @param {ReturnType<typeof prepare>} model @param {ReturnType<typeof defaultFilters>} filters @param {Set<string>} collapsed
 */
export function computeLayout(model, filters, collapsed) {
  const { NODE_W, NODE_H, SYM_H, GAP, PAD, G_HEAD, P_HEAD, COL_GAP, GROUP_GAP } = LAYOUT
  /** @type {Map<string, {x:number,y:number,w:number,h:number,id:string}>} */
  const positions = new Map()
  /** @type {any[]} */
  const boxes = []
  /** @type {Map<string, {x:number,y:number,w:number,h:number,id:string}>} */
  const anchors = new Map()
  let x = 0
  for (const col of model.data.layout?.cols ?? COLS) {
    let y = 0
    let used = false
    for (const cat of col) {
      const nodes = model.all.filter((node) => node.category === cat && visible(node, filters))
      if (!nodes.length) continue
      used = true
      const gid = `g:${cat}`
      const groupX = x
      const groupY = y
      const projects = [...new Set(nodes.map((node) => node.project))].sort()
      const add = nodes.reduce((sum, node) => sum + (node.add || 0), 0)
      const del = nodes.reduce((sum, node) => sum + (node.del || 0), 0)
      if (collapsed.has(gid)) {
        const height = 54
        boxes.push({
          kind: 'g',
          id: gid,
          cat,
          x: groupX,
          y: groupY,
          w: NODE_W + PAD * 2,
          h: height,
          label: model.catLabel[cat] ?? cat,
          count: nodes.length,
          add,
          del,
          collapsed: true
        })
        nodes.forEach((node) => anchors.set(node.id, { x: groupX, y: groupY, w: NODE_W + PAD * 2, h: height, id: gid }))
        y += height + GROUP_GAP
        continue
      }
      let cursorY = groupY + G_HEAD
      const pboxes = []
      for (const project of projects) {
        const pid = `p:${cat}:${project}`
        const projectNodes = nodes
          .filter((node) => node.project === project)
          .sort((left, right) => (left.order ?? 999) - (right.order ?? 999) || left.path.localeCompare(right.path))
        const projectY = cursorY
        if (collapsed.has(pid)) {
          const height = P_HEAD + 8
          pboxes.push({
            kind: 'p',
            id: pid,
            x: groupX + PAD / 2,
            y: projectY,
            w: NODE_W + PAD,
            h: height,
            label: project,
            count: projectNodes.length,
            collapsed: true
          })
          projectNodes.forEach((node) => anchors.set(node.id, { x: groupX + PAD / 2, y: projectY, w: NODE_W + PAD, h: height, id: pid }))
          cursorY += height + GAP
          continue
        }
        let nodeY = projectY + P_HEAD
        for (const node of projectNodes) {
          const syms = filters.showSyms ? changedSymbols(node) : []
          const height = NODE_H + (syms.length ? syms.length * SYM_H + 4 : 0)
          const rect = { x: groupX + PAD, y: nodeY, w: NODE_W, h: height, id: node.id }
          positions.set(node.id, rect)
          anchors.set(node.id, rect)
          nodeY += height + GAP
        }
        pboxes.push({
          kind: 'p',
          id: pid,
          x: groupX + PAD / 2,
          y: projectY,
          w: NODE_W + PAD,
          h: nodeY - projectY + 2,
          label: project,
          count: projectNodes.length
        })
        cursorY = nodeY + 8
      }
      boxes.push({
        kind: 'g',
        id: gid,
        cat,
        x: groupX,
        y: groupY,
        w: NODE_W + PAD * 2,
        h: cursorY - groupY + 4,
        label: model.catLabel[cat] ?? cat,
        count: nodes.length,
        add,
        del
      })
      boxes.push(...pboxes)
      y = cursorY + GROUP_GAP
    }
    if (used) x += NODE_W + PAD * 2 + COL_GAP
  }
  return { positions, boxes, anchors }
}

/**
 * Import edges between visible anchors, merged per pair, with an SVG path each.
 * @param {ReturnType<typeof prepare>} model @param {ReturnType<typeof computeLayout>} layout @param {ReturnType<typeof defaultFilters>} filters
 */
export function edgePaths(model, layout, filters) {
  /** @type {Map<string, any>} */
  const agg = new Map()
  for (const edge of model.data.edges) {
    const fromNode = model.byId.get(edge.from)
    const toNode = model.byId.get(edge.to)
    if (!fromNode || !toNode || !visible(fromNode, filters) || !visible(toNode, filters)) continue
    const fromAnchor = layout.anchors.get(fromNode.id)
    const toAnchor = layout.anchors.get(toNode.id)
    if (!fromAnchor || !toAnchor || fromAnchor.id === toAnchor.id) continue
    const key = `${fromAnchor.id}|${toAnchor.id}`
    const merged = agg.get(key) || {
      A: fromAnchor,
      B: toAnchor,
      kinds: new Set(),
      names: [],
      ends: new Set(),
      unchanged: toNode.status === 'unchanged'
    }
    merged.kinds.add(edge.kind)
    merged.names.push(`${baseName(fromNode.path)} → ${baseName(toNode.path)} [${edge.kind}]: ${edge.names.join(', ')}`)
    merged.ends.add(fromNode.id)
    merged.ends.add(toNode.id)
    agg.set(key, merged)
  }
  const out = []
  for (const merged of agg.values()) {
    const { A: fromAnchor, B: toAnchor } = merged
    const fromY = fromAnchor.y + Math.min(17, fromAnchor.h / 2)
    const toY = toAnchor.y + Math.min(17, toAnchor.h / 2)
    let pathData
    if (Math.abs(fromAnchor.x - toAnchor.x) < 5) {
      const startX = fromAnchor.x + fromAnchor.w
      const endX = toAnchor.x + toAnchor.w
      const bulge = 40 + Math.min(120, Math.abs(toY - fromY) / 4)
      pathData = `M${startX},${fromY} C${startX + bulge},${fromY} ${endX + bulge},${toY} ${endX + 2},${toY}`
    } else if (toAnchor.x > fromAnchor.x) {
      const startX = fromAnchor.x + fromAnchor.w
      const endX = toAnchor.x
      const bend = (endX - startX) / 2
      pathData = `M${startX},${fromY} C${startX + bend},${fromY} ${endX - bend},${toY} ${endX - 2},${toY}`
    } else {
      const startX = fromAnchor.x
      const endX = toAnchor.x + toAnchor.w
      const bend = (startX - endX) / 2
      pathData = `M${startX},${fromY} C${startX - bend},${fromY} ${endX + bend},${toY} ${endX + 2},${toY}`
    }
    const kind = merged.kinds.has('import')
      ? 'import'
      : merged.kinds.has('uses')
        ? 'uses'
        : merged.kinds.has('asset')
          ? 'asset'
          : merged.kinds.has('re-export')
            ? 're-export'
            : 'type-import'
    out.push({ d: pathData, kind, faded: merged.unchanged, ends: [...merged.ends], title: merged.names.join('\n') })
  }
  return out
}

// ---------- syntax highlighting ----------
const KEYWORDS =
  'import|from|export|const|let|var|function|return|if|else|for|while|of|in|new|class|interface|type|extends|implements|readonly|private|protected|public|static|async|await|true|false|null|undefined|as|typeof|keyof|this|void|enum|default|switch|case|break|continue|throw|try|catch|finally|satisfies|declare|abstract|get|set|yield|describe|it|expect|beforeEach|afterEach'
/** @type {Record<string, [RegExp, string][]>} */
const RULES = {
  ts: [
    [/\/\/.*$|\/\*.*?\*\/|\/\*.*$|^\s*\*.*$/y, 'com'],
    [/'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|`(?:\\.|[^`\\])*`?/y, 'str'],
    [/@\w+/y, 'dec'],
    [new RegExp(`\\b(?:${KEYWORDS})\\b`, 'y'), 'kw'],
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
export function highlightLine(line, lang) {
  const rules = RULES[lang]
  if (!rules) return escapeHtml(line)
  let out = ''
  let i = 0
  let plain = ''
  while (i < line.length) {
    /** @type {[string,string]|null} */
    let hit = null
    for (const [pattern, cls] of rules) {
      pattern.lastIndex = i
      const match = pattern.exec(line)
      if (match && match.index === i && match[0].length) {
        hit = [match[0], cls]
        break
      }
    }
    if (hit) {
      out += escapeHtml(plain) + `<span class="tk-${hit[1]}">${escapeHtml(hit[0])}</span>`
      plain = ''
      i += hit[0].length
    } else {
      // jump over a whole word so keyword rules only fire at word starts
      const match = /^[A-Za-z0-9_$]+/.exec(line.slice(i))
      const step = match ? match[0].length : 1
      plain += line.slice(i, i + step)
      i += step
    }
  }
  return out + escapeHtml(plain)
}

// ---------- diffs ----------
/** @param {[number,number]|null|undefined} range @param {number|null} line */
const inRange = (range, line) => !!range && line != null && line >= range[0] && line <= range[1]
/** Lines of a symbol's head range (new side) and base range (old side). @param {any} headRange @param {any} baseRange */
export const keepInRanges = (headRange, baseRange) => (/** @type {any[]} */ line) =>
  (line[0] !== '-' && inRange(headRange, line[2])) ||
  (line[0] === '-' && inRange(baseRange, line[1])) ||
  (line[0] === ' ' && !headRange && inRange(baseRange, line[1]))

/** @param {any} f @param {((l:any[]) => boolean) | null} keep */
/**
 * The diff of a file as a table, unified or side by side. `keep` filters lines (a symbol's range).
 * Rows carry their hunk / line indices (`data-h` + `data-i`, or `data-l` / `data-r` per side) so
 * the panel can select lines for a comment; `opts.after(h, i)` adds a full-width row (threads,
 * drafts, the comment box) after the row holding that line; `opts.cls(h, i)` adds classes (risk
 * markers, the selected range).
 * @param {any} file @param {((l:any[]) => boolean)|null} keep
 * `opts.chip(h, i)` puts change-kind chips at the start of a line, `opts.gut(h, i)` a class on its
 * gutter cell (the coloured bar), and `opts.collapse(h)` replaces a whole hunk by one row of HTML.
 * @param {{view?: 'unified'|'split', after?: (h:number, i:number) => string|{full?:string,left?:string,right?:string}, cls?: (h:number, i:number) => string, chip?: (h:number, i:number) => string, gut?: (h:number, i:number) => string, collapse?: (h:number) => string|null}} [options]
 */
export function diffTable(file, keep, options = {}) {
  const split = options.view === 'split'
  const after = options.after ?? (() => '')
  const cls = options.cls ?? (() => '')
  const chip = options.chip ?? (() => '')
  const gut = options.gut ?? (() => '')
  const cols = split ? 5 : 4
  /** @type {string[]} */
  const rows = []
  ;(file.hunks || []).forEach((/** @type {any} */ hunk, /** @type {number} */ hunkIndex) => {
    const entries = /** @type {[number, any[]][]} */ (
      hunk.lines
        .map((/** @type {any[]} */ line, /** @type {number} */ i) => [i, line])
        .filter((/** @type {[number, any[]]} */ entry) => !keep || keep(entry[1]))
    )
    if (!entries.length) return
    rows.push(
      split
        ? `<tr class="h"><td class="ln"></td><td class="code" colspan="4">${escapeHtml(hunk.header)}</td></tr>`
        : `<tr class="h"><td class="ln"></td><td class="ln"></td><td class="sg"></td><td class="code">${escapeHtml(hunk.header)}</td></tr>`
    )
    const folded = options.collapse?.(hunkIndex)
    if (folded) {
      rows.push(`<tr class="hcoll" data-h="${hunkIndex}"><td colspan="${cols}">${folded}</td></tr>`)
      return
    }
    const pairs = reviewView.pairChanged(hunk.lines)
    /** @type {Map<number, any>} */
    const wordDiffCache = new Map()
    const words = (/** @type {number} */ i) => {
      if (wordDiffCache.has(i)) return wordDiffCache.get(i)
      const j = pairs.get(i)
      const line = hunk.lines[i]
      const result =
        j === undefined
          ? null
          : line[0] === '-'
            ? (reviewView.wordDiff(line[3], hunk.lines[j][3])?.removed ?? null)
            : (reviewView.wordDiff(hunk.lines[j][3], line[3])?.added ?? null)
      wordDiffCache.set(i, result)
      return result
    }
    const code = (/** @type {number} */ i) => {
      const line = hunk.lines[i]
      if (line[0] === '\\') return escapeHtml(line[3])
      const wordParts = line[0] === '+' || line[0] === '-' ? words(i) : null
      return chip(hunkIndex, i) + (wordParts ? reviewView.wordHtml(wordParts) : highlightLine(line[3], file.lang))
    }
    /** after(h, i) may give { full, left, right }: split view puts left / right on their own side */
    const extra = (/** @type {number[]} */ ...lineIndexes) => {
      let full = ''
      let left = ''
      let right = ''
      for (const i of new Set(lineIndexes)) {
        const extraHtml = /** @type {any} */ (after(hunkIndex, i))
        if (typeof extraHtml === 'string') full += extraHtml
        else if (extraHtml) {
          full += extraHtml.full ?? ''
          left += extraHtml.left ?? ''
          right += extraHtml.right ?? ''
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
      let previous = null
      for (const [i, line] of entries) {
        if (keep && previous !== null && i !== previous + 1) rows.push('<tr class="gap"><td colspan="4">⋯</td></tr>')
        previous = i
        const rowClass = line[0] === '+' ? 'a' : line[0] === '-' ? 'd' : ''
        const newLine = line[2] ?? ''
        rows.push(
          `<tr class="${rowClass} ${cls(hunkIndex, i)}" data-h="${hunkIndex}" data-i="${i}"${newLine !== '' && line[0] !== '-' ? ` data-line="${newLine}"` : ''}><td class="ln lo" title="Comment on this line (Shift: extend)">${line[1] ?? ''}</td><td class="ln ln-new" title="Comment on this line (Shift: extend)">${line[0] === '-' ? '' : newLine}</td><td class="sg ${gut(hunkIndex, i)}">${line[0] === ' ' ? '' : escapeHtml(line[0])}</td><td class="code">${code(i)}</td></tr>`
        )
        rows.push(extra(i))
      }
      return
    }
    for (const row of reviewView.splitRows(entries)) {
      if ('gap' in row) {
        rows.push(`<tr class="gap"><td colspan="5">⋯</td></tr>`)
        continue
      }
      const leftLine = row.l === null ? null : hunk.lines[row.l]
      const rightLine = row.r === null ? null : hunk.lines[row.r]
      const isContext = row.l !== null && row.l === row.r
      const left = leftLine
        ? `<td class="ln lo${cls(hunkIndex, /** @type {number} */ (row.l)) ? ' ' + cls(hunkIndex, /** @type {number} */ (row.l)) : ''}" data-side="l" title="Comment on this line (Shift: extend)">${leftLine[0] === '\\' ? '' : (leftLine[1] ?? '')}</td><td class="code ${leftLine[0] === '-' ? 'd' : ''}">${code(/** @type {number} */ (row.l))}</td>`
        : '<td class="ln fill"></td><td class="code fill"></td>'
      const right = rightLine
        ? `<td class="ln ln-new${!isContext && cls(hunkIndex, /** @type {number} */ (row.r)) ? ' ' + cls(hunkIndex, /** @type {number} */ (row.r)) : ''}" data-side="r" title="Comment on this line (Shift: extend)">${rightLine[0] === '\\' ? '' : (rightLine[2] ?? '')}</td><td class="code ${rightLine[0] === '+' ? 'a' : ''}">${code(/** @type {number} */ (row.r))}</td>`
        : '<td class="ln fill"></td><td class="code fill"></td>'
      const line = rightLine && rightLine[0] !== '\\' ? rightLine[2] : null
      const rowCls = [isContext ? cls(hunkIndex, /** @type {number} */ (row.l)) : ''].join(' ')
      const gutterClass = [row.l, row.r].map((lineIndex) => (lineIndex === null ? '' : gut(hunkIndex, lineIndex))).find(Boolean) ?? ''
      rows.push(
        `<tr class="sp ${rowCls}" data-h="${hunkIndex}"${row.l !== null ? ` data-l="${row.l}"` : ''}${row.r !== null ? ` data-r="${row.r}"` : ''}${line ? ` data-line="${line}"` : ''}>${left}<td class="mid ${gutterClass}"></td>${right}</tr>`
      )
      rows.push(extra(.../** @type {number[]} */ ([row.l, row.r].filter((lineIndex) => lineIndex !== null))))
    }
  })
  if (!rows.length) return '<p class="hint">No changed lines in this range.</p>'
  return split
    ? `<table class="diff split"><colgroup><col style="width:42px"><col><col style="width:4px"><col style="width:42px"><col></colgroup>${rows.join('')}</table>`
    : `<table class="diff"><colgroup><col style="width:42px"><col style="width:42px"><col style="width:14px"><col></colgroup>${rows.join('')}</table>`
}

/** The first changed line on the new side: where "open in editor" should go. @param {any} file @param {any} [symbol] */
export function changedLine(file, symbol) {
  if (symbol?.headRange) {
    for (const hunk of file.hunks || [])
      for (const line of hunk.lines) if (line[0] === '+' && inRange(symbol.headRange, line[2])) return line[2]
    return symbol.headRange[0]
  }
  for (const hunk of file.hunks || []) for (const line of hunk.lines) if (line[0] === '+') return line[2]
  for (const hunk of file.hunks || []) {
    const match = /^@@ -\d+(?:,\d+)? \+(\d+)/.exec(hunk.header)
    if (match) return Math.max(1, Number(match[1]))
  }
  return null
}

// ---------- side panel HTML ----------
/** @param {any} symbol @param {boolean} withLinks */
export function memberHtml(symbol, withLinks) {
  const changedMembers = (symbol.members || []).filter(
    (/** @type {any} */ member) => member.status !== 'unchanged' || symbol.status === 'added'
  )
  const unchangedCount = (symbol.members || []).filter((/** @type {any} */ member) => member.status === 'unchanged').length
  if (!changedMembers.length && !symbol.metaChanges?.length)
    return unchangedCount && symbol.status === 'changed'
      ? `<div class="mem hint">${unchangedCount} members unchanged (body / implementation changed)</div>`
      : ''
  let html = '<div class="mem">'
  for (const change of symbol.metaChanges || [])
    html += `<div class="bg-changed">@${escapeHtml(change.key)}: <s>${escapeHtml(JSON.stringify(change.base))}</s> <span class="arrow">→</span> ${escapeHtml(JSON.stringify(change.head))}</div>`
  for (const member of changedMembers) {
    const label =
      member.status === 'type-changed'
        ? `${escapeHtml(member.base)} <span class="arrow">→</span> ${escapeHtml(member.head)}`
        : escapeHtml(member.head ?? member.base)
    const link =
      withLinks && (member.headRange || member.baseRange)
        ? ` data-mh="${member.headRange || ''}" data-mb="${member.baseRange || ''}" class="bg-${member.status} click" title="Show the diff of this member"`
        : ` class="bg-${member.status}"`
    html += `<div${link}><span class="st-${member.status}">${/** @type {Record<string,string>} */ ({ added: '+', removed: '−', 'type-changed': '~', 'body-changed': '~', unchanged: ' ' })[member.status] ?? ''}</span> <span class="kind">${escapeHtml(member.kind)}</span> ${label}${member.status === 'body-changed' ? ' <span class="hint">(body changed)</span>' : ''}</div>`
  }
  if (unchangedCount && symbol.status !== 'added')
    html += `<div class="hint">+ ${unchangedCount} unchanged member${unchangedCount > 1 ? 's' : ''}</div>`
  return html + '</div>'
}

/** @param {any} symbol */
export function metaHtml(symbol) {
  const rows = Object.entries(symbol.meta || {}).filter(([key]) => key !== 'assets')
  if (!rows.length && !symbol.exported) return ''
  return `<table class="meta">${symbol.exported ? '<tr><td>export</td><td>yes</td></tr>' : ''}${rows
    .map(
      ([key, value]) =>
        `<tr><td>${escapeHtml(key)}</td><td class="mono">${escapeHtml(Array.isArray(value) ? value.join(', ') : value)}</td></tr>`
    )
    .join('')}</table>`
}

/** @param {ReturnType<typeof prepare>} model @param {any} file */
export function fileHeadHtml(model, file) {
  return `<b>${escapeHtml(baseName(file.path))}</b> <span class="badge st-${file.status}">${file.status}${file.similarity ? ` ${file.similarity}%` : ''}</span>${
    file.status !== 'unchanged' ? ` <span class="st-added">+${file.add}</span> <span class="st-deleted">−${file.del}</span>` : ''
  }<div class="hint mono">${escapeHtml(file.path)}${file.oldPath && file.oldPath !== file.path ? `<br>from ${escapeHtml(file.oldPath)}` : ''}</div><div class="hint">project <code>${escapeHtml(file.project)}</code> · ${escapeHtml(model.catLabel[file.category] ?? file.category)}${
    file.order ? ` · review step #${file.order}` : ''
  }${file.rule ? `<br>column rule: ${escapeHtml(file.rule)}` : ''}</div>`
}

/** @param {ReturnType<typeof prepare>} model @param {any} file */
export function relatedHtml(model, file) {
  const importsOut = model.data.edges.filter((/** @type {any} */ edge) => edge.from === file.id)
  const importedBy = model.data.edges.filter((/** @type {any} */ edge) => edge.to === file.id)
  const edgeItem = (/** @type {any} */ edge, /** @type {string} */ other) => {
    const otherFile = model.byId.get(other)
    return `<div><a data-open="${escapeHtml(otherFile.id)}">${escapeHtml(baseName(otherFile.path))}</a> <span class="kind">${escapeHtml(edge.kind)}</span> <span class="hint">${escapeHtml(edge.names.join(', '))}</span></div>`
  }
  return (
    (importsOut.length
      ? `<h3>Imports (${importsOut.length})</h3>${importsOut.map((/** @type {any} */ edge) => edgeItem(edge, edge.to)).join('')}`
      : '') +
    (importedBy.length
      ? `<h3>Used by (${importedBy.length})</h3>${importedBy.map((/** @type {any} */ edge) => edgeItem(edge, edge.from)).join('')}`
      : '')
  )
}

/** Body of the detail drawer for a file. @param {ReturnType<typeof prepare>} model @param {any} file @param {any} [diffOptions] */
export function fileBodyHtml(model, file, diffOptions = {}) {
  let html = ''
  const syms = file.symbols || []
  if (syms.length) {
    const changedList = syms.filter((/** @type {any} */ symbol) => symbol.status !== 'unchanged')
    const unchangedList = syms.filter((/** @type {any} */ symbol) => symbol.status === 'unchanged')
    html += `<h3>Symbols (${changedList.length} changed${unchangedList.length ? `, ${unchangedList.length} unchanged` : ''})</h3><table class="syms">`
    for (const symbol of [...changedList, ...unchangedList])
      html += `<tr class="click ${symbol.status === 'unchanged' ? 'unch' : ''}" data-sym="${escapeHtml(symbol.name)}"><td class="c-st st-${symbol.status}">${symbol.status}</td><td class="c-kind"><span class="kind">${escapeHtml(symbol.kind)}</span></td><td><b class="mono">${escapeHtml(symbol.name)}</b>${memberHtml(symbol, false)}</td></tr>`
    html += '</table>'
  } else if (file.lang === 'ts' && model.data.symbols === false && file.status !== 'unchanged')
    html += `<p class="hint">Files-only view: no TypeScript compiler was found, so symbols and imports are not shown.</p>`
  else if (file.lang !== 'ts' && file.status !== 'unchanged')
    html += `<p class="hint">${escapeHtml(String(file.lang).toUpperCase())} file — shown with line counts only (no symbol analysis).</p>`
  html += relatedHtml(model, file)
  if (file.status === 'unchanged')
    html += `<p class="hint">This file is not changed by the ${hostWords(model.data?.mr?.provider).short}. It is shown because a changed file imports it.</p>`
  else
    html += `<h3>Diff</h3>${diffOptions.top ?? ''}${file.binary ? '<p class="hint">Binary file.</p>' : diffTable(file, null, diffOptions)}`
  return html
}

/** Body of the detail drawer for one symbol. @param {any} file @param {any} symbol @param {any} [diffOptions] */
export function symbolBodyHtml(file, symbol, diffOptions = {}) {
  let html = `<div class="crumbs"><a data-open="${escapeHtml(file.id)}">← all of ${escapeHtml(baseName(file.path))}</a></div>`
  html += `<h3><span class="st-${symbol.status}">${symbol.status}</span> <span class="kind">${escapeHtml(symbol.kind)}</span> <span class="mono sym-name">${escapeHtml(symbol.name)}</span></h3>`
  html += `<div class="hint">${symbol.headRange ? `head lines ${symbol.headRange[0]}–${symbol.headRange[1]}` : ''}${symbol.baseRange ? ` · base lines ${symbol.baseRange[0]}–${symbol.baseRange[1]}` : ''}</div>`
  html += metaHtml(symbol) + memberHtml(symbol, true)
  html += `<h3>Diff of this symbol</h3>${diffOptions.top ?? ''}<div id="symDiff">${diffTable(file, keepInRanges(symbol.headRange, symbol.baseRange), diffOptions)}</div>`
  return html
}

/** Per-category and per-kind tables. @param {ReturnType<typeof prepare>} model */
export function statsHtml(model) {
  let html = '<table class="counts"><tr><th>Category</th><th>Files</th><th>+</th><th>−</th><th title="Changed TS symbols">Sym</th></tr>'
  for (const category of model.cats) {
    const categoryFiles = category === 'unchanged' ? model.ext : model.files.filter((/** @type {any} */ file) => file.category === category)
    if (!categoryFiles.length) continue
    const isUnchanged = category === 'unchanged'
    html += `<tr><td>${escapeHtml(model.catLabel[category] ?? category)}</td><td>${categoryFiles.length}</td><td class="st-added">${isUnchanged ? '' : categoryFiles.reduce((/** @type {number} */ sum, /** @type {any} */ file) => sum + file.add, 0)}</td><td class="st-deleted">${isUnchanged ? '' : categoryFiles.reduce((/** @type {number} */ sum, /** @type {any} */ file) => sum + file.del, 0)}</td><td>${isUnchanged ? '' : categoryFiles.reduce((/** @type {number} */ sum, /** @type {any} */ file) => sum + changedSymbols(file).length, 0)}</td></tr>`
  }
  /** @type {Record<string, number>} */
  const statusCounts = {}
  for (const file of model.files) statusCounts[file.status] = (statusCounts[file.status] || 0) + 1
  html += `<tr><td colspan="5" class="left">${Object.entries(statusCounts)
    .map(([status, count]) => `<span class="st-${status}">${count} ${status}</span>`)
    .join(' · ')}</td></tr></table>`
  /** @type {Record<string, Record<string, number>>} */
  const kinds = {}
  for (const file of model.files)
    for (const symbol of file.symbols || []) {
      const counts = (kinds[symbol.kind] ||= { added: 0, changed: 0, removed: 0, unchanged: 0 })
      counts[symbol.status]++
    }
  html +=
    '<h2>Symbols by kind</h2><table class="counts"><tr><th>Kind</th><th class="st-added">add</th><th class="st-changed">chg</th><th class="st-removed">del</th><th class="st-unchanged">same</th></tr>'
  for (const [kind, counts] of Object.entries(kinds).sort(
    (left, right) => right[1].added + right[1].changed + right[1].removed - (left[1].added + left[1].changed + left[1].removed)
  ))
    html += `<tr><td><span class="kind">${escapeHtml(kind)}</span></td><td>${counts.added || ''}</td><td>${counts.changed || ''}</td><td>${counts.removed || ''}</td><td>${counts.unchanged || ''}</td></tr>`
  return html + '</table>'
}

/** Suggested review order. @param {ReturnType<typeof prepare>} model @param {ReturnType<typeof defaultFilters>} filters */
export function orderHtml(model, filters) {
  const orderedFiles = [...model.files]
    .sort((left, right) => left.order - right.order)
    .filter((file) => visible(file, filters) && (!filters.query || matches(file, filters)))
  if (!orderedFiles.length) return '<p class="hint">No file matches the filters.</p>'
  return `<ol class="order">${orderedFiles
    .map(
      (file) =>
        `<li value="${file.order}" data-id="${escapeHtml(file.id)}" title="${escapeHtml(file.path)}"><span class="st-${file.status}">●</span> ${escapeHtml(baseName(file.path))} <span class="grp">${escapeHtml(model.catLabel[file.category] ?? file.category)}${file.test ? ' · test' : ''} · <span class="st-added">+${file.add}</span> <span class="st-deleted">−${file.del}</span></span></li>`
    )
    .join('')}</ol>`
}

/** Flat list of changed symbols, in review order, filtered by the search text. @param {ReturnType<typeof prepare>} model @param {ReturnType<typeof defaultFilters>} filters */
export function symbolListHtml(model, filters) {
  const rows = []
  for (const file of [...model.files].sort((left, right) => left.order - right.order)) {
    if (!visible(file, filters)) continue
    for (const symbol of changedSymbols(file)) {
      if (
        filters.query &&
        !symbol.name.toLowerCase().includes(filters.query) &&
        !file.path.toLowerCase().includes(filters.query) &&
        !symbol.kind.toLowerCase().includes(filters.query)
      )
        continue
      const changedMemberCount = (symbol.members || []).filter((/** @type {any} */ member) => member.status !== 'unchanged').length
      rows.push(
        `<tr class="click" data-file="${escapeHtml(file.id)}" data-sym="${escapeHtml(symbol.name)}"><td class="c-sg st-${symbol.status}">${STATUS_SIGN[symbol.status] ?? ''}</td><td class="c-kind"><span class="kind">${escapeHtml(symbol.kind)}</span></td><td><b class="mono">${escapeHtml(symbol.name)}</b>${changedMemberCount && symbol.status === 'changed' ? ` <span class="hint">(${changedMemberCount} member${changedMemberCount > 1 ? 's' : ''})</span>` : ''}${symbol.meta?.movedTo || symbol.meta?.movedFrom ? ' <span class="st-renamed">(moved)</span>' : ''}<div class="hint">${escapeHtml(baseName(file.path))}</div></td></tr>`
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
        data.unclassified
          .map((/** @type {any} */ entry) => `<li><code>${escapeHtml(baseName(entry.file))}</code>: ${escapeHtml(entry.what)}</li>`)
          .join('') +
        '</ul>'
    : 'Everything was classified.'
}

/** Internal-looking imports that resolved to no file (so no edge is drawn). @param {any} data */
export function unresolvedHtml(data) {
  const unresolved = data.unresolved ?? []
  return unresolved.length
    ? '<ul class="uncl">' +
        unresolved
          .map(
            (/** @type {any} */ entry) =>
              `<li title="${escapeHtml(entry.file)}"><code>${escapeHtml(baseName(entry.file))}</code> imports <code>${escapeHtml(entry.spec)}</code>: ${escapeHtml(entry.why)}</li>`
          )
          .join('') +
        '</ul>'
    : 'Every internal import resolved to a file.'
}

/** The "matches git diff --stat" badge. @param {any} data */
export function totalsHtml(data) {
  const statCheck = data.statCheck
  const ok = statCheck.ok && statCheck.hunks
  return `<b>${data.totals.files}</b> files · <span class="st-added">+${data.totals.add}</span> <span class="st-deleted">−${data.totals.del}</span> <span class="badge ${ok ? 'ok' : 'bad'}" title="git diff --shortstat: ${escapeHtml(statCheck.shortstat)}">${ok ? '✓ matches git diff --stat' : '✗ differs from git diff --stat'}</span>`
}

/** The map legend's HTML (edge kinds, and risk outlines once there is a risk result). */
export function legendHtml(withRisk = false) {
  const line = (/** @type {string} */ dash, /** @type {string} */ color = 'var(--edge)', width = 1.4) =>
    `<svg width="26" height="8"><path d="M0,4 H26" stroke="${color}"${dash ? ` stroke-dasharray="${dash}"` : ''} stroke-width="${width}"/></svg>`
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
/** `!7` (GitLab) or `#7` (GitHub). @param {string|null|undefined} provider @param {number|string|null|undefined} requestNumber */
export const requestRef = (provider, requestNumber) => `${hostWords(provider).sign}${requestNumber ?? '?'}`

// ---------- workspace picker ----------
/**
 * @typedef {{ id: string, name: string, project: string, path: string, branch: string|null, lastActivityAt: number|null, provider?: string|null, mr: {iid:number,title:string,target:string}|null }} PickWs
 */

/** Finds a workspace by id, or by folder when Orca's id changed. @param {PickWs[]} list @param {{id?:string|null,path?:string|null}|null|undefined} ref */
export function findWorkspace(list, ref) {
  if (!ref) return null
  return (
    list.find((workspace) => workspace.id === ref.id) ??
    (ref.path ? list.find((workspace) => workspace.path === ref.path) : undefined) ??
    null
  )
}

/**
 * The workspace to show when the panel opens: the last one picked, else the most recently active
 * one with an open MR, else the focused one, else the most recently active.
 * @param {PickWs[]} list @param {{ picked?: {id?:string|null,path?:string|null}|null, focusedId?: string|null }} options
 */
export function chooseWorkspace(list, options) {
  const picked = findWorkspace(list, options.picked)
  if (picked) return picked.id
  const recent = [...list].sort((left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0))
  const withMr = recent.find((workspace) => workspace.mr)
  if (withMr) return withMr.id
  if (options.focusedId && list.some((workspace) => workspace.id === options.focusedId)) return options.focusedId
  return recent[0]?.id ?? null
}

/** @param {PickWs} workspace @param {string} query */
const workspaceMatches = (workspace, query) =>
  !query ||
  [
    workspace.name,
    workspace.branch ?? '',
    workspace.project,
    baseName(workspace.path),
    workspace.mr ? `${requestRef(workspace.provider, workspace.mr.iid)} ${workspace.mr.iid} ${workspace.mr.title}` : ''
  ].some((text) => text.toLowerCase().includes(query))

/** @param {PickWs|null|undefined} workspace */
export function workspaceLabel(workspace) {
  if (!workspace) return 'Pick a workspace'
  return `${workspace.name}${workspace.branch ? ` · ${workspace.branch}` : ''}${workspace.mr ? ` · ${requestRef(workspace.provider, workspace.mr.iid)}` : ''}`
}

/**
 * The picker list: grouped by project, newest activity first, filtered by the search text.
 * @param {PickWs[]} list @param {string} searchText @param {string|null} currentId @param {string|null} focusedId
 */
export function workspaceMenuHtml(list, searchText, currentId, focusedId) {
  const query = searchText.trim().toLowerCase().replace(/^[!#]/, '')
  /** @type {Map<string, PickWs[]>} */
  const groups = new Map()
  for (const workspace of [...list].sort((left, right) => (right.lastActivityAt ?? 0) - (left.lastActivityAt ?? 0))) {
    if (!workspaceMatches(workspace, query)) continue
    if (!groups.has(workspace.project)) groups.set(workspace.project, [])
    groups.get(workspace.project)?.push(workspace)
  }
  if (!groups.size) return `<p class="hint ws-empty">${list.length ? 'No workspace matches.' : 'No Git workspaces found in Orca.'}</p>`
  let html = ''
  for (const [project, workspacesInProject] of [...groups].sort((left, right) => left[0].localeCompare(right[0]))) {
    html += `<div class="ws-group"><div class="ws-proj">${escapeHtml(project)} <span class="hint">${workspacesInProject.length}</span></div>`
    for (const workspace of workspacesInProject)
      html += `<button type="button" class="ws-item${workspace.id === currentId ? ' sel' : ''}" data-ws="${escapeHtml(workspace.id)}" title="${escapeHtml(workspace.path)}"><span class="ws-name">${escapeHtml(workspace.name)}</span>${workspace.mr ? ` <span class="badge ws-mr" title="${escapeHtml(`${hostWords(workspace.provider).short} ${requestRef(workspace.provider, workspace.mr.iid)}: ${workspace.mr.title}`)}">${requestRef(workspace.provider, workspace.mr.iid)}</span>` : ''}${workspace.id === focusedId ? ' <span class="hint">focused</span>' : ''}<span class="ws-branch mono">${escapeHtml(workspace.branch ?? '(detached)')}</span></button>`
    html += '</div>'
  }
  return html
}

/** Small text naming the compiler that built the symbols. @param {{version:string,source:string,from:string}|null|undefined} typescript */
export function tsSourceText(typescript) {
  if (!typescript) return 'files only (no TypeScript found)'
  const where =
    typescript.source === 'workspace'
      ? 'workspace'
      : typescript.source === 'global'
        ? 'global npm'
        : `${typescript.source} ${baseName(typescript.from)}`
  return `TS ${escapeHtml(typescript.version)} from ${escapeHtml(where)}`
}

/** Which layout is used and, per column, which rules placed the files there. @param {any} data */
export function layoutRulesHtml(data) {
  const lay = data.layout
  if (!lay) return ''
  /** @type {Map<string, Map<string, number>>} */
  const per = new Map()
  for (const file of data.files) {
    const category = file.category
    if (!per.has(category)) per.set(category, new Map())
    const ruleCounts = /** @type {Map<string, number>} */ (per.get(category))
    ruleCounts.set(file.rule ?? '?', (ruleCounts.get(file.rule ?? '?') ?? 0) + 1)
  }
  let html = `<div class="hint"><b>${escapeHtml(lay.label)}</b> · ${escapeHtml(lay.why)}</div>`
  for (const warning of lay.warnings ?? []) html += `<div class="note">${escapeHtml(warning)}</div>`
  html += '<table class="counts rules">'
  for (const [id, label] of data.categories) {
    const rules = per.get(id)
    if (!rules) continue
    const total = [...rules.values()].reduce((sum, count) => sum + count, 0)
    html += `<tr><th class="left">${escapeHtml(label)}</th><th>${total}</th></tr>`
    for (const [why, count] of [...rules].sort((left, right) => right[1] - left[1]))
      html += `<tr><td class="left rule">${escapeHtml(why)}</td><td>${count}</td></tr>`
  }
  return html + '</table><div class="hint">Tune with the plugin settings “Map layout” and “Layout rules (JSON)”.</div>'
}

/** The suggested-order hint, from the layout's column weights. @param {any} data */
export function orderHint(data) {
  if (!data.layout || data.layout.id === 'frontend')
    return 'models → store / services → UI → lazy / routes / guards → templates & styles → translations → content serialization → tests. Within a step, dependencies first.'
  const used = new Set(data.files.map((/** @type {any} */ file) => file.category))
  const labels = (data.layoutColumns ?? data.categories.map((/** @type {any} */ column) => [column[0], column[1], 0])).filter(
    (/** @type {any} */ column) => used.has(column[0])
  )
  return `${labels.map((/** @type {any} */ column) => column[1]).join(' → ')}. Types and schemas first; within a step, dependencies first; tests last.`
}

/** "fetched 1.2 s · " / "fetch failed · " for the header. @param {any} fetch */
export function fetchText(fetch) {
  if (!fetch || fetch.skipped) return ''
  return fetch.ok
    ? `fetched ${escapeHtml(fetch.what)} in ${(fetch.ms / 1000).toFixed(1)} s · `
    : `<span class="st-deleted" title="${escapeHtml(fetch.error ?? '')}">fetch failed (using the clone as it is)</span> · `
}

/** The note when the workspace is on the request's branch but not at its head. @param {any} checkout @param {string} [short] MR or PR */
export function checkoutNoteHtml(checkout, short = 'MR') {
  if (!checkout || (!checkout.behind && !checkout.ahead)) return ''
  if (!checkout.behind)
    return `<div class="note">Your checkout has ${checkout.ahead} local commit${checkout.ahead > 1 ? 's' : ''} that the ${short} head does not (not pushed yet?). Files open from your checkout.</div>`
  const commits = `${checkout.behind} commit${checkout.behind > 1 ? 's' : ''}`
  return `<div class="note behind">Your checkout is behind the ${short} head (${commits}). ${checkout.canUpdate ? `<button class="small primary" id="updateCheckout" title="git merge --ff-only to the ${short} head: only a fast-forward, nothing local is lost">Update checkout</button>` : `<span class="hint">Cannot update here: ${escapeHtml(checkout.why)}.</span>`}</div>`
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
].map((token) => `--orca-${token}`)

/**
 * Which workspace / MR an editor tab (.spyhop JSON) or the pop-out boot data points at; null when
 * it is not a pointer. @param {unknown} src JSON text or an object
 * @returns {{workspaceId:string, mode:string, mr:number|null}|null}
 */
export function pointerFrom(src) {
  let parsed = src
  if (typeof src === 'string') {
    try {
      parsed = JSON.parse(src)
    } catch {
      return null
    }
  }
  const pointer = /** @type {any} */ (parsed)
  if (!pointer || typeof pointer !== 'object' || typeof pointer.workspaceId !== 'string' || !pointer.workspaceId) return null
  const mode = ['auto', 'mr', 'branch'].includes(pointer.mode) ? pointer.mode : 'auto'
  const requestNumber = Number.isInteger(pointer.mr) && pointer.mr > 0 ? pointer.mr : null
  return { workspaceId: pointer.workspaceId, mode: mode === 'mr' && !requestNumber ? 'auto' : mode, mr: requestNumber }
}

/**
 * A hint for errors that come from the panel ↔ worker channel rather than the review itself
 * (a timeout, the worker gone, the plugin changed or waiting for approval). @param {{code?:string, message?:string}} err
 */
export function channelHint(err) {
  const code = String(err?.code ?? '')
  const message = String(err?.message ?? '')
  if (
    /^(timeout|unavailable|unknown_method|not_permitted|consent_required|capability_denied|plugin_disabled|approval_required|bad_answer|action_failed)$/.test(
      code
    ) ||
    /approv|disabled|not running|no handler|timed out/i.test(message)
  )
    return 'The plugin may have been changed, stopped or need approval: reopen the panel, or run `orca plugin dev load <plugin folder> --json` and approve what it lists (Settings → Plugins works too), then Retry.'
  return ''
}
