// Import edges beyond the root tsconfig paths: pnpm workspace packages (a made-up Node backend
// importing a client package of the same monorepo), barrel files followed to the declaring file (or not, with showBarrels), nested
// tsconfig paths, and internal imports that resolve to nothing listed under `unresolved`.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { assert, test } from 'orca/testing'
import { makeRun } from '../src/core/exec.ts'
import { loadTypescript, makeModel, resolveRepo, resolveTarget } from '../src/core/load.ts'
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
const write = (root: string, files: Record<string, string>) => {
  for (const [filePath, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, filePath)), { recursive: true })
    fs.writeFileSync(path.join(root, filePath), text)
  }
}

const PKG = 'libs/clients/carrier'
const BASE: Record<string, string> = {
  'package.json': '{ "name": "parcel-platform", "private": true }\n',
  'pnpm-workspace.yaml': `packages:\n  - apps/parcel-tracker\n  - ${PKG}\n`,
  'tsconfig.base.json':
    '{ "compilerOptions": { /* comments are fine */ "paths": { "@parcel-tracker/*": ["apps/parcel-tracker/src/*"] } } }\n',
  [`${PKG}/package.json`]: JSON.stringify(
    {
      name: '@acme/carrier-client',
      main: './dist/src/index.js',
      types: './dist/src/index.d.ts',
      exports: {
        '.': { 'acme-source': './src/index.ts', import: './dist/src/index.js', require: './dist/src/index.js' },
        './di': { 'acme-source': './src/di.ts', import: './dist/src/di.js' },
        './package.json': './package.json'
      }
    },
    null,
    2
  ),
  [`${PKG}/src/index.ts`]: "export * from './CarrierRestClient';\nexport * from './CarrierQueueClient';\n",
  [`${PKG}/src/CarrierRestClient.ts`]: 'export class CarrierRestClient {}\n',
  [`${PKG}/src/CarrierQueueClient.ts`]: 'export class CarrierQueueClient {\n  run(): number {\n    return 1;\n  }\n}\n',
  [`${PKG}/src/di.ts`]: 'export const TOKEN = Symbol("x");\n',
  'apps/parcel-tracker/package.json': '{ "name": "@acme/parcel-tracker", "dependencies": { "@acme/carrier-client": "workspace:*" } }\n',
  'apps/parcel-tracker/src/tracking/models.ts': 'export interface Parcel { id: string }\n',
  // a nested tsconfig with its own paths, for files under apps/parcel-tracker only
  'apps/parcel-tracker/tsconfig.json':
    '{ "extends": "../../tsconfig.base.json", "compilerOptions": { "baseUrl": ".", "paths": { "~models": ["src/tracking/models.ts"] } } }\n'
}
const SERVICE = 'apps/parcel-tracker/src/tracking/services/GetParcelStatusService.ts'
const HEAD: Record<string, string> = {
  [SERVICE]: [
    'import { CarrierQueueClient } from "@acme/carrier-client";',
    'import { TOKEN } from "@acme/carrier-client/di";',
    'import type { Parcel } from "~models";',
    'import { Logger } from "@aws-lambda-powertools/logger";',
    'import { readFileSync } from "node:fs";',
    'import { gone } from "./does-not-exist";',
    'import { nothing } from "@acme/not-a-package";',
    'import { alsoGone } from "@parcel-tracker/tracking/missing";',
    '',
    'export class GetParcelStatusService {',
    '  constructor(private readonly carrier: CarrierQueueClient) {}',
    '  get(p: Parcel): unknown {',
    '    return [TOKEN, p, Logger, readFileSync, gone, nothing, alsoGone];',
    '  }',
    '}',
    ''
  ].join('\n')
}

function repo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-imports-'))
  git(root, 'init', '-q', '-b', 'master')
  write(root, BASE)
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'base')
  git(root, 'checkout', '-qb', 'feat/parcel-status')
  write(root, HEAD)
  git(root, 'add', '-A')
  git(root, 'commit', '-qm', 'service')
  git(root, 'update-ref', 'refs/remotes/origin/master', 'master')
  return root
}

function build(root: string, showBarrels = false) {
  const tsDir = findTypescriptDir()!
  fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
  if (!fs.existsSync(path.join(root, 'node_modules', 'typescript')))
    fs.symlinkSync(tsDir, path.join(root, 'node_modules', 'typescript'), 'dir')
  const run = makeRun()
  const repo = resolveRepo(root, run)
  const target = resolveTarget({ mode: 'branch' }, repo, null, run)
  return makeModel(repo.root, target, loadTypescript(repo.root).ts, run, { showBarrels })
}

test('workspace package import: edge to the declaring file through the barrel; subpath export; nested tsconfig paths; unresolved listed', () => {
  if (!findTypescriptDir()) {
    console.log('SKIP: no TypeScript found; set SPYHOP_TYPESCRIPT')
    return
  }
  const root = repo()
  try {
    const model = build(root)
    const svc = model.files.find((file) => file.path === SERVICE)!
    assert.ok(svc)
    const targets = model.edges
      .filter((edge) => edge.from === svc.id)
      .map((edge) => {
        const target = model.external.find((node) => node.id === edge.to) ?? model.files.find((file) => file.id === edge.to)
        return [target?.path, edge.kind]
      })
    assert.deepEqual(targets.sort(), [
      ['apps/parcel-tracker/src/tracking/models.ts', 'type-import'],
      [`${PKG}/src/CarrierQueueClient.ts`, 'import'],
      [`${PKG}/src/di.ts`, 'import']
    ])
    const lambda = model.edges.find((edge) => model.external.find((node) => node.id === edge.to)?.path.endsWith('CarrierQueueClient.ts'))!
    assert.deepEqual(lambda.names, ['CarrierQueueClient (via @acme/carrier-client)'])
    // npm packages and node builtins are not "unresolved"; internal-looking misses are
    assert.deepEqual(model.unresolved.map((entry) => entry.spec).sort(), [
      './does-not-exist',
      '@acme/not-a-package',
      '@parcel-tracker/tracking/missing'
    ])
    assert.match(model.unresolved.find((entry) => entry.spec === '@acme/not-a-package')!.why, /no workspace package/)
    // showBarrels: through the package's index.ts instead
    const viaIndex = build(root, true)
    const service = viaIndex.files.find((file) => file.path === SERVICE)!
    const viaIndexTargets = viaIndex.edges
      .filter((edge) => edge.from === service.id)
      .map((edge) => viaIndex.external.find((node) => node.id === edge.to)?.path)
    assert.ok(viaIndexTargets.includes(`${PKG}/src/index.ts`))
    assert.ok(!viaIndexTargets.includes(`${PKG}/src/CarrierQueueClient.ts`))
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})
