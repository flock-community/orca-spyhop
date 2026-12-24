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
export const TAG_IDS = TAGS.map((tag) => tag[0])
export const TAG_LABEL = Object.fromEntries(TAGS.map((tag) => [tag[0], tag[1]]))
export const TAG_NAME = Object.fromEntries(TAGS.map((tag) => [tag[0], tag[2]]))
/** A block shows one gutter colour: the first of its tags in this order. */
const PRIORITY = ['api', 'logic', 'deps', 'config', 'comments', 'formatting', 'generated', 'rename', 'tests']

/** @param {unknown} text */
const escapeHtml = (text) =>
  String(text ?? '').replace(
    /[&<>"']/g,
    (char) => /** @type {Record<string,string>} */ ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]
  )

/**
 * The file's tags with the AI's "logic" reasons of a risk run added to the blocks they point at.
 * @param {any} file a model file (with `tags`) @param {any} [fileRisk] the risk result entry for the file
 * @returns {{blocks:{h:number,from:number,to:number,tags:any[]}[], fileTags:any[]}}
 */
export function effectiveTags(file, fileRisk) {
  const base = file?.tags ?? { blocks: [], fileTags: [] }
  const blocks = base.blocks.map((/** @type {any} */ block) => ({ ...block, tags: [...block.tags] }))
  // findings of kind "logic" (older results: reasons) add AI logic tags to the blocks of their lines
  const fileFindings = fileRisk && (fileRisk.findings ? fileRisk : normalizeRisk({ files: [fileRisk] }).files[0])
  if (fileFindings?.findings?.length && blocks.length) {
    const byLine = lineIndex(file)
    for (const finding of fileFindings.findings) {
      if (finding.kind !== 'logic') continue
      const why = finding.converted ? finding.risk : `${finding.title}: ${finding.risk}`
      for (const [start, end] of finding.runs ?? [])
        for (let line = start; line <= end && line - start < 400; line++) {
          const at = byLine.get(`${finding.side === 'old' ? 'o' : 'n'}:${line}`)
          const hitBlock =
            at && blocks.find((/** @type {any} */ candidate) => candidate.h === at.h && at.i >= candidate.from && at.i <= candidate.to)
          if (hitBlock && !hitBlock.tags.some((/** @type {any} */ tag) => tag.source === 'ai' && tag.why === why))
            hitBlock.tags.push({ tag: 'logic', source: 'ai', why })
        }
    }
  }
  return { blocks, fileTags: base.fileTags }
}

/** @param {{blocks:any[], fileTags:any[]}} fileTags @returns {Set<string>} */
export const tagSet = (fileTags) =>
  new Set([
    ...fileTags.fileTags.map((fileTag) => fileTag.tag),
    ...fileTags.blocks.flatMap((block) => block.tags.map((/** @type {any} */ tag) => tag.tag))
  ])
/** Tags of one block, file-level ones included. @param {{fileTags:any[]}} fileTags @param {{tags:any[]}} block */
export const blockTags = (fileTags, block) => [...fileTags.fileTags, ...block.tags]

/** `h:i` → { tags, first } for every line inside a tagged block. @param {{blocks:any[], fileTags:any[]}} fileTags */
export function lineTags(fileTags) {
  /** @type {Map<string, {tags:any[], first:boolean, primary:string}>} */
  const out = new Map()
  for (const block of fileTags.blocks) {
    const tags = blockTags(fileTags, block)
    if (!tags.length) continue
    const ids = new Set(tags.map((tag) => tag.tag))
    const primary = PRIORITY.find((tagId) => ids.has(tagId)) ?? tags[0].tag
    for (let i = block.from; i <= block.to; i++) out.set(`${block.h}:${i}`, { tags, first: i === block.from, primary })
  }
  return out
}

/** Filter rows: the tags plus "untagged" (changes no rule tagged). */
export const FILTER_IDS = [...TAG_IDS, 'untagged']
/** A block is hidden when every one of its tags is hidden (so an API + LOGIC block stays while
 *  API is shown); an untagged block when "untagged" is hidden. @param {any[]} tags @param {Set<string>} hide */
const hiddenBy = (tags, hide) => (tags.length ? tags.every((tag) => hide.has(tag.tag)) : hide.has('untagged'))
/** The tags of a file for "only", with "untagged" when some change has no tag. @param {{blocks:any[], fileTags:any[]}} fileTags */
export function filterSet(fileTags) {
  const ids = tagSet(fileTags)
  if (!ids.size || fileTags.blocks.some((block) => !blockTags(fileTags, block).length)) ids.add('untagged')
  return ids
}
/** The bulk state of a filter: every row shown, every row hidden, or mixed. @param {{only:Set<string>, hide:Set<string>}} tagFilter @param {string[]} [ids] */
export function bulkState(tagFilter, ids = FILTER_IDS) {
  if (!tagFilter.only.size && !tagFilter.hide.size) return 'all'
  if (!tagFilter.only.size && ids.every((i) => tagFilter.hide.has(i))) return 'none'
  return 'mixed'
}

/** Hunks whose every change block is hidden by the tag filter: they collapse in the diff. @param {{blocks:any[], fileTags:any[]}} fileTags @param {Set<string>} hide */
export function collapsedHunks(fileTags, hide) {
  /** @type {Map<number, string[]>} */
  const out = new Map()
  if (!hide.size) return out
  const byH = new Map()
  for (const block of fileTags.blocks) byH.set(block.h, [...(byH.get(block.h) ?? []), block])
  for (const [hunkIndex, blocks] of byH) {
    if (blocks.every((/** @type {any} */ block) => hiddenBy(blockTags(fileTags, block), hide)))
      out.set(hunkIndex, [
        ...new Set(
          blocks.flatMap((/** @type {any} */ block) =>
            blockTags(fileTags, block).length ? blockTags(fileTags, block).map((tag) => tag.tag) : ['untagged']
          )
        )
      ])
  }
  return out
}

/**
 * The tag filter on a file: "only" keeps files that have one of those tags; "hide" drops files
 * where every change is hidden (a file with untagged changes stays).
 * @param {{blocks:any[], fileTags:any[]}} fileTags @param {{only:Set<string>, hide:Set<string>}} tagFilter
 */
export function fileVisibleByTags(fileTags, tagFilter) {
  const set = filterSet(fileTags)
  if (tagFilter.only.size && ![...tagFilter.only].some((tagId) => set.has(tagId))) return false
  if (tagFilter.hide.size) {
    if (fileTags.blocks.length) return !fileTags.blocks.every((block) => hiddenBy(blockTags(fileTags, block), tagFilter.hide))
    return !hiddenBy(fileTags.fileTags, tagFilter.hide)
  }
  return true
}

/** Files per tag (and untagged files). @param {{blocks:any[], fileTags:any[]}[]} list @returns {Record<string, number>} */
export function tagCounts(list) {
  /** @type {Record<string, number>} */
  const out = Object.fromEntries(TAG_IDS.map((tagId) => [tagId, 0]))
  out.untagged = 0
  for (const fileTags of list) for (const tagId of filterSet(fileTags)) out[tagId] = (out[tagId] ?? 0) + 1
  return out
}

/** One chip; `why` lines go in the tooltip. @param {string} id @param {any[]} tags */
export function chipHtml(id, tags) {
  const mine = tags.filter((tag) => tag.tag === id)
  const fromAi = mine.some((tag) => tag.source === 'ai')
  const rule = mine.some((tag) => tag.source !== 'ai')
  const breaking = mine.some((tag) => tag.breaking === true) ? '!' : mine.some((tag) => tag.breaking === false) && id === 'api' ? '+' : ''
  const title = `${TAG_NAME[id]}${fromAi && !rule ? ' (AI)' : fromAi ? ' (rules + AI)' : ' (rule)'}${breaking === '!' ? ', looks breaking' : breaking === '+' ? ', additive' : ''}:\n${mine.map((tag) => `• ${tag.source === 'ai' ? '[AI] ' : ''}${tag.why}`).join('\n')}`
  return `<span class="tchip t-${id}${fromAi && !rule ? ' ai' : ''}" data-tag="${id}" title="${escapeHtml(title)}">${TAG_LABEL[id]}${breaking}${fromAi ? '<sup>AI</sup>' : ''}</span>`
}
/** The chips of a block, in display order. @param {any[]} tags */
export const chipsHtml = (tags) =>
  [...new Set(PRIORITY.filter((tagId) => tags.some((tag) => tag.tag === tagId)))].map((id) => chipHtml(id, tags)).join('')

/** Plain-text explanation of a block's tags (click on a chip). @param {any[]} tags */
export const whyText = (tags) =>
  tags
    .map(
      (tag) =>
        `${TAG_NAME[tag.tag]}${tag.source === 'ai' ? ' [AI]' : ''}${tag.breaking === true ? ' (breaking)' : tag.breaking === false && tag.tag === 'api' ? ' (additive)' : ''}: ${tag.why}`
    )
    .join(' · ')

/** The segmented bulk header (All / Hide all, "mixed" when rows differ). @param {string} state @param {string} what */
export const bulkHtml = (state, what) =>
  `<div class="bulk" role="group" aria-label="${escapeHtml(what)}: all at once"><button class="small" data-bulk="all" aria-pressed="${state === 'all'}" title="Show every ${escapeHtml(what)} (reset)">All</button><button class="small" data-bulk="none" aria-pressed="${state === 'none'}" title="Hide every ${escapeHtml(what)}; then use a row's All to bring one back">Hide all</button><span class="bulk-mixed${state === 'mixed' ? ' on' : ''}" aria-live="polite">${state === 'mixed' ? 'mixed' : ''}</span></div>`

/** The tag filter section (Filters & stats). @param {Record<string, number>} counts @param {{only:Set<string>, hide:Set<string>}} tagFilter */
export function tagFilterHtml(counts, tagFilter) {
  const rows = [...TAGS, ['untagged', '—', 'untagged changes', 'changes no rule tagged']].map(([id, , name, desc]) => {
    const state = tagFilter.only.has(id) ? 'only' : tagFilter.hide.has(id) ? 'hide' : 'all'
    const seg = ['all', 'only', 'hide']
      .map(
        (mode) =>
          `<button class="small" data-tagmode="${mode}" data-tagid="${id}" aria-pressed="${state === mode}" title="${mode === 'all' ? 'No filter' : mode === 'only' ? `Only files with ${name}` : `Hide ${name} (files and diff hunks)`}">${mode === 'all' ? 'All' : mode === 'only' ? 'Only' : 'Hide'}</button>`
      )
      .join('')
    const chip = id === 'untagged' ? '<span class="tchip t-untagged">NONE</span>' : chipHtml(id, [{ tag: id, why: desc, source: 'rule' }])
    return `<tr class="${counts[id] ? '' : 'none'}${state === 'hide' ? ' off' : ''}"><td>${chip}</td><td>${escapeHtml(name)} <span class="hint">(${counts[id] ?? 0})</span></td><td class="seg">${seg}</td></tr>`
  })
  return `${bulkHtml(bulkState(tagFilter), 'change kind')}<table class="tagfilter">${rows.join('')}</table><div class="hint">Counts are files. Deterministic tags are rules; <sup>AI</sup> tags come from a risk run.</div>`
}
