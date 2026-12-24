// @ts-check
// Pure view logic for the review features: side-by-side rows, word highlights, where GitLab threads,
// drafts and risk reasons sit in a diff, the sticky map selection, and a small safe Markdown
// renderer. No DOM, no Orca: tested in Node.

/** @param {unknown} text */
const escapeHtml = (text) =>
  String(text ?? '').replace(
    /[&<>"']/g,
    (char) => /** @type {Record<string,string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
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
  let previous = null
  for (const [i, line] of entries) {
    if (previous !== null && i !== previous + 1) {
      flush()
      out.push({ gap: true })
      lastSign = null
    }
    previous = i
    const sign = line[0]
    if (sign === '-') {
      if (adds.length) flush()
      dels.push(i)
    } else if (sign === '+') adds.push(i)
    else if (sign === '\\' && lastSign === '-') dels.push(i)
    else if (sign === '\\' && lastSign === '+') adds.push(i)
    else {
      flush()
      out.push({ l: i, r: i })
    }
    if (sign !== '\\') lastSign = sign
  }
  flush()
  return out
}

/** Removed line index → the added line it pairs with (and back), for word highlights in both views.
 * @param {any[][]} lines */
export function pairChanged(lines) {
  /** @type {Map<number, number>} */
  const pair = new Map()
  for (const row of splitRows(lines.map((line, i) => [i, line]))) {
    if ('gap' in row) continue
    if (row.l !== null && row.r !== null && row.l !== row.r && lines[row.l][0] === '-' && lines[row.r][0] === '+') {
      pair.set(row.l, row.r)
      pair.set(row.r, row.l)
    }
  }
  return pair
}

/** @param {string} text */
const tokens = (text) => text.match(/[A-Za-z0-9_$]+|\s+|[^A-Za-z0-9_$\s]/g) ?? []

/**
 * Word-level changes between an old and a new line: tokens on each side with `ch` set when not in
 * their longest common subsequence. null when the lines are too long or too different to help.
 * @param {string} oldText @param {string} newText
 * @returns {{a:{t:string,ch:boolean}[], b:{t:string,ch:boolean}[]}|null}
 */
export function wordDiff(oldText, newText) {
  const oldTokens = tokens(oldText)
  const newTokens = tokens(newText)
  if (!oldTokens.length || !newTokens.length || oldTokens.length * newTokens.length > 160_000) return null
  const oldCount = oldTokens.length
  const newCount = newTokens.length
  // LCS lengths, suffix form
  const lcsTable = Array.from({ length: oldCount + 1 }, () => new Uint16Array(newCount + 1))
  for (let i = oldCount - 1; i >= 0; i--)
    for (let j = newCount - 1; j >= 0; j--)
      lcsTable[i][j] = oldTokens[i] === newTokens[j] ? lcsTable[i + 1][j + 1] + 1 : Math.max(lcsTable[i + 1][j], lcsTable[i][j + 1])
  const keptOld = new Array(oldCount).fill(false)
  const keptNew = new Array(newCount).fill(false)
  let i = 0
  let j = 0
  while (i < oldCount && j < newCount) {
    if (oldTokens[i] === newTokens[j]) {
      keptOld[i++] = true
      keptNew[j++] = true
    } else if (lcsTable[i + 1][j] >= lcsTable[i][j + 1]) i++
    else j++
  }
  const same = oldTokens.filter((token, index) => keptOld[index] && /\S/.test(token)).length
  const words = Math.max(oldTokens.filter((token) => /\S/.test(token)).length, newTokens.filter((token) => /\S/.test(token)).length)
  if (!words || same / words < 0.3) return null
  return {
    a: oldTokens.map((token, index) => ({ t: token, ch: !keptOld[index] })),
    b: newTokens.map((t, index) => ({ t, ch: !keptNew[index] }))
  }
}

/** HTML of one side of a word diff: changed runs in <mark>. @param {{t:string,ch:boolean}[]} toks */
export function wordHtml(toks) {
  let html = ''
  let open = false
  for (const token of toks) {
    const changed = token.ch && /\S/.test(token.t)
    if (changed && !open) {
      html += '<mark class="wd">'
      open = true
    } else if (!changed && open && /\S/.test(token.t)) {
      html += '</mark>'
      open = false
    }
    html += escapeHtml(token.t)
  }
  return open ? html + '</mark>' : html
}

// ---------- where things sit in a diff ----------
/** `n:<new line>` / `o:<old line>` → {h, i}. Context lines are on both sides.
 * @param {any} file */
export function lineIndex(file) {
  /** @type {Map<string, {h:number,i:number}>} */
  const byLine = new Map()
  ;(file.hunks || []).forEach((/** @type {any} */ hunk, /** @type {number} */ hunkIndex) =>
    hunk.lines.forEach((/** @type {any[]} */ line, /** @type {number} */ i) => {
      if (line[0] === '+' || line[0] === ' ') byLine.set(`n:${line[2]}`, { h: hunkIndex, i })
      if (line[0] === '-' || line[0] === ' ') if (!byLine.has(`o:${line[1]}`)) byLine.set(`o:${line[1]}`, { h: hunkIndex, i })
    })
  )
  return byLine
}

/** @param {any} file @param {any} position a position (GitLab's shape; GitHub's are mapped to it) */
export const positionOnFile = (file, position) =>
  !!position &&
  (position.new_path === file.path ||
    (!!file.oldPath && position.old_path === file.oldPath) ||
    (position.old_path === file.path && file.status === 'deleted'))

/**
 * Threads and drafts of one file, placed on diff lines when their position's line is in the diff.
 * @param {any} file @param {any[]} discussions @param {any[]} drafts @param {string} head the model's head SHA
 */
export function placeOnFile(file, discussions, drafts, head) {
  const byLine = lineIndex(file)
  /** @type {Map<string, {threads:any[], drafts:any[]}>} */
  const at = new Map()
  /** @type {any[]} */
  const fileThreads = []
  /** @type {any[]} */
  const fileDrafts = []
  const slot = (/** @type {string} */ key) => at.get(key) ?? (at.set(key, { threads: [], drafts: [] }), /** @type {any} */ (at.get(key)))
  const find = (/** @type {any} */ position) =>
    position.new_line != null
      ? byLine.get(`n:${position.new_line}`)
      : position.old_line != null
        ? byLine.get(`o:${position.old_line}`)
        : undefined
  for (const discussion of discussions) {
    if (!positionOnFile(file, discussion.position)) continue
    // GitHub says itself whether a thread is outdated; GitLab: written on another head
    const outdated =
      typeof discussion.outdated === 'boolean'
        ? discussion.outdated
        : !!discussion.position.head_sha && discussion.position.head_sha !== head
    const hit = discussion.position.position_type === 'file' ? undefined : find(discussion.position)
    const item = { ...discussion, outdated }
    if (hit) slot(`${hit.h}:${hit.i}`).threads.push(item)
    else fileThreads.push(item)
  }
  for (const draft of drafts) {
    if (!positionOnFile(file, draft.position)) continue
    const hit = draft.position.position_type === 'file' ? undefined : find(draft.position)
    if (hit) slot(`${hit.h}:${hit.i}`).drafts.push(draft)
    else fileDrafts.push(draft)
  }
  return { at, fileThreads, fileDrafts }
}

/** Open / resolved thread counts per file path (by new or old path). @param {any[]} files @param {any[]} discussions */
export function threadCounts(files, discussions) {
  /** @type {Map<string, {open:number, resolved:number}>} */
  const out = new Map()
  for (const file of files) {
    let open = 0
    let resolved = 0
    for (const discussion of discussions) {
      if (!positionOnFile(file, discussion.position)) continue
      if (discussion.resolved) resolved++
      else open++
    }
    if (open || resolved) out.set(file.id, { open, resolved })
  }
  return out
}

// ---------- risk ----------
export const RISK_RANK = /** @type {Record<string, number>} */ ({ high: 0, medium: 1, low: 2 })

/** Lines named by one reason → runs [start, end]: lines within `gap` of each other join one run. @param {number[]} lines */
export function linesToRuns(lines, gap = 3) {
  const lineNumbers = [...new Set((lines ?? []).filter((line) => Number.isInteger(line) && line > 0))].sort((left, right) => left - right)
  /** @type {[number, number][]} */
  const runs = []
  for (const line of lineNumbers) {
    const last = runs[runs.length - 1]
    if (last && line - last[1] <= gap) last[1] = line
    else runs.push([line, line])
  }
  return runs
}
const wordsOf = (/** @type {string} */ text) =>
  new Set(
    String(text ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9_ ]+/g, ' ')
      .split(/\s+/)
      .filter((word) => word.length > 2)
  )
/** Near-identical texts (most words shared). @param {string} left @param {string} right */
export function similarText(left, right, threshold = 0.7) {
  const leftWords = wordsOf(left)
  const rightWords = wordsOf(right)
  if (!leftWords.size || !rightWords.size) return String(left).trim().toLowerCase() === String(right).trim().toLowerCase()
  let both = 0
  for (const word of leftWords) if (rightWords.has(word)) both++
  return both / (leftWords.size + rightWords.size - both) >= threshold
}

/**
 * A risk result in the current shape: every file has `findings` { severity, title, risk, why, check,
 * confidence, kind, side, runs }. Older results (prompt 1-2: `reasons` with a text and line numbers)
 * are converted; identical or near-identical findings of a file merge into one. @param {any} result
 */
export function normalizeRisk(result) {
  if (!result) return result
  const files = (result.files ?? []).map((/** @type {any} */ fileRisk) => {
    /** @type {any[]} */
    let list
    if (Array.isArray(fileRisk.findings))
      list = fileRisk.findings.map((/** @type {any} */ finding) => ({
        ...finding,
        side: finding.lines?.side === 'old' ? 'old' : 'new',
        runs: finding.lines ? [[finding.lines.start, Math.max(finding.lines.start, finding.lines.end)]] : []
      }))
    else
      list = (fileRisk.reasons ?? []).map((/** @type {any} */ reason) => {
        const text = String(reason.text ?? '')
        const first = text.split(/(?<=[.;])\s+/)[0] ?? text
        return {
          severity: fileRisk.risk,
          title: first
            .split(/\s+/)
            .slice(0, 8)
            .join(' ')
            .replace(/[.;,:]$/, ''),
          risk: text,
          why: '',
          check: '',
          confidence: 'medium',
          kind: reason.kind,
          side: reason.side === 'old' ? 'old' : 'new',
          runs: linesToRuns(reason.lines),
          converted: true
        }
      })
    /** @type {any[]} */
    const merged = []
    for (const finding of list) {
      const same = merged.find(
        (kept) => kept.side === finding.side && similarText(`${kept.title} ${kept.risk}`, `${finding.title} ${finding.risk}`)
      )
      if (!same) merged.push({ ...finding, runs: [...finding.runs] })
      else {
        if (RISK_RANK[finding.severity] < RISK_RANK[same.severity]) same.severity = finding.severity
        same.runs = linesToRuns(
          same.runs
            .concat(finding.runs)
            .flatMap((/** @type {[number, number]} */ [start, end]) =>
              Array.from({ length: Math.min(end - start + 1, 400) }, (_, i) => start + i)
            ),
          3
        )
      }
    }
    merged.sort((left, right) => RISK_RANK[left.severity] - RISK_RANK[right.severity])
    return { ...fileRisk, findings: merged }
  })
  return { ...result, files }
}

/** path → file risk (normalised). @param {any} result */
export function riskByPath(result) {
  /** @type {Map<string, any>} */
  const out = new Map()
  for (const fileRisk of normalizeRisk(result)?.files ?? []) out.set(fileRisk.path, fileRisk)
  return out
}

/**
 * Where each finding of a file sits in its diff: the diff lines of each run (`keys` h:i), the anchor
 * (the last diff line of its first run that is in the diff), the other runs as "also lines".
 * @param {any} file a model file @param {any} fileRisk a normalised file risk
 */
export function placeFindings(file, fileRisk) {
  if (!fileRisk) return []
  const byLine = lineIndex(file)
  return fileRisk.findings.map((/** @type {any} */ finding, /** @type {number} */ findingIndex) => {
    const pre = finding.side === 'old' ? 'o' : 'n'
    /** @type {{start:number,end:number,at:{h:number,i:number}[]}[]} */
    const runs = finding.runs.map((/** @type {[number, number]} */ [start, end]) => {
      const at = []
      for (let line = start; line <= end && line - start < 400; line++) {
        const hit = byLine.get(`${pre}:${line}`)
        if (hit) at.push(hit)
      }
      return { start: start, end: end, at }
    })
    const inDiff = runs.filter((run) => run.at.length)
    const main = inDiff[0] ?? null
    const anchor = main ? main.at[main.at.length - 1] : null
    // a comment range must stay in one hunk: the first run's lines in the anchor's hunk
    const sameHunk = main ? main.at.filter((place) => place.h === anchor?.h) : []
    return {
      k: findingIndex,
      finding: finding,
      keys: new Set(runs.flatMap((run) => run.at.map((place) => `${place.h}:${place.i}`))),
      anchor,
      range: main ? { start: main.start, end: main.end } : null,
      commentRange: sameHunk.length ? { a: sameHunk[0], b: sameHunk[sameHunk.length - 1] } : null,
      also: runs.filter((run) => run !== main).map((run) => ({ start: run.start, end: run.end, at: run.at[0] ?? null })),
      side: finding.side
    }
  })
}
/** "lines 52–55" / "line 52" / "old lines 3–4". @param {{start:number,end:number}|null} range @param {string} side */
export const linesLabel = (range, side) =>
  !range
    ? 'whole file'
    : `${side === 'old' ? 'old ' : ''}line${range.start === range.end ? '' : 's'} ${range.start}${range.start === range.end ? '' : `–${range.end}`}`

/** The box of one finding (shown once, after the last line of its range). @param {any} placed a placeFindings entry */
export function findingHtml(placed) {
  const finding = placed.finding
  const also = placed.also.length
    ? ` <span class="hint">also ${placed.also.map((/** @type {any} */ other) => (other.at ? `<a data-goto-line="${other.at.h}:${other.at.i}">${linesLabel(other, finding.side).replace(/^(old )?lines? /, '')}</a>` : linesLabel(other, finding.side).replace(/^(old )?lines? /, ''))).join(', ')}</span>`
    : ''
  const row = (/** @type {string} */ label, /** @type {string} */ text) =>
    text ? `<div class="fd-row"><span class="fd-label">${label}</span> ${escapeHtml(text)}</div>` : ''
  return `<div class="finding risk-${finding.severity}" data-finding="${placed.k}">
<div class="fd-head"><span class="risk-pill risk-${finding.severity}">${finding.severity}</span> <b class="fd-title">${escapeHtml(finding.title)}</b> <span class="hint fd-lines">${linesLabel(placed.range, finding.side)}</span>${also}<span class="grow"></span><span class="fd-conf conf-${finding.confidence}" title="How sure the model is">${escapeHtml(finding.confidence)} confidence</span><button class="small" data-risk-comment="${placed.k}">Make comment</button></div>
${finding.converted ? row('Risk', finding.risk) : row('Risk', finding.risk) + row('Why', finding.why) + row('Check', finding.check)}
</div>`
}

/** Files to show when "only high / medium" is on. @param {any} node @param {Map<string, any>} risks @param {boolean} only */
export const riskVisible = (node, risks, only) =>
  !only || (node.status !== 'unchanged' && ['high', 'medium'].includes(risks.get(node.path)?.risk))

/** The left panel's list, most risky first. @param {any} model prepared model @param {any} result */
export function riskListHtml(model, result) {
  if (!result) return ''
  result = normalizeRisk(result)
  const byPath = new Map(model.files.map((/** @type {any} */ file) => [file.path, file]))
  const rows = [...result.files].sort((left, right) => RISK_RANK[left.risk] - RISK_RANK[right.risk] || left.path.localeCompare(right.path))
  const counts = { high: 0, medium: 0, low: 0 }
  for (const row of rows) counts[/** @type {'high'|'medium'|'low'} */ (row.risk)]++
  let html = `<div class="risk-counts"><span class="risk-pill risk-high">${counts.high} high</span> <span class="risk-pill risk-medium">${counts.medium} medium</span> <span class="risk-pill risk-low">${counts.low} low</span></div>`
  html += `<ol class="risk-list">${rows
    .map((row) => {
      const file = /** @type {any} */ (byPath.get(row.path))
      return `<li data-id="${escapeHtml(file?.id ?? '')}" class="risk-${row.risk}" title="${escapeHtml(row.path)}"><span class="risk-pill risk-${row.risk}">${row.risk}</span> <b>${escapeHtml(row.path.split('/').pop())}</b> <span class="hint">${escapeHtml(model.catLabel?.[file?.category] ?? file?.category ?? '')}</span><ul>${(row.findings ?? []).map((/** @type {any} */ finding) => `<li><span class="risk-pill risk-${finding.severity}">${finding.severity[0].toUpperCase()}</span> <b>${escapeHtml(finding.title)}</b>${finding.runs?.length ? ` <span class="hint">${linesLabel({ start: finding.runs[0][0], end: finding.runs[0][1] }, finding.side)}</span>` : ''}<div class="hint">${escapeHtml(finding.risk)}</div></li>`).join('')}</ul></li>`
    })
    .join('')}</ol>`
  if (result.skipped?.length)
    html += `<details class="skipped"><summary>${result.skipped.length} file${result.skipped.length > 1 ? 's' : ''} not analysed</summary><ul>${result.skipped.map((/** @type {any} */ skipped) => `<li><code>${escapeHtml(skipped.path)}</code> <span class="hint">${escapeHtml(skipped.why)}</span></li>`).join('')}</ul></details>`
  if (result.failed?.length)
    html += `<div class="note err-note">${result.failed.length} part${result.failed.length > 1 ? 's' : ''} failed (${escapeHtml(result.failed[0].error)}); ${result.failed.reduce((/** @type {number} */ failure, /** @type {any} */ part) => failure + part.files.length, 0)} files have no rating. Re-run to try again.</div>`
  return html
}

// ---------- sticky selection in the map ----------
/**
 * The map's selection after an event. A click on a node selects it; a click on the background
 * (not the end of a drag) or Escape clears it; drags, zoom and hovers keep it.
 * @param {string|null} selection
 * @param {{type:'node', id:string}|{type:'background', moved?:boolean}|{type:'escape'}|{type:'drag'}|{type:'zoom'}|{type:'hover', id:string|null}} event
 */
export function nextSelection(selection, event) {
  if (event.type === 'node') return event.id
  if (event.type === 'background') return event.moved ? selection : null
  if (event.type === 'escape') return null
  return selection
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
  const mark = (/** @type {string} */ nodeId) => {
    if (layout.pos.has(nodeId)) nodes.add(nodeId)
    else {
      const anchor = layout.anchors.get(nodeId)
      if (anchor) boxes.add(anchor.id)
    }
  }
  mark(id)
  edges.forEach((edge, edgeIndex) => {
    if (!edge.ends.includes(id)) return
    edgeIdx.add(edgeIndex)
    for (const nodeId of edge.ends) mark(nodeId)
  })
  return { nodes, edgeIdx, boxes, active: id }
}

// ---------- Markdown (the GitLab / GitHub-flavoured basics), escaped first ----------
/** @param {string} text */
function inlineMarkdown(text) {
  return text
    .replace(/`([^`]+)`/g, (_, code) => `<code>${code}</code>`)
    .replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>')
    .replace(/(^|[^*\w])\*([^*\s][^*]*)\*/g, '$1<i>$2</i>')
    .replace(/~~([^~]+)~~/g, '<s>$1</s>')
    .replace(/\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g, '<a data-href="$2" title="$2">$1</a>')
    .replace(/(^|\s)@([A-Za-z0-9_.-]+)/g, '$1<span class="mention">@$2</span>')
}
/** @param {string} text */
export function markdownHtml(text) {
  const lines = escapeHtml(text ?? '').split('\n')
  let html = ''
  let i = 0
  while (i < lines.length) {
    const line = lines[i]
    const fence = /^```\s*([\w-]*)/.exec(line)
    if (fence) {
      const body = []
      i++
      while (i < lines.length && !/^```/.test(lines[i])) body.push(lines[i++])
      i++
      const kind = fence[1].startsWith('suggestion') ? ' class="suggestion" title="Suggested change"' : ''
      html += `<pre${kind}><code>${body.join('\n')}</code></pre>`
      continue
    }
    if (/^\s*[-*] /.test(line)) {
      const items = []
      while (i < lines.length && /^\s*[-*] /.test(lines[i]))
        items.push(lines[i++].replace(/^\s*[-*] (\[[ x]\] )?/, (_, box) => (box ? (box.includes('x') ? '☑ ' : '☐ ') : '')))
      html += `<ul>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join('')}</ul>`
      continue
    }
    if (/^\s*\d+\. /.test(line)) {
      const items = []
      while (i < lines.length && /^\s*\d+\. /.test(lines[i])) items.push(lines[i++].replace(/^\s*\d+\. /, ''))
      html += `<ol>${items.map((item) => `<li>${inlineMarkdown(item)}</li>`).join('')}</ol>`
      continue
    }
    const match = /^(#{1,4}) (.*)/.exec(line)
    if (match) {
      html += `<div class="md-h md-h${match[1].length}">${inlineMarkdown(match[2])}</div>`
      i++
      continue
    }
    if (/^&gt; ?/.test(line)) {
      const quoted = []
      while (i < lines.length && /^&gt; ?/.test(lines[i])) quoted.push(lines[i++].replace(/^&gt; ?/, ''))
      html += `<blockquote>${quoted.map(inlineMarkdown).join('<br>')}</blockquote>`
      continue
    }
    if (!line.trim()) {
      i++
      continue
    }
    const para = []
    while (i < lines.length && lines[i].trim() && !/^```|^\s*[-*] |^\s*\d+\. |^#{1,4} |^&gt;/.test(lines[i])) para.push(lines[i++])
    html += `<p>${para.map(inlineMarkdown).join('<br>')}</p>`
  }
  return html
}

// ---------- thread / draft HTML ----------
/** @param {string} iso */
const when = (iso) => {
  const date = new Date(iso)
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().slice(0, 16).replace('T', ' ')
}

/** One thread with reply / resolve buttons (GitHub conversation comments: neither). @param {any} discussion @param {{drafts?: any[]}} [extra] */
export function threadHtml(discussion, extra = {}) {
  const replies = (extra.drafts ?? []).filter((draft) => draft.replyTo === discussion.id)
  return `<div class="thread ${discussion.resolved ? 'resolved' : 'open'}" data-thread="${escapeHtml(discussion.id)}">
<div class="th-head">${discussion.resolvable ? `<span class="badge ${discussion.resolved ? 'ok' : 'warn'}">${discussion.resolved ? 'resolved' : 'open'}</span>` : ''}${discussion.outdated ? ' <span class="badge" title="Written on an older version of the MR">outdated</span>' : ''} <span class="hint">${discussion.notes.length} comment${discussion.notes.length > 1 ? 's' : ''}</span><span class="grow"></span>${
    discussion.resolvable
      ? `<button class="small" data-resolve="${escapeHtml(discussion.id)}" data-to="${discussion.resolved ? '0' : '1'}">${discussion.resolved ? 'Reopen' : 'Resolve'}</button>`
      : ''
  }${discussion.canReply === false ? '' : `<button class="small" data-reply="${escapeHtml(discussion.id)}">Reply</button>`}</div>
${discussion.notes.map((/** @type {any} */ note) => `<div class="note-item"><div class="note-meta"><b>${escapeHtml(note.authorName ?? note.author ?? '?')}</b> <span class="hint">@${escapeHtml(note.author ?? '')} · ${escapeHtml(when(note.createdAt))}</span></div><div class="md">${markdownHtml(note.body)}</div></div>`).join('')}
${replies.map((reply) => draftHtml(reply)).join('')}
</div>`
}

/** A draft note (only its author sees it until the review is submitted). @param {any} draft */
export function draftHtml(draft) {
  return `<div class="draft" data-draft="${draft.id}"><div class="th-head"><span class="badge draft-badge">draft</span>${draft.resolveDiscussion ? ' <span class="hint">resolves the thread</span>' : ''}<span class="grow"></span><button class="small" data-edit-draft="${draft.id}">Edit</button><button class="small" data-del-draft="${draft.id}">Delete</button></div><div class="md">${markdownHtml(draft.note)}</div></div>`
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
  return `<fieldset class="submit-event"><legend>Submit as</legend>${events.map((event) => `<label class="chk"><input type="radio" name="reviewEvent" value="${escapeHtml(event)}" ${event === 'COMMENT' ? 'checked' : ''} /> ${escapeHtml(label[event] ?? event)}</label>`).join('')}</fieldset>`
}

/**
 * The comment box. `target` says where the comment goes (shown above the text).
 * @param {{label:string, text?:string, editing?:boolean, reply?:boolean, error?:string, warning?:string, busy?:boolean}} options
 */
export function composerHtml(options) {
  return `<div class="composer" data-composer>
<div class="cm-head"><b>${escapeHtml(options.label)}</b><span class="grow"></span><span class="cm-tabs"><button class="small sel" data-cm-tab="write">Write</button><button class="small" data-cm-tab="preview">Preview</button></span></div>
<textarea data-cm-text rows="4" placeholder="Comment (Markdown). Saved as a draft: only you see it until you submit the review.">${escapeHtml(options.text ?? '')}</textarea>
<div class="md cm-preview" data-cm-preview hidden></div>
${options.error ? `<div class="cm-err">${escapeHtml(options.error)}</div>` : ''}${options.warning ? `<div class="cm-warn">${escapeHtml(options.warning)}</div>` : ''}
<div class="cm-actions">${options.reply ? '<label class="chk inline"><input type="checkbox" data-cm-resolve /> Resolve the thread when published</label>' : ''}<span class="grow"></span><button data-cm-cancel>Cancel</button><button class="primary" data-cm-save ${options.busy ? 'disabled' : ''}>${options.editing ? 'Save draft' : 'Add to review'}</button></div>
</div>`
}
