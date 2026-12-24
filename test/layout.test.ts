// Column classification on the paths of two made-up repos (a Node backend `parcel-tracker` with
// handlers / services / repositories, and an Angular / Nx frontend `bookshelf`), layout choice,
// and the layoutRules setting.
import { assert, test } from 'orca/testing'
import { BACKEND, chooseLayout, classify, FRONTEND, layoutsFrom } from '../src/core/layout.ts'

const APP = 'apps/parcel-tracker'
const backendColumn = (path: string, content?: string) =>
  classify({ path, project: 'parcel-tracker', root: APP, content: () => content ?? null }, BACKEND)

test('backend layers on a handlers / services / repositories app', () => {
  const cases: [string, string][] = [
    // API: handlers, api folders, request/response validation models
    [`${APP}/src/tracking/handlers/api/v1/GetParcelStatusHandler/GetParcelStatusHandler.ts`, 'api'],
    [`${APP}/src/tracking/handlers/api/v1/GetParcelStatusHandler/index.ts`, 'api'],
    ['libs/models/parcel-api-models/src/tracking/get-parcel-status/GetParcelStatusQueryParams.schema.ts', 'api'],
    ['libs/models/parcel-api-models/src/tracking/enum/ParcelStatus.schema.ts', 'api'],
    ['libs/models/parcel-api-models/src/shared/Address.schema.ts', 'api'],
    // Services: services, mappers, clients to other systems
    [`${APP}/src/tracking/services/GetParcelStatusService.ts`, 'services'],
    [`${APP}/src/delivery/services/eta/DeliveryEtaService.ts`, 'services'],
    [`${APP}/src/delivery/mappers/eta/CarrierEtaRequestMapper.ts`, 'services'],
    ['libs/clients/carrier/src/CarrierClient.ts', 'services'],
    // Repository: DynamoDB table schema, avro event models, OpenAPI document
    [`${APP}/src/tracking/dynamodb/ParcelsTableSchema.ts`, 'repository'],
    ['libs/models/parcel-avro-models/src/events/parcel-shipped/ParcelShippedDetails.schema.ts', 'repository'],
    ['apps/api-docs/src/parcel-tracker-openapi.json', 'repository'],
    // Config / infra
    [`${APP}/infra/stacks/TrackingStack.ts`, 'config'],
    [`${APP}/infra/utils/SetupCarrierLambdaInvocation.ts`, 'config'],
    ['pnpm-lock.yaml', 'config'],
    [`${APP}/project.json`, 'config'],
    // Tests: specs next to code, snapshots, mocks, Bruno requests
    [`${APP}/src/tracking/handlers/api/v1/GetParcelStatusHandler/GetParcelStatusHandler.spec.ts`, 'tests'],
    [`${APP}/src/tracking/handlers/api/v1/ListParcelsHandler/__snapshots__/ListParcelsHandler.spec.ts.snap`, 'tests'],
    [`${APP}/src/tracking/__mocks__/mockParcelStatus.ts`, 'tests'],
    [`${APP}/bruno/parcel-tracker/get-parcel-status-v1.bru`, 'tests'],
    // Other
    [`${APP}/docs/architecture/tracking-architecture.drawio.svg`, 'other']
  ]
  const wrong = cases
    .map(([filePath, want]) => [filePath, want, backendColumn(filePath).column, backendColumn(filePath).why])
    .filter(([, want, got]) => want !== got)
  assert.deepEqual(wrong, [])
  // the reason names the rule, and for a folder rule the folder that matched
  assert.match(backendColumn(cases[1][0]).why, /folder handlers\/.*\(api\/\)/)
  assert.match(backendColumn(`${APP}/src/tracking/dynamodb/ParcelStore.ts`).why, /\(dynamodb\/\)/)
})

test('backend: the deepest folder wins, then content decides', () => {
  // services/ above repositories/: the deeper folder decides
  assert.equal(backendColumn('apps/x/src/services/repositories/Store.ts').column, 'repository')
  assert.equal(backendColumn('apps/x/src/repositories/services/Store.ts').column, 'services')
  assert.equal(backendColumn('apps/x/src/tracking/handlers/api/v1/Thing/utils.ts').column, 'api')
  // no path rule: imports and exports decide
  assert.equal(backendColumn('apps/x/src/lib/store.ts', "import { DynamoDBClient } from '@aws-sdk/client-dynamodb'\n").column, 'repository')
  assert.equal(backendColumn('apps/x/src/lib/entry.ts', 'export const handler = async (event) => ({ statusCode: 200 })\n').column, 'api')
  assert.equal(backendColumn('apps/x/src/lib/call.ts', "import axios from 'axios'\n").column, 'services')
  assert.deepEqual(backendColumn('apps/x/src/lib/thing.ts', 'export const x = 1\n'), { column: 'other', why: 'no rule matched' })
  // content is read only when it is needed
  let reads = 0
  classify({ path: 'apps/x/src/services/A.ts', project: 'x', root: 'apps/x', content: () => (reads++, '') }, BACKEND)
  assert.equal(reads, 0)
})

test('frontend columns on an Nx workspace', () => {
  const frontendColumn = (path: string, project: string, root: string) => classify({ path, project, root }, FRONTEND).column
  const libRoot = 'libs/bookshelf/reading-list'
  const cases: [string, string, string, string][] = [
    ['libs/core/translate/src/lib/i18n/en-GB.json', 'core-translate', 'libs/core/translate', 'translations'],
    [`${libRoot}/models/src/index.ts`, 'bookshelf-reading-list-models', `${libRoot}/models`, 'models'],
    [`${libRoot}/store/src/index.ts`, 'bookshelf-reading-list-store', `${libRoot}/store`, 'store'],
    [`${libRoot}/ui/src/lib/reading-list-card/reading-list-card.component.html`, 'bookshelf-reading-list-ui', `${libRoot}/ui`, 'ui'],
    [
      `${libRoot}/lazy/src/lib/reading-list-page/reading-list-page.component.spec.ts`,
      'bookshelf-reading-list-lazy',
      `${libRoot}/lazy`,
      'lazy'
    ],
    [
      'tools/content-serialization/Modules/reading-list.module.json',
      'content-serialization',
      'tools/content-serialization',
      'serialization'
    ],
    ['apps/mock-server/flows/books/Books.json', 'mock-server', 'apps/mock-server', 'mock'],
    ['libs/e2e/cypress/src/e2e/features/reading-list/add-book.feature', 'e2e-cypress', 'libs/e2e/cypress', 'e2e'],
    ['docs/adr/0001-signals-store.md', '(workspace root)', '', 'other']
  ]
  assert.deepEqual(
    cases.filter(([filePath, project, root, want]) => frontendColumn(filePath, project, root) !== want),
    []
  )
})

test('layout choice: setting, project mapping, then what the files look like', () => {
  const backendFiles = [`${APP}/src/a/handlers/api/v1/X/X.ts`, `${APP}/src/a/services/YService.ts`, `${APP}/infra/stacks/S.ts`]
  const frontendFiles = ['libs/a/ui/src/lib/x/x.component.ts', 'libs/a/ui/src/lib/x/x.component.html', 'libs/a/store/src/lib/a.reducer.ts']
  // no built-in project mapping: any project goes by its files
  assert.equal(chooseLayout(backendFiles, 'acme/parcel-tracker').layout.id, 'backend')
  assert.equal(chooseLayout(backendFiles, 'acme/frontend').layout.id, 'backend', 'no project name is special without a mapping')
  assert.equal(chooseLayout(frontendFiles, 'some/other').layout.id, 'frontend')
  assert.match(chooseLayout(frontendFiles, null).why, /3 frontend-like, 0 backend-like/)
  // a mapping from the setting wins over the heuristic
  const mapped = JSON.stringify({ id: 'frontend', projects: ['acme/web/bookshelf'] })
  assert.equal(
    chooseLayout(backendFiles, 'acme/web/bookshelf', { layoutRules: mapped }).layout.id,
    'frontend',
    'the project mapping wins over the heuristic'
  )
  assert.equal(
    chooseLayout(backendFiles, 'acme/web/bookshelf-admin', { layoutRules: mapped }).layout.id,
    'backend',
    'a plain path maps exactly'
  )
  assert.equal(chooseLayout(frontendFiles, 'acme/parcel-tracker', { layout: 'frontend' }).layout.id, 'frontend')
  assert.match(chooseLayout([], null, { layout: 'nope' }).warnings[0], /not a known layout/)
})

test('layoutRules setting: prepend a rule, map a project, bad JSON and bad regex warn', () => {
  const json = JSON.stringify({
    id: 'backend',
    projects: ['acme/data/warehouse-jobs'],
    prependRules: [{ column: 'repository', dir: '^warehouse$', why: 'our dbt warehouse folder' }]
  })
  const { layouts, warnings } = layoutsFrom(json)
  assert.deepEqual(warnings, [])
  const backend = layouts.find((layout) => layout.id === 'backend')!
  assert.equal(backend.rules.length, BACKEND.rules.length + 1)
  assert.deepEqual(classify({ path: 'apps/x/warehouse/handlers/x.sql', project: 'x', root: 'apps/x' }, backend), {
    column: 'repository',
    why: 'our dbt warehouse folder (warehouse/)'
  })
  assert.equal(chooseLayout(['libs/a/ui/x.component.ts'], 'acme/data/warehouse-jobs', { layoutRules: json }).layout.id, 'backend')
  // a regex project mapping
  assert.equal(
    chooseLayout(['libs/a/ui/x.component.ts'], 'acme/services/billing-api', {
      layoutRules: JSON.stringify({ id: 'backend', projects: ['-api$'] })
    }).layout.id,
    'backend'
  )
  // a brand new layout
  const custom = layoutsFrom(
    JSON.stringify({ id: 'mono', columns: [['all', 'Everything', 0]], cols: [['all'], ['unchanged']], rules: [], fallback: 'all' })
  ).layouts
  assert.equal(
    classify(
      { path: 'a/b.ts', project: '', root: '' },
      custom.find((layout) => layout.id === 'mono')!
    ).column,
    'all'
  )
  assert.match(layoutsFrom('{nope').warnings[0], /not JSON/)
  assert.match(layoutsFrom(JSON.stringify({ id: 'backend', rules: [{ column: 'api', name: '(' }] })).warnings[0], /bad regex/)
})
