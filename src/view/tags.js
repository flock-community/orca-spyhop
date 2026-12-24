// @ts-check
// Change kinds in the panel: labels and colours, AI "logic" tags merged from a risk run, where tags
// sit on diff lines, which hunks collapse, the per-tag filter and counts. Pure: tested in Node.
import { lineIndex, normalizeRisk } from './review.js'

/** id → short chip label, name, description. Colours are CSS variables --t-<id>. */
export const TAGS = /** @type {const} */ ([
  ['api', 'API', 'api contract', 'something other code or systems depend on'],
  ['logic', 'LOGIC', 'business logic', 'behaviour: conditions, calculations, value mapping, state'],
  ['formatting', 'FMT', 'formatting', 'whitespace, line breaks, quotes, trailing commas, import order'],
  ['comments', 'DOC', 'comments / docs', 'only comments, JSDoc or documentation'],
  ['rename', 'MOVE', 'rename / move', 'same content, new path'],
  ['tests', 'TEST', 'tests', 'test files'],
  ['config', 'CFG', 'config / build', 'build, CI, lint and project configuration'],
  ['deps', 'DEP', 'dependencies', 'package.json dependencies, lockfiles, catalogs'],
  ['generated', 'GEN', 'generated', 'generated files']
])
export const TAG_IDS = TAGS.map((t) => t[0])
export const TAG_LABEL = Object.fromEntries(TAGS.map((t) => [t[0], t[1]]))
export const TAG_NAME = Object.fromEntries(TAGS.map((t) => [t[0], t[2]]))
/** A block shows one gutter colour: the first of its tags in this order. */
const PRIORITY = ['api', 'logic', 'deps', 'config', 'comments', 'formatting', 'generated', 'rename', 'tests']

/** @param {unknown} s */
const esc = (s) =>
  String(s ?? '').replace(
    /[&<>"']/g,
    (c) => /** @type {Record<string,string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  )

/**
 * The file's tags with the AI's "logic" reasons of a risk run added to the blocks they point at.
 * @param {any} f a model file (with `tags`) @param {any} [fileRisk] the risk result entry for the file
 * @returns {{blocks:{h:number,from:number,to:number,tags:any[]}[], fileTags:any[]}}
 */
export function effectiveTags(f, fileRisk) {
  const base = f?.tags ?? { blocks: [], fileTags: [] }
  const blocks = base.blocks.map((/** @type {any} */ b) => ({ ...b, tags: [...b.tags] }))
  // findings of kind "logic" (older results: reasons) add AI logic tags to the blocks of their lines
  const fr = fileRisk && (fileRisk.findings ? fileRisk : normalizeRisk({ files: [fileRisk] }).files[0])
  if (fr?.findings?.length && blocks.length) {
    const idx = lineIndex(f)
    for (const x of fr.findings) {
      if (x.kind !== 'logic') continue
      const why = x.converted ? x.risk : `${x.title}: ${x.risk}`
      for (const [a, b] of x.runs ?? [])
        for (let n = a; n <= b && n - a < 400; n++) {
          const at = idx.get(`${x.side === 'old' ? 'o' : 'n'}:${n}`)
          const blk = at && blocks.find((/** @type {any} */ q) => q.h === at.h && at.i >= q.from && at.i <= q.to)
          if (blk && !blk.tags.some((/** @type {any} */ t) => t.source === 'ai' && t.why === why))
            blk.tags.push({ tag: 'logic', source: 'ai', why })
        }
    }
  }
  return { blocks, fileTags: base.fileTags }
}

/** @param {{blocks:any[], fileTags:any[]}} e @returns {Set<string>} */
export const tagSet = (e) =>
  new Set([...e.fileTags.map((t) => t.tag), ...e.blocks.flatMap((b) => b.tags.map((/** @type {any} */ t) => t.tag))])
/** Tags of one block, file-level ones included. @param {{fileTags:any[]}} e @param {{tags:any[]}} b */
export const blockTags = (e, b) => [...e.fileTags, ...b.tags]

/** `h:i` → { tags, first } for every line inside a tagged block. @param {{blocks:any[], fileTags:any[]}} e */
export function lineTags(e) {
  /** @type {Map<string, {tags:any[], first:boolean, primary:string}>} */
  const out = new Map()
  for (const b of e.blocks) {
    const tags = blockTags(e, b)
    if (!tags.length) continue
    const ids = new Set(tags.map((t) => t.tag))
    const primary = PRIORITY.find((p) => ids.has(p)) ?? tags[0].tag
    for (let i = b.from; i <= b.to; i++) out.set(`${b.h}:${i}`, { tags, first: i === b.from, primary })
  }
  return out
}

/** Filter rows: the tags plus "untagged" (changes no rule tagged). */
export const FILTER_IDS = [...TAG_IDS, 'untagged']
/** A block is hidden when every one of its tags is hidden (so an API + LOGIC block stays while
 *  API is shown); an untagged block when "untagged" is hidden. @param {any[]} tags @param {Set<string>} hide */
const hiddenBy = (tags, hide) => (tags.length ? tags.every((t) => hide.has(t.tag)) : hide.has('untagged'))
/** The tags of a file for "only", with "untagged" when some change has no tag. @param {{blocks:any[], fileTags:any[]}} e */
export function filterSet(e) {
  const s = tagSet(e)
  if (!s.size || e.blocks.some((b) => !blockTags(e, b).length)) s.add('untagged')
  return s
}
/** The bulk state of a filter: every row shown, every row hidden, or mixed. @param {{only:Set<string>, hide:Set<string>}} tf @param {string[]} [ids] */
export function bulkState(tf, ids = FILTER_IDS) {
  if (!tf.only.size && !tf.hide.size) return 'all'
  if (!tf.only.size && ids.every((i) => tf.hide.has(i))) return 'none'
  return 'mixed'
}

/** Hunks whose every change block is hidden by the tag filter: they collapse in the diff. @param {{blocks:any[], fileTags:any[]}} e @param {Set<string>} hide */
export function collapsedHunks(e, hide) {
  /** @type {Map<number, string[]>} */
  const out = new Map()
  if (!hide.size) return out
  const byH = new Map()
  for (const b of e.blocks) byH.set(b.h, [...(byH.get(b.h) ?? []), b])
  for (const [h, bs] of byH) {
    if (bs.every((/** @type {any} */ b) => hiddenBy(blockTags(e, b), hide)))
      out.set(h, [
        ...new Set(bs.flatMap((/** @type {any} */ b) => (blockTags(e, b).length ? blockTags(e, b).map((t) => t.tag) : ['untagged'])))
      ])
  }
  return out
}

/**
 * The tag filter on a file: "only" keeps files that have one of those tags; "hide" drops files
 * where every change is hidden (a file with untagged changes stays).
 * @param {{blocks:any[], fileTags:any[]}} e @param {{only:Set<string>, hide:Set<string>}} tf
 */
export function fileVisibleByTags(e, tf) {
  const set = filterSet(e)
  if (tf.only.size && ![...tf.only].some((t) => set.has(t))) return false
  if (tf.hide.size) {
    if (e.blocks.length) return !e.blocks.every((b) => hiddenBy(blockTags(e, b), tf.hide))
    return !hiddenBy(e.fileTags, tf.hide)
  }
  return true
}

/** Files per tag (and untagged files). @param {{blocks:any[], fileTags:any[]}[]} list @returns {Record<string, number>} */
export function tagCounts(list) {
  /** @type {Record<string, number>} */
  const out = Object.fromEntries(TAG_IDS.map((t) => [t, 0]))
  out.untagged = 0
  for (const e of list) for (const t of filterSet(e)) out[t] = (out[t] ?? 0) + 1
  return out
}

/** One chip; `why` lines go in the tooltip. @param {string} id @param {any[]} tags */
export function chipHtml(id, tags) {
  const mine = tags.filter((t) => t.tag === id)
  const ai = mine.some((t) => t.source === 'ai')
  const rule = mine.some((t) => t.source !== 'ai')
  const br = mine.some((t) => t.breaking === true) ? '!' : mine.some((t) => t.breaking === false) && id === 'api' ? '+' : ''
  const title = `${TAG_NAME[id]}${ai && !rule ? ' (AI)' : ai ? ' (rules + AI)' : ' (rule)'}${br === '!' ? ', looks breaking' : br === '+' ? ', additive' : ''}:\n${mine.map((t) => `• ${t.source === 'ai' ? '[AI] ' : ''}${t.why}`).join('\n')}`
  return `<span class="tchip t-${id}${ai && !rule ? ' ai' : ''}" data-tag="${id}" title="${esc(title)}">${TAG_LABEL[id]}${br}${ai ? '<sup>AI</sup>' : ''}</span>`
}
/** The chips of a block, in display order. @param {any[]} tags */
export const chipsHtml = (tags) =>
  [...new Set(PRIORITY.filter((p) => tags.some((t) => t.tag === p)))].map((id) => chipHtml(id, tags)).join('')

/** Plain-text explanation of a block's tags (click on a chip). @param {any[]} tags */
export const whyText = (tags) =>
  tags
    .map(
      (t) =>
        `${TAG_NAME[t.tag]}${t.source === 'ai' ? ' [AI]' : ''}${t.breaking === true ? ' (breaking)' : t.breaking === false && t.tag === 'api' ? ' (additive)' : ''}: ${t.why}`
    )
    .join(' · ')

/** The segmented bulk header (All / Hide all, "mixed" when rows differ). @param {string} state @param {string} what */
export const bulkHtml = (state, what) =>
  `<div class="bulk" role="group" aria-label="${esc(what)}: all at once"><button class="small" data-bulk="all" aria-pressed="${state === 'all'}" title="Show every ${esc(what)} (reset)">All</button><button class="small" data-bulk="none" aria-pressed="${state === 'none'}" title="Hide every ${esc(what)}; then use a row's All to bring one back">Hide all</button><span class="bulk-mixed${state === 'mixed' ? ' on' : ''}" aria-live="polite">${state === 'mixed' ? 'mixed' : ''}</span></div>`

/** The tag filter section (Filters & stats). @param {Record<string, number>} counts @param {{only:Set<string>, hide:Set<string>}} tf */
export function tagFilterHtml(counts, tf) {
  const rows = [...TAGS, ['untagged', '—', 'untagged changes', 'changes no rule tagged']].map(([id, , name, desc]) => {
    const st = tf.only.has(id) ? 'only' : tf.hide.has(id) ? 'hide' : 'all'
    const seg = ['all', 'only', 'hide']
      .map(
        (m) =>
          `<button class="small" data-tagmode="${m}" data-tagid="${id}" aria-pressed="${st === m}" title="${m === 'all' ? 'No filter' : m === 'only' ? `Only files with ${name}` : `Hide ${name} (files and diff hunks)`}">${m === 'all' ? 'All' : m === 'only' ? 'Only' : 'Hide'}</button>`
      )
      .join('')
    const chip = id === 'untagged' ? '<span class="tchip t-untagged">NONE</span>' : chipHtml(id, [{ tag: id, why: desc, source: 'rule' }])
    return `<tr class="${counts[id] ? '' : 'none'}${st === 'hide' ? ' off' : ''}"><td>${chip}</td><td>${esc(name)} <span class="hint">(${counts[id] ?? 0})</span></td><td class="seg">${seg}</td></tr>`
  })
  return `${bulkHtml(bulkState(tf), 'change kind')}<table class="tagfilter">${rows.join('')}</table><div class="hint">Counts are files. Deterministic tags are rules; <sup>AI</sup> tags come from a risk run.</div>`
}
