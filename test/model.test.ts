// The review model for the fixture repo, built with a real git and the machine's TypeScript.
import { assert, test } from 'orca/testing'
import { makeRun } from '../src/core/exec.ts'
import { loadTypescript, makeModel, resolveRepo, resolveTarget, gitlabRemote } from '../src/core/load.ts'
import { findTypescriptDir, makeFixtureRepo, shortstat } from './fixture.ts'

const hasTs = !!findTypescriptDir()

test('fixture model: totals match git diff --shortstat, symbols, imports, categories, order', async () => {
  if (!hasTs) {
    console.log('SKIP: no TypeScript found; set SPYHOP_TYPESCRIPT to a typescript package folder')
    return
  }
  const fx = makeFixtureRepo()
  try {
    const run = makeRun()
    const repo = resolveRepo(fx.root, run)
    const remote = gitlabRemote(repo.root, run)
    const t = resolveTarget({ mode: 'branch' }, repo, remote, run)
    assert.equal(t.mode, 'branch')
    assert.equal(t.base, fx.base)
    assert.equal(t.head, fx.head)
    const { ts } = loadTypescript(repo.root)
    const m = makeModel(repo.root, t, ts, run)

    // totals == git diff --shortstat base...head
    const stat = shortstat(fx.root, fx.base, fx.head)
    assert.deepEqual(m.totals, { files: stat.files, add: stat.add, del: stat.del })
    assert.equal(m.statCheck.ok, true)
    assert.equal(m.statCheck.hunks, true)

    const byPath = new Map(m.files.map((f) => [f.path, f]))
    // statuses: added, changed, deleted, renamed
    assert.equal(byPath.get('libs/shop/models/src/lib/item.ts')?.status, 'changed')
    assert.equal(byPath.get('libs/shop/store/src/lib/item.selectors.ts')?.status, 'added')
    assert.equal(byPath.get('libs/shop/store/src/lib/old-helper.ts')?.status, 'deleted')
    const renamed = byPath.get('libs/shop/ui/src/lib/money.util.ts')
    assert.equal(renamed?.status, 'renamed')
    assert.equal(renamed?.oldPath, 'libs/shop/ui/src/lib/price.util.ts')

    // categories from project.json names
    assert.equal(byPath.get('libs/shop/models/src/lib/item.ts')?.category, 'models')
    assert.equal(byPath.get('libs/shop/store/src/lib/item.actions.ts')?.category, 'store')
    assert.equal(byPath.get('libs/shop/ui/src/lib/item-card.component.ts')?.category, 'ui')
    assert.equal(byPath.get('libs/shop/ui/src/i18n/fr.json')?.category, 'translations')
    assert.equal(byPath.get('libs/shop/ui/src/lib/item-card.component.spec.ts')?.test, true)

    // interface fields: one added, one type changed; the unchanged type alias stays unchanged
    const item = byPath.get('libs/shop/models/src/lib/item.ts')!.symbols
    const iface = item.find((s) => s.name === 'Item')!
    assert.equal(iface.kind, 'interface')
    assert.equal(iface.status, 'changed')
    const mem = Object.fromEntries(iface.members.map((x) => [x.name, x.status]))
    assert.deepEqual(mem, { id: 'unchanged', name: 'type-changed', price: 'added' })
    assert.equal(item.find((s) => s.name === 'Kind')?.status, 'unchanged')

    // NgRx: action group event added; selector added
    const actions = byPath.get('libs/shop/store/src/lib/item.actions.ts')!.symbols.find((s) => s.name === 'ItemActions')!
    assert.equal(actions.kind, 'action-group')
    assert.deepEqual(
      actions.members.filter((x) => x.status === 'added').map((x) => x.name),
      ['Loaded']
    )
    const sel = byPath.get('libs/shop/store/src/lib/item.selectors.ts')!.symbols.find((s) => s.name === 'selectItems')!
    assert.equal(sel.kind, 'selector')
    assert.equal(sel.status, 'added')

    // component with input / output / inject and its template asset
    const card = byPath.get('libs/shop/ui/src/lib/item-card.component.ts')!.symbols.find((s) => s.name === 'ItemCardComponent')!
    assert.equal(card.kind, 'component')
    assert.equal(card.meta.selector, 'shop-item-card')
    const kinds = Object.fromEntries(card.members.map((x) => [x.name, x.kind]))
    assert.equal(kinds.item, 'input')
    assert.equal(kinds.picked, 'output')
    assert.equal(kinds.svc, 'inject')
    assert.equal(kinds.price, 'method')

    // removed function in the deleted file; changed function body in the renamed file
    assert.equal(byPath.get('libs/shop/store/src/lib/old-helper.ts')!.symbols[0].status, 'removed')
    const money = Object.fromEntries(renamed!.symbols.map((s) => [s.name, s.status]))
    assert.deepEqual(money, { formatPrice: 'changed', roundPrice: 'unchanged' })

    // test file: describe with its it() titles
    const spec = byPath.get('libs/shop/ui/src/lib/item-card.component.spec.ts')!.symbols[0]
    assert.equal(spec.kind, 'describe')
    assert.deepEqual(
      spec.members.map((x) => x.name),
      ['shows the price']
    )

    // e2e: cucumber steps and Cypress commands are symbols, not unclassified
    const steps = byPath.get('apps/shop-e2e/src/e2e/shop/steps.cy.ts')!
    assert.equal(steps.category, 'e2e')
    assert.deepEqual(
      steps.symbols.map((s) => [s.kind, s.name]),
      [
        ['step', 'Given the shop is open'],
        ['step', 'Then I see {int} items'],
        ['command', 'cy.pickItem']
      ]
    )
    assert.deepEqual(m.unclassified, [])

    // import edges: through the @shop/models barrel to the defining file; template asset; relative import
    const id = (p: string) => byPath.get(p)!.id
    const edge = (from: string, toId: string, kind: string) => m.edges.find((e) => e.from === id(from) && e.to === toId && e.kind === kind)
    assert.ok(
      edge('libs/shop/store/src/lib/item.actions.ts', id('libs/shop/models/src/lib/item.ts'), 'import'),
      'actions import Item through the barrel'
    )
    assert.ok(edge('libs/shop/store/src/lib/item.selectors.ts', id('libs/shop/models/src/lib/item.ts'), 'type-import'), 'type-only import')
    assert.ok(
      edge('libs/shop/ui/src/lib/item-card.component.ts', id('libs/shop/ui/src/lib/item-card.component.html'), 'asset'),
      'templateUrl'
    )
    assert.ok(edge('libs/shop/ui/src/lib/item-card.component.ts', id('libs/shop/ui/src/lib/money.util.ts'), 'import'), 'relative import')

    // review order: models before store before ui; tests last
    const order = (p: string) => byPath.get(p)!.order
    assert.ok(order('libs/shop/models/src/lib/item.ts') < order('libs/shop/store/src/lib/item.actions.ts'))
    assert.ok(order('libs/shop/store/src/lib/item.actions.ts') < order('libs/shop/ui/src/lib/item-card.component.ts'))
    assert.ok(
      m.files.filter((f) => !f.test).every((f) => f.order < order('libs/shop/ui/src/lib/item-card.component.spec.ts')),
      'tests come after the code'
    )
    assert.deepEqual(
      [...m.files.map((f) => f.order)].sort((a, b) => a - b),
      m.files.map((_, i) => i + 1)
    )

    // diff hunks carry line numbers for "open at line"
    const added = item.find((s) => s.name === 'Item')!.members.find((x) => x.name === 'price')!
    assert.deepEqual(added.headRange, [4, 4])
    // the model is plain JSON
    assert.deepEqual(JSON.parse(JSON.stringify(m)).totals, m.totals)
  } finally {
    fx.dispose()
  }
})
