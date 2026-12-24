// The model builder's parts on their own: git diff parsing, projects, review order, the check against
// git's totals and the symbol diff (the full build is covered by model.test.ts and imports.test.ts).
import { assert, test } from 'orca/testing'
import { attachHunks, parseChangedFiles, parseFileHunks } from '../src/core/model/diff.ts'
import { createProjectLookup, isTestPath, languageOf } from '../src/core/model/files.ts'
import { assignReviewOrder } from '../src/core/model/review-order.ts'
import { checkTotals } from '../src/core/model/stat-check.ts'
import { diffMembers, diffSymbols, markMovedSymbols } from '../src/core/model/symbol-diff.ts'

test('changed files: name-status with renames, copies, adds, deletes; numstat with binary files', () => {
  const files = parseChangedFiles(
    ['M\tsrc/a.ts', 'R087\tsrc/old.ts\tsrc/new.ts', 'C100\tsrc/b.ts\tsrc/c.ts', 'A\tsrc/added.ts', 'D\tsrc/gone.ts', 'M\tlogo.png'],
    ['3\t1\tsrc/a.ts', '2\t2\tsrc/new.ts', '0\t0\tsrc/c.ts', '5\t0\tsrc/added.ts', '0\t4\tsrc/gone.ts', '-\t-\tlogo.png']
  )
  assert.deepEqual(
    files.map((file) => [file.id, file.status, file.oldPath, file.path, file.add, file.del, file.binary, file.similarity]),
    [
      ['f0', 'changed', 'src/a.ts', 'src/a.ts', 3, 1, false, undefined],
      ['f1', 'renamed', 'src/old.ts', 'src/new.ts', 2, 2, false, 87],
      ['f2', 'renamed', 'src/b.ts', 'src/c.ts', 0, 0, false, undefined],
      ['f3', 'added', null, 'src/added.ts', 5, 0, false, undefined],
      ['f4', 'deleted', 'src/gone.ts', 'src/gone.ts', 0, 4, false, undefined],
      ['f5', 'changed', 'logo.png', 'logo.png', 0, 0, true, undefined]
    ]
  )
})

test('hunks: line numbers per side, several hunks, the no-newline marker; matched to files by new or old path', () => {
  const chunk = [
    'diff --git a/src/old.ts b/src/new.ts',
    '--- a/src/old.ts',
    '+++ b/src/new.ts',
    '@@ -1,2 +1,2 @@ export const a = 1',
    ' keep',
    '-old',
    '+new',
    '@@ -10 +10,2 @@',
    ' ten',
    '+eleven',
    '\\ No newline at end of file'
  ].join('\n')
  const hunks = parseFileHunks(chunk)
  assert.equal(hunks.length, 2)
  assert.equal(hunks[0].header, '@@ -1,2 +1,2 @@ export const a = 1')
  assert.deepEqual(hunks[0].lines, [
    [' ', 1, 1, 'keep'],
    ['-', 2, null, 'old'],
    ['+', null, 2, 'new']
  ])
  assert.deepEqual(hunks[1].lines, [
    [' ', 10, 10, 'ten'],
    ['+', null, 11, 'eleven'],
    ['\\', null, null, '\\ No newline at end of file']
  ])
  const files: any[] = parseChangedFiles(
    ['R090\tsrc/old.ts\tsrc/new.ts', 'M\tsrc/untouched.ts'],
    ['2\t1\tsrc/new.ts', '0\t0\tsrc/untouched.ts']
  )
  attachHunks(files, chunk)
  assert.equal(files[0].hunks.length, 2)
  assert.equal(files[1].hunks, undefined, 'a file without a section gets no hunks')
})

test('file facts: test paths, languages, the nearest project.json (head, else the merge base)', () => {
  assert.ok(isTestPath('libs/a/src/item.spec.ts') && isTestPath('apps/web-e2e/src/e2e/app.cy.ts') && isTestPath('features/rate.feature'))
  assert.ok(!isTestPath('libs/a/src/item.ts'))
  assert.deepEqual(['a.ts', 'a.tsx', 'b.html', 'c.scss', 'd.css', 'e.json', 'f.yml', 'g.md', 'h.sql'].map(languageOf), [
    'ts',
    'ts',
    'html',
    'scss',
    'scss',
    'json',
    'yaml',
    'md',
    'other'
  ])
  const files: Record<string, string> = {
    'head:libs/shop/project.json': '{ "name": "shop-lib" }',
    'base:libs/gone/project.json': '{ "name": "gone-lib" }',
    'head:apps/broken/project.json': 'not json'
  }
  const projectOf = createProjectLookup({
    head: 'head',
    mergeBase: 'base',
    headTree: new Set(['libs/shop/project.json', 'apps/broken/project.json']),
    baseTree: new Set(['libs/gone/project.json']),
    readAt: (rev, filePath) => files[`${rev}:${filePath}`] ?? null
  })
  assert.deepEqual(projectOf('libs/shop/src/lib/deep/item.ts'), { name: 'shop-lib', root: 'libs/shop' })
  assert.deepEqual(projectOf('libs/gone/src/index.ts'), { name: 'gone-lib', root: 'libs/gone' }, 'a project deleted on the branch')
  assert.deepEqual(projectOf('apps/broken/src/main.ts'), { name: 'apps/broken', root: 'apps/broken' }, 'unreadable: named by its folder')
  assert.deepEqual(projectOf('README.md'), { name: '(workspace root)', root: '' })
})

test('review order: types before services before components, tests last; dependencies first within a step', () => {
  const file = (id: string, path: string, extra: Record<string, unknown> = {}) => ({
    id,
    path,
    lang: 'ts',
    category: 'ui',
    test: false,
    stories: false,
    symbols: [] as { kind: string }[],
    ...extra
  })
  const files: any[] = [
    file('spec', 'libs/ui/card.component.spec.ts', { test: true }),
    file('card', 'libs/ui/card.component.ts', { symbols: [{ kind: 'component' }] }),
    file('model', 'libs/models/book.ts', { category: 'models', symbols: [{ kind: 'interface' }] }),
    file('store', 'libs/store/books.store.ts', { category: 'store', symbols: [{ kind: 'service' }] }),
    file('helper', 'libs/ui/format.ts'),
    file('uses-helper', 'libs/ui/byline.ts')
  ]
  assignReviewOrder(files, [{ from: 'uses-helper', to: 'helper', kind: 'import' }], { models: 1, store: 10, ui: 20 })
  const ordered = [...files].sort((left, right) => left.order - right.order).map((entry) => entry.id)
  assert.deepEqual(ordered, ['model', 'store', 'card', 'helper', 'uses-helper', 'spec'])
})

test('check against git: totals, the shortstat comparison, hunks that disagree with numstat', () => {
  const unclassified: { file: string; what: string }[] = []
  const files = [
    { path: 'a.ts', add: 1, del: 1, binary: false, hunks: [{ lines: [['+'], ['-']] }] },
    { path: 'b.ts', add: 2, del: 0, binary: false, hunks: [{ lines: [['+']] }] },
    { path: 'c.png', add: 0, del: 0, binary: true }
  ]
  const { totals, statCheck } = checkTotals(files, ' 3 files changed, 3 insertions(+), 1 deletion(-)', unclassified)
  assert.deepEqual(totals, { files: 3, add: 3, del: 1 })
  assert.equal(statCheck.ok, true)
  assert.equal(statCheck.hunks, false)
  assert.deepEqual(unclassified, [{ file: 'b.ts', what: 'parsed hunks +1/-0 differ from numstat +2/-0' }])
  assert.equal(checkTotals(files, '', []).statCheck.ok, false, 'no shortstat: not ok')
})

test('symbol diff: added, removed, changed members (type vs body), metadata changes, moved symbols', () => {
  const member = (name: string, summary: string, cmp: string, extra: Record<string, unknown> = {}) => ({
    name,
    kind: 'method',
    summary,
    cmp,
    ...extra
  })
  const members = diffMembers(
    [
      member('keep', 'keep()', 'a'),
      member('body', 'body()', 'b'),
      member('sig', 'sig(a)', 'c', { sig: '(a)' }),
      member('gone', 'gone()', 'd')
    ],
    [
      member('keep', 'keep()', 'a'),
      member('body', 'body()', 'B'),
      member('sig', 'sig(a)', 'C', { sig: '(a, b)' }),
      member('added', 'added()', 'e')
    ]
  )
  assert.deepEqual(
    members.map((entry: any) => [entry.name, entry.status]),
    [
      ['keep', 'unchanged'],
      ['body', 'body-changed'],
      ['sig', 'type-changed'],
      ['added', 'added'],
      ['gone', 'removed']
    ]
  )
  const symbol = (name: string, cmp: string, meta: Record<string, unknown> = {}) => ({ name, kind: 'class', cmp, meta, members: [] })
  const symbols = diffSymbols(
    { symbols: [symbol('Same', 'x'), symbol('Changed', 'y', { selector: 'app-a' }), symbol('Removed', 'z')] },
    { symbols: [symbol('Same', 'x'), symbol('Changed', 'Y', { selector: 'app-b' }), symbol('Added', 'w')] }
  )
  assert.deepEqual(
    symbols.map((entry: any) => [entry.name, entry.status]),
    [
      ['Same', 'unchanged'],
      ['Changed', 'changed'],
      ['Added', 'added'],
      ['Removed', 'removed']
    ]
  )
  assert.deepEqual(symbols[1].metaChanges, [{ key: 'selector', base: 'app-a', head: 'app-b' }])
  const files: any[] = [
    { path: 'old.ts', symbols: [{ name: 'Moved', status: 'removed', meta: {} }] },
    { path: 'new.ts', symbols: [{ name: 'Moved', status: 'added', meta: {} }] }
  ]
  markMovedSymbols(files)
  assert.equal(files[0].symbols[0].meta.movedTo, 'new.ts')
  assert.equal(files[1].symbols[0].meta.movedFrom, 'old.ts')
})
