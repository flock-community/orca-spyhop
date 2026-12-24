// Change kinds per tag on a fixture repo (one case per tag, a pure formatting change included),
// the rules from the layoutRules setting, and the panel side: AI logic tags, collapsed hunks,
// the tag filter, chips.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { makeRun } from '../src/core/exec.ts'
import { loadTypescript, makeModel, resolveRepo, resolveTarget } from '../src/core/load.ts'
import { tagRulesFrom } from '../src/core/tags.ts'
import { layoutsFrom } from '../src/core/layout.ts'
import * as tagView from '../src/view/tags.js'
import { findTypescriptDir } from './fixture.ts'

const git = (cwd: string, ...args: string[]) =>
  execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't',
      GIT_AUTHOR_EMAIL: 't@example.invalid',
      GIT_COMMITTER_NAME: 't',
      GIT_COMMITTER_EMAIL: 't@example.invalid',
      GIT_CONFIG_GLOBAL: '/dev/null',
      GIT_CONFIG_NOSYSTEM: '1'
    }
  })
const write = (root: string, files: Record<string, string | null>) => {
  for (const [filePath, text] of Object.entries(files)) {
    const abs = path.join(root, filePath)
    if (text === null) fs.rmSync(abs)
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, text)
    }
  }
}
const MOVED = 'export const moved = 1;\nexport function keep(a: number): number {\n  return a + 1;\n}\n'
const BASE: Record<string, string> = {
  'package.json':
    JSON.stringify({ name: 'shop', private: true, scripts: { build: 'nx build' }, dependencies: { rxjs: '7.8.0' } }, null, 2) + '\n',
  'tsconfig.json': '{ "compilerOptions": { "strict": false } }\n',
  'data.json': '{"a": 1, "b": [1, 2]}\n',
  'README.md': '# Shop\n\nOld text.\n',
  // pure formatting: quotes, trailing commas, line breaks, import order
  'libs/shop/src/lib/format.ts': [
    "import { b } from './b';",
    "import { a } from './a';",
    '',
    'export const labels = { first: \'one\', second: "two" };',
    'export function add(x: number, y: number) { return x + y }',
    ''
  ].join('\n'),
  'libs/shop/src/lib/doc.ts': '/** Adds one. */\nexport const inc = (n: number) => n + 1;\n',
  // a library entry with an interface
  'libs/shop/src/index.ts':
    'export interface Item {\n  id: string;\n  name: string;\n  price: number;\n}\nexport interface Cart {\n  items: Item[];\n}\n',
  'libs/shop/src/lib/item.schema.ts': "import { z } from 'zod';\nexport const ItemSchema = z.object({\n  id: z.string(),\n});\n",
  // a mapper class: inserted parameter (api) and a changed condition (logic)
  'apps/shop/src/mappers/PriceMapper.ts': [
    'export class PriceMapper {',
    '  public map(price: number, currency: string): string {',
    '    if (price > 0) return `${price} ${currency}`;',
    "    return 'free';",
    '  }',
    '}',
    ''
  ].join('\n'),
  // wiring only: a local renamed
  'apps/shop/src/services/wiring.ts': 'export function total(items: number[]): number {\n  const list = items;\n  return list.length;\n}\n',
  'apps/shop/src/old/moved.ts': MOVED,
  'apps/shop/src/routes.ts':
    "import type { Routes } from '@angular/router';\nexport const routes: Routes = [\n  { path: 'cart', loadChildren: () => import('./cart') },\n];\n",
  'apps/shop/src/cart.spec.ts': "it('works', () => {\n  expect(1).toBe(1);\n});\n",
  'apps/shop/src/generated/client.ts': 'export const v = 1;\n',
  'apps/shop/openapi.yaml': 'openapi: 3.0.0\npaths:\n  /cart:\n    get: {}\n'
}
const HEAD: Record<string, string | null> = {
  'package.json':
    JSON.stringify(
      { name: 'shop', private: true, scripts: { build: 'nx build', lint: 'nx lint' }, dependencies: { rxjs: '7.8.1' } },
      null,
      2
    ) + '\n',
  'tsconfig.json': '{ "compilerOptions": { "strict": true } }\n',
  'data.json': '{\n  "a": 1,\n  "b": [\n    1,\n    2\n  ]\n}\n',
  'README.md': '# Shop\n\nNew text.\n',
  'libs/shop/src/lib/format.ts': [
    "import { a } from './a';",
    "import { b } from './b';",
    '',
    'export const labels = {',
    "  first: 'one',",
    "  second: 'two',",
    '};',
    'export function add(x: number, y: number) {',
    '  return x + y;',
    '}',
    ''
  ].join('\n'),
  'libs/shop/src/lib/doc.ts': '/**\n * Adds one to a number.\n * @param n any number\n */\nexport const inc = (n: number) => n + 1;\n',
  'libs/shop/src/index.ts':
    'export interface Item {\n  id: string;\n  price: number;\n  note?: string;\n}\nexport interface Cart {\n  items: Item[];\n  coupon?: string;\n}\n',
  'libs/shop/src/lib/item.schema.ts':
    "import { z } from 'zod';\nexport const ItemSchema = z.object({\n  id: z.string(),\n  note: z.string().optional(),\n});\n",
  'apps/shop/src/mappers/PriceMapper.ts': [
    'export class PriceMapper {',
    '  public map(price: number, vat: number, currency: string): string {',
    '    if (price >= 0) return `${price} ${currency}`;',
    "    return 'free';",
    '  }',
    '}',
    ''
  ].join('\n'),
  'apps/shop/src/services/wiring.ts': 'export function total(items: number[]): number {\n  const all = items;\n  return all.length;\n}\n',
  'apps/shop/src/old/moved.ts': null,
  'apps/shop/src/new/moved.ts': MOVED,
  'apps/shop/src/routes.ts':
    "import type { Routes } from '@angular/router';\nexport const routes: Routes = [\n  { path: 'cart', loadChildren: () => import('./cart') },\n  { path: 'checkout', loadChildren: () => import('./checkout') },\n];\n",
  'apps/shop/src/cart.spec.ts': "it('works', () => {\n  expect(2).toBe(2);\n});\n",
  'apps/shop/src/generated/client.ts': 'export const v = 2;\n',
  'apps/shop/openapi.yaml': 'openapi: 3.0.0\npaths:\n  /cart:\n    get: {}\n  /checkout:\n    post: {}\n'
}

function build(layoutRules?: string) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-tags-'))
  git(root, 'init', '-q', '-b', 'master')
  write(root, BASE)
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'base')
  git(root, 'checkout', '-qb', 'feat/tags')
  write(root, HEAD)
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'head')
  git(root, 'update-ref', 'refs/remotes/origin/master', 'master')
  fs.mkdirSync(path.join(root, 'node_modules'))
  fs.symlinkSync(findTypescriptDir()!, path.join(root, 'node_modules', 'typescript'), 'dir')
  const run = makeRun()
  const repo = resolveRepo(root, run)
  const model = makeModel(repo.root, resolveTarget({ mode: 'branch' }, repo, null, run), loadTypescript(repo.root).ts, run, {
    layoutRules: layoutRules ?? null
  })
  fs.rmSync(root, { recursive: true, force: true })
  return model
}
const tagsOf = (model: any, filePath: string) => {
  const file = model.files.find((candidate: any) => candidate.path === filePath)
  assert.ok(file, filePath)
  return {
    f: file,
    all: [...new Set([...file.tags.fileTags, ...file.tags.blocks.flatMap((block: any) => block.tags)].map((tag: any) => tag.tag))].sort(),
    list: [...file.tags.fileTags, ...file.tags.blocks.flatMap((block: any) => block.tags)]
  }
}

test('tags per kind on a fixture MR (formatting, comments, api, logic, rename, tests, config, deps, generated)', () => {
  if (!findTypescriptDir()) {
    console.log('SKIP: no TypeScript found; set SPYHOP_TYPESCRIPT')
    return
  }
  const model = build()
  // formatting: quotes, trailing commas, line breaks and import order; nothing else
  const fmt = tagsOf(model, 'libs/shop/src/lib/format.ts')
  assert.deepEqual(fmt.all, ['formatting'])
  assert.ok(
    fmt.f.tags.blocks.every((block: any) => block.tags.length === 1 && block.tags[0].tag === 'formatting'),
    'every block is formatting-only'
  )
  assert.ok(fmt.list.some((tag: any) => /import/.test(tag.why)) || fmt.list.every((tag: any) => /same tokens/.test(tag.why)))
  assert.deepEqual(tagsOf(model, 'data.json').all, ['formatting'], 'JSON compared by value')
  // comments / docs
  assert.deepEqual(tagsOf(model, 'libs/shop/src/lib/doc.ts').all, ['comments'])
  assert.deepEqual(tagsOf(model, 'README.md').all, ['comments'])
  // api contract: interface of a library entry: a field removed (breaking), an optional one added (additive)
  const api = tagsOf(model, 'libs/shop/src/index.ts').list.filter((tag: any) => tag.tag === 'api')
  assert.ok(
    api.some((tag: any) => tag.symbol === 'Item' && tag.breaking === true && /removed name/.test(tag.why)),
    JSON.stringify(api)
  )
  assert.ok(api.some((tag: any) => tag.symbol === 'Cart' && tag.breaking === false && /added coupon/.test(tag.why)))
  const schema = tagsOf(model, 'libs/shop/src/lib/item.schema.ts').list.find((tag: any) => tag.tag === 'api')
  assert.ok(schema && schema.breaking === false && /optional/.test(schema.why), JSON.stringify(schema))
  // the mapper: inserted positional parameter = api (breaking); changed condition = logic
  const mapper = tagsOf(model, 'apps/shop/src/mappers/PriceMapper.ts')
  assert.deepEqual(mapper.all, ['api', 'logic'])
  assert.ok(
    mapper.list.some((tag: any) => tag.tag === 'api' && tag.breaking === true && /vat inserted at position 2/.test(tag.why)),
    JSON.stringify(mapper.list)
  )
  assert.ok(mapper.list.some((tag: any) => tag.tag === 'logic' && />=/.test(tag.why)))
  // a rename of a local is wiring, not logic
  assert.deepEqual(tagsOf(model, 'apps/shop/src/services/wiring.ts').all, [])
  // routes: a new path is an additive contract
  assert.ok(
    tagsOf(model, 'apps/shop/src/routes.ts').list.some(
      (tag: any) => tag.tag === 'api' && tag.breaking === false && /checkout/.test(tag.why)
    )
  )
  assert.ok(tagsOf(model, 'apps/shop/openapi.yaml').all.includes('api'))
  assert.deepEqual(tagsOf(model, 'apps/shop/src/new/moved.ts').all, ['rename'])
  assert.deepEqual(tagsOf(model, 'apps/shop/src/cart.spec.ts').all, ['tests'])
  assert.ok(tagsOf(model, 'apps/shop/src/generated/client.ts').all.includes('generated'))
  assert.deepEqual(tagsOf(model, 'tsconfig.json').all, ['config'])
  const pkg = tagsOf(model, 'package.json')
  assert.deepEqual(pkg.all, ['config', 'deps'], 'rxjs bump = deps, the new script = config')
  assert.ok(pkg.list.some((tag: any) => tag.tag === 'deps' && /rxjs/.test(tag.why)))
  // every tag here is deterministic
  assert.ok(
    model.files.every((file: any) =>
      [...file.tags.fileTags, ...file.tags.blocks.flatMap((block: any) => block.tags)].every((tag: any) => tag.source === 'rule')
    )
  )

  // rules from the layoutRules setting: disable a tag, add a path rule; the layout ignores the entry
  const custom = build(
    JSON.stringify([{ tags: { disable: ['formatting'], rules: [{ tag: 'generated', path: '^data\\.json$', why: 'fixture data' }] } }])
  )
  assert.deepEqual(tagsOf(custom, 'libs/shop/src/lib/format.ts').all, [])
  assert.ok(tagsOf(custom, 'data.json').list.some((tag: any) => tag.tag === 'generated' && tag.why === 'fixture data'))
  assert.deepEqual(custom.layout.warnings, [])
})

test('tag rules setting: parse, warnings, the layout parser skips tag-only entries', () => {
  const ok = tagRulesFrom(
    '{"tags":{"disable":["formatting","nope"],"rules":[{"tag":"config","path":"^infra/"}],"apiPaths":["^libs/contracts/"]}}'
  )
  assert.deepEqual(ok.rules.disable, ['formatting'])
  assert.equal(ok.rules.rules[0].tag, 'config')
  assert.ok(ok.rules.apiPaths[0].test('libs/contracts/a.ts'))
  assert.deepEqual(ok.warnings, [])
  assert.match(tagRulesFrom('{"tags":{"rules":[{"tag":"x"}]}}').warnings[0], /known "tag"/)
  assert.match(tagRulesFrom('{"tags":{"apiPaths":["("]}}').warnings[0], /bad apiPaths regex/)
  assert.deepEqual(layoutsFrom('[{"tags":{}},{"id":"backend","prependRules":[]}]').warnings, [])
})

const fileWith = (blocks: any[], fileTags: any[] = []) => ({
  path: 'a.ts',
  hunks: [
    {
      header: '@@ -1,3 +1,3 @@',
      lines: [
        [' ', 1, 1, 'x'],
        ['-', 2, null, 'a'],
        ['+', null, 2, 'b'],
        [' ', 3, 3, 'y']
      ]
    },
    {
      header: '@@ -10,2 +10,2 @@',
      lines: [
        ['-', 10, null, 'c'],
        ['+', null, 10, 'd']
      ]
    }
  ],
  tags: { blocks, fileTags }
})

test('panel: AI logic tags join the deterministic ones; lines, collapsed hunks, filter, counts, chips', () => {
  const file = fileWith([
    { h: 0, from: 1, to: 2, tags: [{ tag: 'formatting', why: 'same tokens', source: 'rule' }] },
    { h: 1, from: 0, to: 1, tags: [] }
  ])
  const fileTags = tagView.effectiveTags(file, {
    reasons: [
      { text: 'threshold changed', lines: [10], side: 'new', kind: 'logic' },
      { text: 'not logic', lines: [10], side: 'new', kind: 'api' }
    ]
  })
  assert.deepEqual(fileTags.blocks[1].tags, [{ tag: 'logic', source: 'ai', why: 'threshold changed' }])
  assert.equal(file.tags.blocks[1].tags.length, 0, 'the model is not changed')
  const lineTags = tagView.lineTags(fileTags)
  assert.deepEqual([lineTags.get('0:1')?.first, lineTags.get('0:2')?.first, lineTags.get('0:1')?.primary], [true, false, 'formatting'])
  assert.equal(lineTags.get('1:0')?.primary, 'logic')
  assert.equal(lineTags.has('0:0'), false, 'context lines are not tagged')
  // hide formatting: hunk 0 folds, hunk 1 (logic) stays
  assert.deepEqual([...tagView.collapsedHunks(fileTags, new Set(['formatting'])).entries()], [[0, ['formatting']]])
  assert.equal(tagView.collapsedHunks(fileTags, new Set()).size, 0)
  // filter: hide keeps a file with other changes; only keeps files with the tag
  const fmtOnly = tagView.effectiveTags(fileWith([{ h: 0, from: 1, to: 2, tags: [{ tag: 'formatting', why: '', source: 'rule' }] }]), null)
  assert.equal(tagView.fileVisibleByTags(fmtOnly, { only: new Set(), hide: new Set(['formatting']) }), false)
  assert.equal(tagView.fileVisibleByTags(fileTags, { only: new Set(), hide: new Set(['formatting']) }), true)
  assert.equal(tagView.fileVisibleByTags(fileTags, { only: new Set(['api']), hide: new Set() }), false)
  assert.equal(tagView.fileVisibleByTags(fileTags, { only: new Set(['logic']), hide: new Set() }), true)
  const untagged = tagView.effectiveTags(fileWith([{ h: 0, from: 1, to: 2, tags: [] }]), null)
  assert.equal(
    tagView.fileVisibleByTags(untagged, { only: new Set(), hide: new Set(['formatting']) }),
    true,
    'untagged changes are never hidden'
  )
  const moved = tagView.effectiveTags({ tags: { blocks: [], fileTags: [{ tag: 'rename', why: 'moved', source: 'rule' }] } }, null)
  assert.equal(tagView.fileVisibleByTags(moved, { only: new Set(), hide: new Set(['rename']) }), false)
  const counts = tagView.tagCounts([fileTags, fmtOnly, untagged, moved])
  assert.deepEqual([counts.formatting, counts.logic, counts.rename, counts.untagged], [2, 1, 1, 1])
  // chips: AI marked, breaking / additive marks, escaped tooltips
  assert.match(tagView.chipHtml('logic', fileTags.blocks[1].tags), /class="tchip t-logic ai"[\s\S]*LOGIC<sup>AI<\/sup>/)
  assert.match(tagView.chipHtml('api', [{ tag: 'api', why: 'x <removed>', source: 'rule', breaking: true }]), /API!<\/span>$/)
  assert.match(tagView.chipHtml('api', [{ tag: 'api', why: 'x <removed>', source: 'rule', breaking: true }]), /&lt;removed&gt;/)
  assert.match(tagView.chipHtml('api', [{ tag: 'api', why: 'y', source: 'rule', breaking: false }]), /API\+/)
  assert.match(
    tagView.tagFilterHtml(counts, { only: new Set(['logic']), hide: new Set() }),
    /data-tagmode="only" data-tagid="logic" aria-pressed="true"/
  )
})

test('bulk filter: All resets, Hide all hides everything (untagged too), one kind back from Hide all, mixed state', () => {
  const tagOf = (tag: string) => ({ tag, why: '', source: 'rule' })
  const apiFile = tagView.effectiveTags(
    fileWith([
      { h: 0, from: 1, to: 2, tags: [tagOf('api'), tagOf('logic')] },
      { h: 1, from: 0, to: 1, tags: [] }
    ]),
    null
  )
  const formattingFile = tagView.effectiveTags(fileWith([{ h: 0, from: 1, to: 2, tags: [tagOf('formatting')] }]), null)
  const untaggedFile = tagView.effectiveTags(fileWith([{ h: 0, from: 1, to: 2, tags: [] }]), null)
  const all = { only: new Set<string>(), hide: new Set<string>() }
  assert.equal(tagView.bulkState(all), 'all')
  const none = { only: new Set<string>(), hide: new Set(tagView.FILTER_IDS) }
  assert.equal(tagView.bulkState(none), 'none')
  assert.deepEqual(
    [apiFile, formattingFile, untaggedFile].map((fileTags) => tagView.fileVisibleByTags(fileTags, none)),
    [false, false, false],
    'Hide all hides untagged changes too'
  )
  assert.deepEqual([...tagView.collapsedHunks(apiFile, none.hide).keys()], [0, 1])
  // from Hide all, set one kind back to All: files with that kind come back, its hunks open
  const apiBack = { only: new Set<string>(), hide: new Set(tagView.FILTER_IDS.filter((tagId) => tagId !== 'api')) }
  assert.equal(tagView.bulkState(apiBack), 'mixed')
  assert.deepEqual(
    [apiFile, formattingFile, untaggedFile].map((fileTags) => tagView.fileVisibleByTags(fileTags, apiBack)),
    [true, false, false]
  )
  assert.deepEqual(
    [...tagView.collapsedHunks(apiFile, apiBack.hide).entries()],
    [[1, ['untagged']]],
    'the API + LOGIC hunk stays open, the untagged one folds'
  )
  // "untagged" as a kind of its own
  assert.ok(tagView.filterSet(apiFile).has('untagged') && !tagView.filterSet(formattingFile).has('untagged'))
  assert.equal(tagView.fileVisibleByTags(untaggedFile, { only: new Set(['untagged']), hide: new Set() }), true)
  assert.equal(tagView.tagCounts([apiFile, formattingFile, untaggedFile]).untagged, 2)
  const html = tagView.tagFilterHtml(tagView.tagCounts([apiFile, formattingFile, untaggedFile]), apiBack)
  assert.match(html, /data-bulk="all" aria-pressed="false"/)
  assert.match(html, /bulk-mixed on[^>]*>mixed</)
  assert.match(html, /data-tagid="untagged"/)
  assert.match(tagView.bulkHtml('none', 'status'), /data-bulk="none" aria-pressed="true"/)
})
