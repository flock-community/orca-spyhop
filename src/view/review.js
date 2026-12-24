// @ts-check
// Pure view logic for the review features: side-by-side rows, word highlights, where GitLab threads,
// drafts and risk reasons sit in a diff, the sticky map selection, and a small safe Markdown
// renderer. No DOM, no Orca: tested in Node.

/** @param {unknown} s */
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => /** @type {Record<string,string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  )

// ---------- side by side ----------
/**
 * Pairs the lines of one hunk into side-by-side rows: context on both sides, a block of removed
 * lines next to the block of added lines that follows it, empty filler cells for the rest.
 * `entries` are [index in hunk, line] (a symbol range may keep only some lines; a jump in the
 * index gives a gap row).
 * @param {[number, any[]][]} entries
 * @returns {({l:number|null, r:number|null}|{gap:true})[]}
 */
export function splitRows(entries) {
  /** @type {({l:number|null, r:number|null}|{gap:true})[]} */
  const out = []
  /** @type {number[]} */
  let dels = []
  /** @type {number[]} */
  let adds = []
  /** @type {string|null} */
  let lastSign = null
  const flush = () => {
    for (let j = 0; j < Math.max(dels.length, adds.length); j++) out.push({ l: dels[j] ?? null, r: adds[j] ?? null })
    dels = []
    adds = []
  }
  /** @type {number|null} */
  let prev = null
  for (const [i, l] of entries) {
    if (prev !== null && i !== prev + 1) {
      flush()
      out.push({ gap: true })
      lastSign = null
    }
    prev = i
    const sg = l[0]
    if (sg === '-') {
      if (adds.length) flush()
      dels.push(i)
    } else if (sg === '+') adds.push(i)
    else if (sg === '\\' && lastSign === '-') dels.push(i)
    else if (sg === '\\' && lastSign === '+') adds.push(i)
    else {
      flush()
      out.push({ l: i, r: i })
    }
    if (sg !== '\\') lastSign = sg
  }
  flush()
  return out
}

/** Removed line index → the added line it pairs with (and back), for word highlights in both views.
 * @param {any[][]} lines */
export function pairChanged(lines) {
  /** @type {Map<number, number>} */
  const pair = new Map()
  for (const row of splitRows(lines.map((l, i) => [i, l]))) {
    if ('gap' in row) continue
    if (row.l !== null && row.r !== null && row.l !== row.r && lines[row.l][0] === '-' && lines[row.r][0] === '+') {
      pair.set(row.l, row.r)
      pair.set(row.r, row.l)
    }
  }
  return pair
}

/** @param {string} s */
const tokens = (s) => s.match(/[A-Za-z0-9_$]+|\s+|[^A-Za-z0-9_$\s]/g) ?? []

/**
 * Word-level changes between an old and a new line: tokens on each side with `ch` set when not in
 * their longest common subsequence. null when the lines are too long or too different to help.
 * @param {string} a @param {string} b
 * @returns {{a:{t:string,ch:boolean}[], b:{t:string,ch:boolean}[]}|null}
 */
export function wordDiff(a, b) {
  const A = tokens(a)
  const B = tokens(b)
  if (!A.length || !B.length || A.length * B.length > 160_000) return null
  const n = A.length
  const m = B.length
  // LCS lengths, suffix form
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1))
  for (let i = n - 1; i >= 0; i--)
    for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
  const ka = new Array(n).fill(false)
  const kb = new Array(m).fill(false)
  let i = 0
  let j = 0
  while (i < n && j < m) {
    if (A[i] === B[j]) {
      ka[i++] = true
      kb[j++] = true
    } else if (dp[i + 1][j] >= dp[i][j + 1]) i++
    else j++
  }
  const same = A.filter((t, x) => ka[x] && /\S/.test(t)).length
  const words = Math.max(A.filter((t) => /\S/.test(t)).length, B.filter((t) => /\S/.test(t)).length)
  if (!words || same / words < 0.3) return null
  return { a: A.map((t, x) => ({ t, ch: !ka[x] })), b: B.map((t, x) => ({ t, ch: !kb[x] })) }
}

/** HTML of one side of a word diff: changed runs in <mark>. @param {{t:string,ch:boolean}[]} toks */
export function wordHtml(toks) {
  let h = ''
  let open = false
  for (const t of toks) {
    const ch = t.ch && /\S/.test(t.t)
    if (ch && !open) {
      h += '<mark class="wd">'
      open = true
    } else if (!ch && open && /\S/.test(t.t)) {
      h += '</mark>'
      open = false
    }
    h += esc(t.t)
  }
  return open ? h + '</mark>' : h
}

// ---------- where things sit in a diff ----------
/** `n:<new line>` / `o:<old line>` → {h, i}. Context lines are on both sides.
 * @param {any} f */
export function lineIndex(f) {
  /** @type {Map<string, {h:number,i:number}>} */
  const idx = new Map()
  ;(f.hunks || []).forEach((/** @type {any} */ hk, /** @type {number} */ h) =>
    hk.lines.forEach((/** @type {any[]} */ l, /** @type {number} */ i) => {
      if (l[0] === '+' || l[0] === ' ') idx.set(`n:${l[2]}`, { h, i })
      if (l[0] === '-' || l[0] === ' ') if (!idx.has(`o:${l[1]}`)) idx.set(`o:${l[1]}`, { h, i })
    })
  )
  return idx
}

/** @param {any} f @param {any} p a position (GitLab's shape; GitHub's are mapped to it) */
export const positionOnFile = (f, p) =>
  !!p && (p.new_path === f.path || (!!f.oldPath && p.old_path === f.oldPath) || (p.old_path === f.path && f.status === 'deleted'))

/**
 * Threads and drafts of one file, placed on diff lines when their position's line is in the diff.
 * @param {any} f @param {any[]} discussions @param {any[]} drafts @param {string} head the model's head SHA
 */
export function placeOnFile(f, discussions, drafts, head) {
  const idx = lineIndex(f)
  /** @type {Map<string, {threads:any[], drafts:any[]}>} */
  const at = new Map()
  /** @type {any[]} */
  const fileThreads = []
  /** @type {any[]} */
  const fileDrafts = []
  const slot = (/** @type {string} */ k) => at.get(k) ?? (at.set(k, { threads: [], drafts: [] }), /** @type {any} */ (at.get(k)))
  const find = (/** @type {any} */ p) =>
    p.new_line != null ? idx.get(`n:${p.new_line}`) : p.old_line != null ? idx.get(`o:${p.old_line}`) : undefined
  for (const d of discussions) {
    if (!positionOnFile(f, d.position)) continue
    // GitHub says itself whether a thread is outdated; GitLab: written on another head
    const outdated = typeof d.outdated === 'boolean' ? d.outdated : !!d.position.head_sha && d.position.head_sha !== head
    const hit = d.position.position_type === 'file' ? undefined : find(d.position)
    const item = { ...d, outdated }
    if (hit) slot(`${hit.h}:${hit.i}`).threads.push(item)
    else fileThreads.push(item)
  }
  for (const d of drafts) {
    if (!positionOnFile(f, d.position)) continue
    const hit = d.position.position_type === 'file' ? undefined : find(d.position)
    if (hit) slot(`${hit.h}:${hit.i}`).drafts.push(d)
    else fileDrafts.push(d)
  }
  return { at, fileThreads, fileDrafts }
}

/** Open / resolved thread counts per file path (by new or old path). @param {any[]} files @param {any[]} discussions */
export function threadCounts(files, discussions) {
  /** @type {Map<string, {open:number, resolved:number}>} */
  const out = new Map()
  for (const f of files) {
    let open = 0
    let resolved = 0
    for (const d of discussions) {
      if (!positionOnFile(f, d.position)) continue
      if (d.resolved) resolved++
      else open++
    }
    if (open || resolved) out.set(f.id, { open, resolved })
  }
  return out
}

// ---------- risk ----------
export const RISK_RANK = /** @type {Record<string, number>} */ ({ high: 0, medium: 1, low: 2 })

/** Lines named by one reason → runs [start, end]: lines within `gap` of each other join one run. @param {number[]} lines */
export function linesToRuns(lines, gap = 3) {
  const ns = [...new Set((lines ?? []).filter((n) => Number.isInteger(n) && n > 0))].sort((a, b) => a - b)
  /** @type {[number, number][]} */
  const runs = []
  for (const n of ns) {
    const last = runs[runs.length - 1]
    if (last && n - last[1] <= gap) last[1] = n
    else runs.push([n, n])
  }
  return runs
}
const wordsOf = (/** @type {string} */ t) =>
  new Set(
    String(t ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9_ ]+/g, ' ')
      .split(/\s+/)
      .filter((w) => w.length > 2)
  )
/** Near-identical texts (most words shared). @param {string} a @param {string} b */
export function similarText(a, b, threshold = 0.7) {
  const A = wordsOf(a)
  const B = wordsOf(b)
  if (!A.size || !B.size) return String(a).trim().toLowerCase() === String(b).trim().toLowerCase()
  let both = 0
  for (const w of A) if (B.has(w)) both++
  return both / (A.size + B.size - both) >= threshold
}

/**
 * A risk result in the current shape: every file has `findings` { severity, title, risk, why, check,
 * confidence, kind, side, runs }. Older results (prompt 1-2: `reasons` with a text and line numbers)
 * are converted; identical or near-identical findings of a file merge into one. @param {any} result
 */
export function normalizeRisk(result) {
  if (!result) return result
  const files = (result.files ?? []).map((/** @type {any} */ fr) => {
    /** @type {any[]} */
    let list
    if (Array.isArray(fr.findings))
      list = fr.findings.map((/** @type {any} */ x) => ({
        ...x,
        side: x.lines?.side === 'old' ? 'old' : 'new',
        runs: x.lines ? [[x.lines.start, Math.max(x.lines.start, x.lines.end)]] : []
      }))
    else
      list = (fr.reasons ?? []).map((/** @type {any} */ r) => {
        const text = String(r.text ?? '')
        const first = text.split(/(?<=[.;])\s+/)[0] ?? text
        return {
          severity: fr.risk,
          title: first
            .split(/\s+/)
            .slice(0, 8)
            .join(' ')
            .replace(/[.;,:]$/, ''),
          risk: text,
          why: '',
          check: '',
          confidence: 'medium',
          kind: r.kind,
          side: r.side === 'old' ? 'old' : 'new',
          runs: linesToRuns(r.lines),
          converted: true
        }
      })
    /** @type {any[]} */
    const merged = []
    for (const x of list) {
      const same = merged.find((o) => o.side === x.side && similarText(`${o.title} ${o.risk}`, `${x.title} ${x.risk}`))
      if (!same) merged.push({ ...x, runs: [...x.runs] })
      else {
        if (RISK_RANK[x.severity] < RISK_RANK[same.severity]) same.severity = x.severity
        same.runs = linesToRuns(
          same.runs
            .concat(x.runs)
            .flatMap((/** @type {[number, number]} */ [a, b]) => Array.from({ length: Math.min(b - a + 1, 400) }, (_, i) => a + i)),
          3
        )
      }
    }
    merged.sort((a, b) => RISK_RANK[a.severity] - RISK_RANK[b.severity])
    return { ...fr, findings: merged }
  })
  return { ...result, files }
}

/** path → file risk (normalised). @param {any} result */
export function riskByPath(result) {
  /** @type {Map<string, any>} */
  const out = new Map()
  for (const f of normalizeRisk(result)?.files ?? []) out.set(f.path, f)
  return out
}

/**
 * Where each finding of a file sits in its diff: the diff lines of each run (`keys` h:i), the anchor
 * (the last diff line of its first run that is in the diff), the other runs as "also lines".
 * @param {any} f a model file @param {any} fr a normalised file risk
 */
export function placeFindings(f, fr) {
  if (!fr) return []
  const idx = lineIndex(f)
  return fr.findings.map((/** @type {any} */ x, /** @type {number} */ k) => {
    const pre = x.side === 'old' ? 'o' : 'n'
    /** @type {{start:number,end:number,at:{h:number,i:number}[]}[]} */
    const runs = x.runs.map((/** @type {[number, number]} */ [a, b]) => {
      const at = []
      for (let n = a; n <= b && n - a < 400; n++) {
        const hit = idx.get(`${pre}:${n}`)
        if (hit) at.push(hit)
      }
      return { start: a, end: b, at }
    })
    const inDiff = runs.filter((r) => r.at.length)
    const main = inDiff[0] ?? null
    const anchor = main ? main.at[main.at.length - 1] : null
    // a comment range must stay in one hunk: the first run's lines in the anchor's hunk
    const sameHunk = main ? main.at.filter((p) => p.h === anchor?.h) : []
    return {
      k,
      finding: x,
      keys: new Set(runs.flatMap((r) => r.at.map((p) => `${p.h}:${p.i}`))),
      anchor,
      range: main ? { start: main.start, end: main.end } : null,
      commentRange: sameHunk.length ? { a: sameHunk[0], b: sameHunk[sameHunk.length - 1] } : null,
      also: runs.filter((r) => r !== main).map((r) => ({ start: r.start, end: r.end, at: r.at[0] ?? null })),
      side: x.side
    }
  })
}
/** "lines 52–55" / "line 52" / "old lines 3–4". @param {{start:number,end:number}|null} r @param {string} side */
export const linesLabel = (r, side) =>
  !r ? 'whole file' : `${side === 'old' ? 'old ' : ''}line${r.start === r.end ? '' : 's'} ${r.start}${r.start === r.end ? '' : `–${r.end}`}`

/** The box of one finding (shown once, after the last line of its range). @param {any} p a placeFindings entry */
export function findingHtml(p) {
  const x = p.finding
  const also = p.also.length
    ? ` <span class="hint">also ${p.also.map((/** @type {any} */ a) => (a.at ? `<a data-goto-line="${a.at.h}:${a.at.i}">${linesLabel(a, x.side).replace(/^(old )?lines? /, '')}</a>` : linesLabel(a, x.side).replace(/^(old )?lines? /, ''))).join(', ')}</span>`
    : ''
  const row = (/** @type {string} */ label, /** @type {string} */ text) =>
    text ? `<div class="fd-row"><span class="fd-label">${label}</span> ${esc(text)}</div>` : ''
  return `<div class="finding risk-${x.severity}" data-finding="${p.k}">
<div class="fd-head"><span class="risk-pill risk-${x.severity}">${x.severity}</span> <b class="fd-title">${esc(x.title)}</b> <span class="hint fd-lines">${linesLabel(p.range, x.side)}</span>${also}<span class="grow"></span><span class="fd-conf conf-${x.confidence}" title="How sure the model is">${esc(x.confidence)} confidence</span><button class="small" data-risk-comment="${p.k}">Make comment</button></div>
${x.converted ? row('Risk', x.risk) : row('Risk', x.risk) + row('Why', x.why) + row('Check', x.check)}
</div>`
}

/** Files to show when "only high / medium" is on. @param {any} n @param {Map<string, any>} risks @param {boolean} only */
export const riskVisible = (n, risks, only) => !only || (n.status !== 'unchanged' && ['high', 'medium'].includes(risks.get(n.path)?.risk))

/** The left panel's list, most risky first. @param {any} m prepared model @param {any} result */
export function riskListHtml(m, result) {
  if (!result) return ''
  result = normalizeRisk(result)
  const byPath = new Map(m.files.map((/** @type {any} */ f) => [f.path, f]))
  const rows = [...result.files].sort((a, b) => RISK_RANK[a.risk] - RISK_RANK[b.risk] || a.path.localeCompare(b.path))
  const counts = { high: 0, medium: 0, low: 0 }
  for (const r of rows) counts[/** @type {'high'|'medium'|'low'} */ (r.risk)]++
  let h = `<div class="risk-counts"><span class="risk-pill risk-high">${counts.high} high</span> <span class="risk-pill risk-medium">${counts.medium} medium</span> <span class="risk-pill risk-low">${counts.low} low</span></div>`
  h += `<ol class="risk-list">${rows
    .map((r) => {
      const f = /** @type {any} */ (byPath.get(r.path))
      return `<li data-id="${esc(f?.id ?? '')}" class="risk-${r.risk}" title="${esc(r.path)}"><span class="risk-pill risk-${r.risk}">${r.risk}</span> <b>${esc(r.path.split('/').pop())}</b> <span class="hint">${esc(m.catLabel?.[f?.category] ?? f?.category ?? '')}</span><ul>${(r.findings ?? []).map((/** @type {any} */ x) => `<li><span class="risk-pill risk-${x.severity}">${x.severity[0].toUpperCase()}</span> <b>${esc(x.title)}</b>${x.runs?.length ? ` <span class="hint">${linesLabel({ start: x.runs[0][0], end: x.runs[0][1] }, x.side)}</span>` : ''}<div class="hint">${esc(x.risk)}</div></li>`).join('')}</ul></li>`
    })
    .join('')}</ol>`
  if (result.skipped?.length)
    h += `<details class="skipped"><summary>${result.skipped.length} file${result.skipped.length > 1 ? 's' : ''} not analysed</summary><ul>${result.skipped.map((/** @type {any} */ s) => `<li><code>${esc(s.path)}</code> <span class="hint">${esc(s.why)}</span></li>`).join('')}</ul></details>`
  if (result.failed?.length)
    h += `<div class="note err-note">${result.failed.length} part${result.failed.length > 1 ? 's' : ''} failed (${esc(result.failed[0].error)}); ${result.failed.reduce((/** @type {number} */ n, /** @type {any} */ x) => n + x.files.length, 0)} files have no rating. Re-run to try again.</div>`
  return h
}

// ---------- sticky selection in the map ----------
/**
 * The map's selection after an event. A click on a node selects it; a click on the background
 * (not the end of a drag) or Escape clears it; drags, zoom and hovers keep it.
 * @param {string|null} sel
 * @param {{type:'node', id:string}|{type:'background', moved?:boolean}|{type:'escape'}|{type:'drag'}|{type:'zoom'}|{type:'hover', id:string|null}} ev
 */
export function nextSelection(sel, ev) {
  if (ev.type === 'node') return ev.id
  if (ev.type === 'background') return ev.moved ? sel : null
  if (ev.type === 'escape') return null
  return sel
}

/**
 * What to emphasise for the active node (the hovered one, else the selected one): it, its edges
 * and the nodes at their other ends. A node hidden in a collapsed group is shown by that group's box.
 * @param {any} layout computeLayout(...) @param {{ends:string[]}[]} edges edgePaths(...) @param {string|null} id
 */
export function focusSet(layout, edges, id) {
  /** @type {Set<string>} */
  const nodes = new Set()
  /** @type {Set<number>} */
  const edgeIdx = new Set()
  /** @type {Set<string>} */
  const boxes = new Set()
  if (!id) return { nodes, edgeIdx, boxes, active: null }
  const mark = (/** @type {string} */ n) => {
    if (layout.pos.has(n)) nodes.add(n)
    else {
      const a = layout.anchors.get(n)
      if (a) boxes.add(a.id)
    }
  }
  mark(id)
  edges.forEach((e, k) => {
    if (!e.ends.includes(id)) return
    edgeIdx.add(k)
    for (const n of e.ends) mark(n)
  })
  return { nodes, edgeIdx, boxes, active: id }
}

// ---------- Markdown (the GitLab / GitHub-flavoured basics), escaped first ----------
/** @param {string} s */
function inline(s) {
  return s
    .replace(/`([^`]+)`/g, (_, c) => `<code>${c}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a data-href="$2" title="$2">$1</a>')
    .replace(/(^|\s)@([A-Za-z0-9_.-]+)/g, '$1<span class="mention">@$2</span>')
}
/** @param {string} text */
export function md(text) {
  const lines = esc(text ?? '').split('\n')
  let h = ''
  let i = 0
  while (i < lines.length) {
    const l = lines[i]
    const fence = /^```\s*([\w-]*)/.exec(l)
    if (fence) {
      const body = []
      i++
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++])
      i++
      const kind = fence[1].startsWith('suggestion') ? ' class="suggestion" title="Suggested change"' : ''
      h += `<pre${kind}><code>${body.join('\n')}</code></pre>`
      continue
    }
    if (/^\s*[-*] /.test(l)) {
      const items = []
      while (i < lines.length && /^\s*[-*] /.test(lines[i]))
        items.push(lines[i++].replace(/^\s*[-*] (\[[ x]\] )?/, (_, box) => (box ? (box.includes('x') ? '☑ ' : '☐ ') : '')))
      h += `<ul>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</ul>`
      continue
    }
    if (/^\s*\d+\. /.test(l)) {
      const items = []
      while (i < lines.length && /^\s*\d+\. /.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+\. /, ''))
      h += `<ol>${items.map((x) => `<li>${inline(x)}</li>`).join('')}</ol>`
      continue
    }
    const hd = /^(#{1,4}) (.*)/.exec(l)
    if (hd) {
      h += `<div class="md-h md-h${hd[1].length}">${inline(hd[2])}</div>`
      i++
      continue
    }
    if (/^&gt; ?/.test(l)) {
      const q = []
      while (i < lines.length && /^&gt; ?/.test(lines[i])) q.push(lines[i++].replace(/^&gt; ?/, ''))
      h += `<blockquote>${q.map(inline).join('<br>')}</blockquote>`
      continue
    }
    if (!l.trim()) {
      i++
      continue
    }
    const para = []
    while (i < lines.length && lines[i].trim() && !/^```|^\s*[-*] |^\s*\d+\. |^#{1,4} |^&gt;/.test(lines[i])) para.push(lines[i++])
    h += `<p>${para.map(inline).join('<br>')}</p>`
  }
  return h
}

// ---------- thread / draft HTML ----------
/** @param {string} iso */
const when = (iso) => {
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toISOString().slice(0, 16).replace('T', ' ')
}

/** One thread with reply / resolve buttons (GitHub conversation comments: neither). @param {any} d @param {{drafts?: any[]}} [extra] */
export function threadHtml(d, extra = {}) {
  const replies = (extra.drafts ?? []).filter((x) => x.replyTo === d.id)
  return `<div class="thread ${d.resolved ? 'resolved' : 'open'}" data-thread="${esc(d.id)}">
<div class="th-head">${d.resolvable ? `<span class="badge ${d.resolved ? 'ok' : 'warn'}">${d.resolved ? 'resolved' : 'open'}</span>` : ''}${d.outdated ? ' <span class="badge" title="Written on an older version of the MR">outdated</span>' : ''} <span class="hint">${d.notes.length} comment${d.notes.length > 1 ? 's' : ''}</span><span class="grow"></span>${
    d.resolvable
      ? `<button class="small" data-resolve="${esc(d.id)}" data-to="${d.resolved ? '0' : '1'}">${d.resolved ? 'Reopen' : 'Resolve'}</button>`
      : ''
  }${d.canReply === false ? '' : `<button class="small" data-reply="${esc(d.id)}">Reply</button>`}</div>
${d.notes.map((/** @type {any} */ n) => `<div class="note-item"><div class="note-meta"><b>${esc(n.authorName ?? n.author ?? '?')}</b> <span class="hint">@${esc(n.author ?? '')} · ${esc(when(n.createdAt))}</span></div><div class="md">${md(n.body)}</div></div>`).join('')}
${replies.map((r) => draftHtml(r)).join('')}
</div>`
}

/** A draft note (only its author sees it until the review is submitted). @param {any} d */
export function draftHtml(d) {
  return `<div class="draft" data-draft="${d.id}"><div class="th-head"><span class="badge draft-badge">draft</span>${d.resolveDiscussion ? ' <span class="hint">resolves the thread</span>' : ''}<span class="grow"></span><button class="small" data-edit-draft="${d.id}">Edit</button><button class="small" data-del-draft="${d.id}">Delete</button></div><div class="md">${md(d.note)}</div></div>`
}

/**
 * How to submit, when the host offers more than a plain comment (GitHub: approve, request changes).
 * Comment is preselected; the other two are a deliberate choice. @param {string[]} events
 */
export function submitEventHtml(events) {
  if (!events || events.length < 2) return ''
  const label = /** @type {Record<string,string>} */ ({
    COMMENT: 'Comment: feedback only',
    APPROVE: 'Approve the pull request',
    REQUEST_CHANGES: 'Request changes (needs a general comment)'
  })
  return `<fieldset class="submit-event"><legend>Submit as</legend>${events.map((e) => `<label class="chk"><input type="radio" name="reviewEvent" value="${esc(e)}" ${e === 'COMMENT' ? 'checked' : ''} /> ${esc(label[e] ?? e)}</label>`).join('')}</fieldset>`
}

/**
 * The comment box. `target` says where the comment goes (shown above the text).
 * @param {{label:string, text?:string, editing?:boolean, reply?:boolean, error?:string, warning?:string, busy?:boolean}} o
 */
export function composerHtml(o) {
  return `<div class="composer" data-composer>
<div class="cm-head"><b>${esc(o.label)}</b><span class="grow"></span><span class="cm-tabs"><button class="small sel" data-cm-tab="write">Write</button><button class="small" data-cm-tab="preview">Preview</button></span></div>
<textarea data-cm-text rows="4" placeholder="Comment (Markdown). Saved as a draft: only you see it until you submit the review.">${esc(o.text ?? '')}</textarea>
<div class="md cm-preview" data-cm-preview hidden></div>
${o.error ? `<div class="cm-err">${esc(o.error)}</div>` : ''}${o.warning ? `<div class="cm-warn">${esc(o.warning)}</div>` : ''}
<div class="cm-actions">${o.reply ? '<label class="chk inline"><input type="checkbox" data-cm-resolve /> Resolve the thread when published</label>' : ''}<span class="grow"></span><button data-cm-cancel>Cancel</button><button class="primary" data-cm-save ${o.busy ? 'disabled' : ''}>${o.editing ? 'Save draft' : 'Add to review'}</button></div>
</div>`
}
