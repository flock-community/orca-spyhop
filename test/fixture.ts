// Builds a small, made-up Nx-style Git repository (an Angular shop) with a base commit on master and a feature branch, for the
// model, load and worker tests. Everything happens in a fresh temp folder.
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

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

function write(root: string, files: Record<string, string | null>) {
  for (const [filePath, text] of Object.entries(files)) {
    const abs = path.join(root, filePath)
    if (text === null) fs.rmSync(abs, { force: true })
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, text)
    }
  }
}

/** A TypeScript compiler on this machine for the tests: SPYHOP_TYPESCRIPT, ./node_modules, Node's
 *  resolution from here, then the global npm root. */
export function findTypescriptDir(): string | null {
  // TypeScript 5 / 6 only: 7 (the native compiler) has no lib/typescript.js and no compiler API
  const isTypescriptDir = (candidate: string | null | undefined) =>
    !!candidate && fs.existsSync(path.join(candidate, 'lib', 'typescript.js'))
  const candidates = [process.env.SPYHOP_TYPESCRIPT, path.join(process.cwd(), 'node_modules', 'typescript')].filter(Boolean) as string[]
  for (const candidate of candidates) if (isTypescriptDir(candidate)) return candidate
  try {
    const dir = path.dirname(createRequire(path.join(process.cwd(), 'x.js')).resolve('typescript/package.json'))
    if (isTypescriptDir(dir)) return dir
  } catch {
    // not resolvable from here
  }
  try {
    const global = path.join(
      execFileSync('npm', ['root', '-g'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(),
      'typescript'
    )
    if (isTypescriptDir(global)) return global
  } catch {
    // no npm
  }
  return null
}

const BASE: Record<string, string> = {
  'package.json': '{ "name": "fixture", "private": true }\n',
  'tsconfig.base.json':
    JSON.stringify(
      {
        compilerOptions: { paths: { '@shop/models': ['libs/shop/models/src/index.ts'], '@shop/store': ['libs/shop/store/src/index.ts'] } }
      },
      null,
      2
    ) + '\n',
  'libs/shop/models/project.json': '{ "name": "shop-models" }\n',
  'libs/shop/models/src/index.ts': "export * from './lib/item';\n",
  'libs/shop/models/src/lib/item.ts': [
    'export interface Item {',
    '  id: string;',
    '  name: string;',
    '}',
    '',
    "export type Kind = 'a' | 'b';",
    ''
  ].join('\n'),
  'libs/shop/store/project.json': '{ "name": "shop-store" }\n',
  'libs/shop/store/src/index.ts': "export * from './lib/item.actions';\n",
  'libs/shop/store/src/lib/item.actions.ts': [
    "import { createActionGroup, props } from '@ngrx/store';",
    "import { Item } from '@shop/models';",
    '',
    'export const ItemActions = createActionGroup({',
    "  source: 'Item',",
    '  events: {',
    "    'Load': props<{ id: string }>(),",
    '  },',
    '});',
    ''
  ].join('\n'),
  'libs/shop/store/src/lib/old-helper.ts': 'export function oldHelper(): number {\n  return 1;\n}\n',
  'libs/shop/ui/project.json': '{ "name": "shop-ui" }\n',
  'libs/shop/ui/src/lib/price.util.ts': [
    'export function formatPrice(value: number): string {',
    '  return `${value.toFixed(2)} EUR`;',
    '}',
    '',
    'export function roundPrice(value: number): number {',
    '  return Math.round(value);',
    '}',
    ''
  ].join('\n'),
  'README.md': '# fixture\n'
}

const HEAD: Record<string, string | null> = {
  'libs/shop/models/src/lib/item.ts': [
    'export interface Item {',
    '  id: string;',
    '  name: string | null;',
    '  price: number;',
    '}',
    '',
    "export type Kind = 'a' | 'b';",
    ''
  ].join('\n'),
  'libs/shop/store/src/lib/item.actions.ts': [
    "import { createActionGroup, props } from '@ngrx/store';",
    "import { Item } from '@shop/models';",
    '',
    'export const ItemActions = createActionGroup({',
    "  source: 'Item',",
    '  events: {',
    "    'Load': props<{ id: string }>(),",
    "    'Loaded': props<{ item: Item }>(),",
    '  },',
    '});',
    ''
  ].join('\n'),
  'libs/shop/store/src/lib/item.selectors.ts': [
    "import { createSelector } from '@ngrx/store';",
    "import type { Item } from '@shop/models';",
    '',
    'export const selectItems = createSelector((s: { items: Item[] }) => s.items, (items) => items);',
    ''
  ].join('\n'),
  'libs/shop/store/src/lib/old-helper.ts': null,
  'libs/shop/ui/src/lib/item-card.component.ts': [
    "import { Component, inject, input, output } from '@angular/core';",
    "import { Item } from '@shop/models';",
    "import { formatPrice } from './money.util';",
    '',
    '@Component({',
    "  selector: 'shop-item-card',",
    "  templateUrl: './item-card.component.html',",
    '})',
    'export class ItemCardComponent {',
    '  item = input.required<Item>();',
    '  picked = output<string>();',
    '  private readonly svc = inject(Object);',
    '  price(): string {',
    '    return formatPrice(this.item().price);',
    '  }',
    '}',
    ''
  ].join('\n'),
  'libs/shop/ui/src/lib/item-card.component.html': '<div class="card">{{ item().name }} <b>{{ price() }}</b></div>\n',
  'libs/shop/ui/src/lib/item-card.component.spec.ts': [
    "describe('ItemCardComponent', () => {",
    "  it('shows the price', () => {",
    '    expect(1).toBe(1);',
    '  });',
    '});',
    ''
  ].join('\n'),
  // renamed with one changed line
  'libs/shop/ui/src/lib/price.util.ts': null,
  'libs/shop/ui/src/lib/money.util.ts': [
    'export function formatPrice(value: number): string {',
    '  return `€ ${value.toFixed(2)}`;',
    '}',
    '',
    'export function roundPrice(value: number): number {',
    '  return Math.round(value);',
    '}',
    ''
  ].join('\n'),
  'libs/shop/ui/src/i18n/fr.json': '{ "price": "Prix" }\n',
  'apps/shop-e2e/src/e2e/shop/steps.cy.ts': [
    "import { Given, Then } from '@badeball/cypress-cucumber-preprocessor';",
    '',
    "Given('the shop is open', () => {",
    "  cy.visit('/');",
    '});',
    '',
    "Then('I see {int} items', (n: number) => {",
    "  cy.get('.card').should('have.length', n);",
    '});',
    '',
    "Cypress.Commands.add('pickItem', (id: string) => {",
    '  cy.get(`#${id}`).click();',
    '});',
    ''
  ].join('\n')
}

export type Fixture = { root: string; base: string; head: string; branch: string; dispose(): void }

/** master (base) and feat/shop-items (head), with origin pointing at a GitLab-style URL. */
export function makeFixtureRepo(options: { typescript?: boolean } = {}): Fixture {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-fixture-')))
  git(root, 'init', '-q', '-b', 'master')
  write(root, BASE)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'base')
  const base = git(root, 'rev-parse', 'HEAD').trim()
  git(root, 'checkout', '-q', '-b', 'feat/shop-items')
  write(root, HEAD)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'feature')
  const head = git(root, 'rev-parse', 'HEAD').trim()
  // origin/master as a remote-tracking ref, without any network
  git(root, 'remote', 'add', 'origin', 'git@gitlab.example.invalid:shop/web.git')
  git(root, 'update-ref', 'refs/remotes/origin/master', base)
  if (options.typescript !== false) {
    const tsDir = findTypescriptDir()
    if (tsDir) {
      fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
      fs.symlinkSync(tsDir, path.join(root, 'node_modules', 'typescript'), 'dir')
    }
  }
  return { root, base, head, branch: 'feat/shop-items', dispose: () => fs.rmSync(root, { recursive: true, force: true }) }
}

export function shortstat(root: string, base: string, head: string) {
  const out = git(root, 'diff', '--shortstat', `${base}...${head}`).trim()
  const match = /(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(out)
  return { text: out, files: Number(match?.[1] ?? 0), add: Number(match?.[2] ?? 0), del: Number(match?.[3] ?? 0) }
}

/** A runner that answers `glab api` from a table and runs real git. */
export function fakeGlab(real: (cmd: string, args: string[], cwd: string) => string, answers: Record<string, unknown | Error>) {
  const calls: string[][] = []
  const fetches: string[][] = []
  const run = (cmd: string, args: string[], cwd: string) => {
    // never the network in tests: a fetch is recorded and "succeeds" with nothing new
    if (cmd === 'git' && args[0] === 'fetch') {
      fetches.push(args)
      return ''
    }
    if (cmd !== 'glab') return real(cmd, args, cwd)
    calls.push(args)
    const endpoint = args[args.length - 1]
    for (const [pattern, answer] of Object.entries(answers)) {
      if (endpoint.includes(pattern)) {
        if (answer instanceof Error) throw answer
        return JSON.stringify(answer)
      }
    }
    throw new Error(`glab: 404 Not Found (${endpoint})`)
  }
  return { run, calls, fetches }
}
