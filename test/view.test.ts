// Pure view logic of the new features: side-by-side row alignment, word highlights, where threads,
// drafts and risk reasons sit, the sticky map selection, safe Markdown, and opening files in Orca.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import * as R from '../src/view/review.js'
import * as V from '../src/view/logic.js'
import { cliSelector, openInOrca } from '../src/core/open.ts'

const L = (sign: string, o: number | null, n: number | null, t = `${sign}${o ?? ''}/${n ?? ''}`) => [sign, o, n, t]
const rows = (lines: any[][]) => R.splitRows(lines.map((l, i) => [i, l] as [number, any[]]))

test('side by side: context on both sides, removed next to added, fillers for the rest', () => {
  // 2 removed then 3 added: two pairs and one added line with an empty left cell
  assert.deepEqual(
    rows([L(' ', 1, 1), L('-', 2, null), L('-', 3, null), L('+', null, 2), L('+', null, 3), L('+', null, 4), L(' ', 4, 5)]),
    [
      { l: 0, r: 0 },
      { l: 1, r: 3 },
      { l: 2, r: 4 },
      { l: null, r: 5 },
      { l: 6, r: 6 }
    ]
  )
  // only removed / only added blocks
  assert.deepEqual(rows([L('-', 1, null), L('-', 2, null), L(' ', 3, 1)]), [
    { l: 0, r: null },
    { l: 1, r: null },
    { l: 2, r: 2 }
  ])
  assert.deepEqual(rows([L(' ', 1, 1), L('+', null, 2)]), [
    { l: 0, r: 0 },
    { l: null, r: 1 }
  ])
  // more removed than added
  assert.deepEqual(rows([L('-', 1, null), L('-', 2, null), L('-', 3, null), L('+', null, 1)]), [
    { l: 0, r: 3 },
    { l: 1, r: null },
    { l: 2, r: null }
  ])
  // added then removed (rare in git output): a new block starts at the removed line
  assert.deepEqual(rows([L('+', null, 1), L('-', 1, null)]), [
    { l: null, r: 0 },
    { l: 1, r: null }
  ])
  // "\ No newline" follows its side
  assert.deepEqual(rows([L('-', 1, null), L('\\', null, null), L('+', null, 1), L('\\', null, null)]), [
    { l: 0, r: 2 },
    { l: 1, r: 3 }
  ])
  // kept lines with a hole (a symbol's range): a gap row, no pairing across it
  assert.deepEqual(
    R.splitRows([
      [0, L('-', 1, null)],
      [5, L('+', null, 3)]
    ] as any),
    [{ l: 0, r: null }, { gap: true }, { l: null, r: 5 }]
  )
  // every line appears once on its side
  const big = [L(' ', 1, 1), L('-', 2, null), L('+', null, 2), L('+', null, 3), L(' ', 3, 4), L('-', 4, null), L(' ', 5, 5)]
  const out = rows(big).filter((r: any) => !r.gap) as { l: number | null; r: number | null }[]
  assert.deepEqual(
    out.filter((r) => r.l !== null).map((r) => r.l),
    [0, 1, 4, 5, 6]
  )
  assert.deepEqual(
    out.filter((r) => r.r !== null).map((r) => r.r),
    [0, 2, 3, 4, 6]
  )
  assert.deepEqual(
    [...R.pairChanged(big).entries()],
    [
      [1, 2],
      [2, 1]
    ]
  )
})

test('word highlights inside a changed pair; none for unrelated lines', () => {
  const w = R.wordDiff('const total = price * 2;', 'const total = price * qty;')!
  assert.deepEqual(
    w.a.filter((t) => t.ch).map((t) => t.t),
    ['2']
  )
  assert.deepEqual(
    w.b.filter((t) => t.ch).map((t) => t.t),
    ['qty']
  )
  assert.equal(R.wordHtml(w.b), 'const total = price * <mark class="wd">qty</mark>;')
  assert.equal(R.wordDiff('import a from "b"', 'totally different words here now'), null)
  assert.equal(R.wordHtml([{ t: '<b>', ch: true }]), '<mark class="wd">&lt;b&gt;</mark>')
})

const file = {
  id: 'f1',
  path: 'src/new.ts',
  oldPath: 'src/old.ts',
  status: 'renamed',
  lang: 'ts',
  hunks: [
    {
      header: '@@ -1,3 +1,4 @@',
      lines: [L(' ', 1, 1, 'a'), L('-', 2, null, 'const x = 1'), L('+', null, 2, 'const x = 2'), L('+', null, 3, 'c'), L(' ', 3, 4, 'd')]
    }
  ]
}

test('diff table: unified and split rows carry their indices, fillers, word marks, extra rows and classes', () => {
  const u = V.diffTable(file, null, {
    after: (h, i) => (i === 2 ? '<div class="x">T</div>' : ''),
    cls: (h, i) => (i === 1 ? 'risk-mark' : '')
  })
  assert.match(u, /<tr class="d risk-mark" data-h="0" data-i="1">/)
  assert.match(u, /<tr class="a " data-h="0" data-i="2" data-line="2">/)
  assert.match(u, /<tr class="extra"><td colspan="4"><div class="x">T<\/div><\/td><\/tr>/)
  assert.match(u, /const x = <mark class="wd">2<\/mark>/)
  const s = V.diffTable(file, null, { view: 'split', after: (h, i) => (i === 2 ? '<i>T</i>' : '') })
  assert.match(s, /<table class="diff split">/)
  assert.equal((s.match(/<tr class="sp/g) ?? []).length, 4, 'context, pair, added-only, context')
  assert.match(s, /data-h="0" data-l="1" data-r="2" data-line="2"/)
  assert.match(s, /data-h="0" data-r="3" data-line="3"><td class="ln fill"><\/td><td class="code fill"><\/td>/)
  assert.equal((s.match(/<tr class="extra">/g) ?? []).length, 1)
  assert.match(s, /colspan="5"><i>T<\/i>/)
})

test('threads, drafts and risk reasons land on their lines; counts per file; old path of a rename', () => {
  const pos = (o: any) => ({ new_path: 'src/new.ts', old_path: 'src/old.ts', head_sha: 'H', ...o })
  const ds = [
    { id: 'a', resolved: false, resolvable: true, position: pos({ new_line: 3 }), notes: [] },
    { id: 'b', resolved: true, resolvable: true, position: pos({ old_line: 2, new_line: null, head_sha: 'OLD' }), notes: [] },
    { id: 'c', resolved: false, resolvable: true, position: pos({ new_line: 99 }), notes: [] },
    {
      id: 'd',
      resolved: false,
      resolvable: true,
      position: { new_path: 'elsewhere.ts', old_path: 'elsewhere.ts', new_line: 1 },
      notes: []
    },
    { id: 'e', resolved: false, resolvable: true, position: null, notes: [] }
  ]
  const drafts = [
    { id: 1, note: 'x', position: pos({ new_line: 4 }) },
    { id: 2, note: 'y', position: pos({ position_type: 'file' }) }
  ]
  const p = R.placeOnFile(file, ds, drafts, 'H')
  assert.deepEqual(
    p.at.get('0:3')!.threads.map((t: any) => t.id),
    ['a']
  )
  assert.deepEqual(
    p.at.get('0:1')!.threads.map((t: any) => [t.id, t.outdated]),
    [['b', true]]
  )
  assert.deepEqual(
    p.fileThreads.map((t: any) => t.id),
    ['c'],
    'a line outside the diff is shown on the file'
  )
  assert.deepEqual(
    p.at.get('0:4')!.drafts.map((d: any) => d.id),
    [1]
  )
  assert.deepEqual(
    p.fileDrafts.map((d: any) => d.id),
    [2]
  )
  assert.deepEqual([...R.threadCounts([file], ds).entries()], [['f1', { open: 2, resolved: 1 }]])
  // an old (prompt 1-2) result: reasons with line numbers, converted; lines close together form one run
  const old = {
    path: 'src/new.ts',
    risk: 'high',
    reasons: [
      { text: 'r0 first. more', lines: [2, 3, 50], side: 'new', kind: 'logic' },
      { text: 'r1', lines: [2], side: 'old' },
      { text: 'r2', lines: [], side: 'new' },
      { text: 'r0 first. more', lines: [4], side: 'new' }
    ]
  }
  const fr = R.normalizeRisk({ files: [old] }).files[0]
  assert.equal(fr.findings.length, 3, 'the repeated reason is shown once')
  assert.deepEqual(fr.findings[0].runs, [
    [2, 4],
    [50, 50]
  ])
  assert.equal(fr.findings[0].title, 'r0 first')
  const placed = R.placeFindings(file, fr)
  // r0: lines 2-4 (new 2, 3 in the diff; 4 is context) -> one box after its last diff line; also line 50 (not in the diff)
  assert.deepEqual(placed[0].anchor, { h: 0, i: 4 })
  assert.deepEqual([...placed[0].keys].sort(), ['0:2', '0:3', '0:4'])
  assert.deepEqual(placed[0].range, { start: 2, end: 4 })
  assert.deepEqual(
    placed[0].also.map((x: any) => [x.start, x.end, x.at]),
    [[50, 50, null]]
  )
  assert.deepEqual(placed[0].commentRange, { a: { h: 0, i: 2 }, b: { h: 0, i: 4 } }, 'Make comment covers the whole range')
  assert.deepEqual(placed[1].anchor, { h: 0, i: 1 }, 'old side')
  assert.equal(placed[2].anchor, null, 'a finding without lines is shown above the diff')
  assert.match(R.findingHtml(placed[0]), /HIGH|high/)
  assert.match(R.findingHtml(placed[0]), /lines 2–4/)
  assert.equal(R.linesLabel({ start: 3, end: 4 }, 'old'), 'old lines 3–4')
  assert.equal(R.linesLabel({ start: 5, end: 5 }, 'new'), 'line 5')
  // a new (prompt 3) finding: severity, title, risk / why / check, confidence
  const nf = R.normalizeRisk({
    files: [
      {
        path: 'src/new.ts',
        risk: 'high',
        findings: [
          {
            severity: 'high',
            lines: { start: 2, end: 3, side: 'new' },
            title: 'Mapping <changed>',
            risk: 'Breaks.',
            why: 'x = 2',
            check: 'Look in catalog-client ShelfStatus.',
            confidence: 'medium',
            kind: 'logic'
          }
        ]
      }
    ]
  }).files[0]
  const box = R.findingHtml(R.placeFindings(file, nf)[0])
  assert.match(box, /<b class="fd-title">Mapping &lt;changed&gt;<\/b>/)
  assert.match(box, /Risk<\/span> Breaks\./)
  assert.match(box, /Why<\/span> x = 2/)
  assert.match(box, /Check<\/span> Look in catalog-client ShelfStatus\./)
  assert.match(box, /medium confidence/)
  assert.deepEqual(R.linesToRuns([9, 1, 2, 4, 20, 21]), [
    [1, 4],
    [9, 9],
    [20, 21]
  ])
  assert.ok(R.similarText('Maps Shelf done to finished for the catalog', 'maps shelf done to finished for the catalog'))
  assert.ok(!R.similarText('Maps Shelf done to finished', 'Star buttons have no accessible label'))
  const list = R.riskListHtml(
    { files: [file], catLabel: {} },
    {
      files: [{ path: 'src/new.ts', risk: 'low', reasons: [{ text: '<script>', lines: [] }] }, old],
      skipped: [{ path: 'yarn.lock', why: 'lockfile' }],
      failed: []
    }
  )
  assert.ok(list.indexOf('risk-high') < list.indexOf('<li data-id="f1" class="risk-low"'), 'high first')
  assert.match(list, /&lt;script&gt;/)
  assert.match(list, /1 file not analysed/)
  assert.equal(R.riskVisible({ path: 'src/new.ts', status: 'renamed' }, R.riskByPath({ files: [fr] }), true), true)
  assert.equal(R.riskVisible({ path: 'x', status: 'changed' }, R.riskByPath({ files: [fr] }), true), false)
})

test('sticky selection: click selects, another click moves it, drags / zoom / hover keep it, background click and Escape clear it', () => {
  let s: string | null = null
  s = R.nextSelection(s, { type: 'node', id: 'a' })
  assert.equal(s, 'a')
  s = R.nextSelection(s, { type: 'hover', id: 'b' })
  assert.equal(s, 'a', 'hover only previews')
  s = R.nextSelection(s, { type: 'node', id: 'b' })
  assert.equal(s, 'b')
  s = R.nextSelection(s, { type: 'drag' })
  s = R.nextSelection(s, { type: 'zoom' })
  s = R.nextSelection(s, { type: 'background', moved: true })
  assert.equal(s, 'b', 'the click that ends a drag is not a deselect')
  s = R.nextSelection(s, { type: 'background', moved: false })
  assert.equal(s, null)
  s = R.nextSelection('c', { type: 'escape' })
  assert.equal(s, null)
  // what is emphasised: the node, its edges, the other ends; a collapsed group stands in for its nodes
  const layout = {
    pos: new Map([
      ['a', {}],
      ['b', {}],
      ['x', {}]
    ]),
    anchors: new Map([
      ['a', { id: 'a' }],
      ['b', { id: 'b' }],
      ['c', { id: 'g:ui' }],
      ['x', { id: 'x' }]
    ])
  }
  const edges = [{ ends: ['a', 'b'] }, { ends: ['a', 'c'] }, { ends: ['x', 'b'] }]
  const f = R.focusSet(layout, edges, 'a')
  assert.deepEqual([...f.nodes].sort(), ['a', 'b'])
  assert.deepEqual([...f.edgeIdx], [0, 1])
  assert.deepEqual([...f.boxes], ['g:ui'])
  const hidden = R.focusSet(layout, edges, 'c')
  assert.deepEqual([...hidden.boxes], ['g:ui'], 'a selected node inside a collapsed group highlights the group')
  assert.equal(R.focusSet(layout, edges, null).active, null)
})

test('markdown: escaped first, GitLab basics, links only as data attributes', () => {
  const h = R.markdownHtml(
    '**b** *i* `c` ~~s~~ @dev\n\n- [x] done\n- todo\n\n```suggestion\nx < 1\n```\n> quote\n<img src=x onerror=alert(1)> [t](https://e.example/x) [bad](javascript:alert(1))'
  )
  assert.match(h, /<b>b<\/b> <i>i<\/i> <code>c<\/code> <s>s<\/s> <span class="mention">@dev<\/span>/)
  assert.match(h, /<li>☑ done<\/li><li>todo<\/li>/)
  assert.match(h, /<pre class="suggestion" title="Suggested change"><code>x &lt; 1<\/code><\/pre>/)
  assert.match(h, /<blockquote>quote<\/blockquote>/)
  assert.ok(!/<img/.test(h) && /&lt;img/.test(h))
  assert.match(h, /<a data-href="https:\/\/e.example\/x" title="https:\/\/e.example\/x">t<\/a>/)
  assert.ok(!/href="javascript|data-href="javascript/.test(h))
  assert.ok(!/ href=/.test(h), 'no live links: the panel opens them through Orca')
})

test('open in editor: Orca CLI at the line with focus; else shows the workspace, then editor.open; errors are reported', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-open-'))
  fs.mkdirSync(path.join(dir, 'src'))
  fs.writeFileSync(path.join(dir, 'src', 'a.ts'), 'x\n')
  const hostCalls: [string, unknown][] = []
  const host = async (m: string, p: unknown) => {
    hostCalls.push([m, p])
    return { opened: true }
  }
  try {
    const cliArgs: string[][] = []
    const viaCli = await openInOrca({
      workspaceId: 'r::' + dir,
      workspacePath: dir,
      absolutePath: path.join(dir, 'src/a.ts'),
      line: 12,
      cliPath: '/x/orca',
      cliRun: (_e, a) => (cliArgs.push(a), '{"ok":true,"result":{"opened":true}}'),
      host
    })
    assert.deepEqual(viaCli, { opened: true, via: 'orca-cli', line: 12, message: 'Opened src/a.ts at line 12.' })
    assert.deepEqual(cliArgs[0], [
      'file',
      'open',
      path.join(dir, 'src/a.ts'),
      '--worktree',
      `id:r::${dir}`,
      '--line',
      '12',
      '--focus',
      '--json'
    ])
    // workspace ids from Orca's plugin API are already CLI selectors
    assert.equal(cliSelector('identity:wt2:local:71105f09', dir), 'identity:wt2:local:71105f09')
    assert.equal(cliSelector('plain-id', dir), `path:${dir}`)
    assert.equal(hostCalls.length, 0)
    // the CLI fails (exit 1 with a JSON error): the plugin API, showing the workspace first
    const fallback = await openInOrca({
      workspaceId: 'r::' + dir,
      workspacePath: dir,
      absolutePath: path.join(dir, 'src/a.ts'),
      line: 3,
      cliPath: '/x/orca',
      cliRun: () => {
        throw Object.assign(new Error('exit 1'), {
          stdout: '{"ok":false,"error":{"code":"runtime_error","message":"renderer_unavailable"}}'
        })
      },
      host
    })
    assert.equal(fallback.opened, true)
    assert.equal(fallback.via, 'plugin-api')
    assert.match(fallback.message!, /line 3.*renderer_unavailable/)
    assert.deepEqual(
      hostCalls.map((c) => c[0]),
      ['workspace.open', 'editor.open']
    )
    assert.deepEqual(hostCalls[1][1], { workspaceId: 'r::' + dir, path: 'src/a.ts' })
    // a file that is not in the checkout, a path outside the workspace, a refused host call
    const missing = await openInOrca({
      workspaceId: 'w',
      workspacePath: dir,
      absolutePath: path.join(dir, 'src/gone.ts'),
      cliPath: null,
      host
    })
    assert.deepEqual([missing.opened, missing.code], [false, 'missing_in_checkout'])
    const outside = await openInOrca({ workspaceId: 'w', workspacePath: dir, absolutePath: '/etc/hosts', cliPath: null, host })
    assert.deepEqual([outside.opened, outside.code], [false, 'outside_workspace'])
    const refused = await openInOrca({
      workspaceId: 'w',
      workspacePath: dir,
      absolutePath: path.join(dir, 'src/a.ts'),
      cliPath: null,
      host: async (m) => {
        if (m === 'editor.open') throw Object.assign(new Error('no window'), { code: 'unavailable' })
        return {}
      }
    })
    assert.deepEqual([refused.opened, refused.code], [false, 'unavailable'])
    assert.match(refused.message!, /could not open src\/a\.ts: no window \(unavailable\)/)
    const plugApi = await openInOrca({
      workspaceId: 'w',
      workspacePath: dir,
      absolutePath: path.join(dir, 'src/a.ts'),
      cliPath: '/x/orca',
      cliRun: () => {
        throw new Error('should not run')
      },
      host,
      mode: 'plugin-api'
    })
    assert.equal(plugApi.via, 'plugin-api')
  } finally {
    fs.rmSync(dir, { recursive: true, force: true })
  }
})
