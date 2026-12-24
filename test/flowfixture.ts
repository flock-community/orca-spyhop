// A small, made-up backend repository for the Flow tests: an "orders" API with handlers -> services
// -> repositories, a DI container with an interface token, a callback, a logger, CDK-style infra and
// two external packages (one with types in node_modules, one not installed). Base on master, a
// feature branch that changes a service method, adds a function and deletes one.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { findTypescriptDir } from './fixture.ts'

const lines = (...parts: string[]) => parts.join('\n') + '\n'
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
  }).trim()

export const FLOW_BASE: Record<string, string> = {
  'package.json': '{ "name": "orders", "private": true }\n',
  'tsconfig.json':
    JSON.stringify(
      {
        compilerOptions: {
          strict: true,
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'Bundler',
          experimentalDecorators: true,
          skipLibCheck: true,
          types: []
        }
      },
      null,
      2
    ) + '\n',
  'apps/orders-api/project.json': '{ "name": "orders-api" }\n',
  'apps/orders-api/tsconfig.app.json':
    JSON.stringify({ extends: '../../tsconfig.json', include: ['src/**/*.ts'], exclude: ['src/**/*.spec.ts'] }, null, 2) + '\n',
  'apps/orders-api/tsconfig.spec.json': JSON.stringify({ extends: '../../tsconfig.json', include: ['src/**/*.spec.ts'] }, null, 2) + '\n',
  'apps/orders-api/src/di/inject.ts': lines(
    'type Ctor = new (...a: any[]) => any',
    'const registry = new Map<symbol, Ctor>()',
    'export const container = {',
    '  register(token: symbol, provider: { useClass: Ctor }) { registry.set(token, provider.useClass) },',
    '  resolve<T>(cls: new (...a: any[]) => T): T { return new cls() }',
    '}',
    'export function inject(_token: symbol) { return (_t: object, _k: string | symbol | undefined, _i: number) => {} }'
  ),
  'apps/orders-api/src/di/container.ts': lines(
    "import { container } from './inject'",
    "import { ORDER_REPO } from '../repositories/order.repository'",
    "import { DynamoOrderRepository } from '../repositories/dynamo-order.repository'",
    'container.register(ORDER_REPO, { useClass: DynamoOrderRepository })',
    'export { container }'
  ),
  'apps/orders-api/src/shared/logger.ts': lines('export function log(message: string): void {', '  console.log(message)', '}'),
  'apps/orders-api/src/models/order.ts': lines('export interface Order {', '  id: string', '  total: number', '}'),
  'apps/orders-api/src/repositories/order.repository.ts': lines(
    "import type { Order } from '../models/order'",
    'export interface OrderRepository {',
    '  byId(id: string): Order',
    '}',
    "export const ORDER_REPO = Symbol('OrderRepository')"
  ),
  'apps/orders-api/src/repositories/dynamo-order.repository.ts': lines(
    "import type { Order } from '../models/order'",
    "import type { OrderRepository } from './order.repository'",
    "import { DocumentClient } from 'not-installed-db'",
    'export class DynamoOrderRepository implements OrderRepository {',
    '  private readonly db = new DocumentClient()',
    '  byId(id: string): Order {',
    '    this.db.get(id)',
    '    return { id, total: 0 }',
    '  }',
    '}'
  ),
  'apps/orders-api/src/services/notifier.ts': lines(
    'export interface Notifier {',
    '  send(text: string): void',
    '}',
    'export class EmailNotifier implements Notifier {',
    '  send(text: string) { return text.length }',
    '}'
  ),
  'apps/orders-api/src/services/order.service.ts': lines(
    "import { inject } from '../di/inject'",
    "import { ORDER_REPO, type OrderRepository } from '../repositories/order.repository'",
    "import type { Order } from '../models/order'",
    "import type { Notifier } from './notifier'",
    "import { PricingClient } from 'acme-pricing'",
    "import { log } from '../shared/logger'",
    '',
    'function toDto(o: Order) {',
    '  return { id: o.id, total: o.total }',
    '}',
    '',
    'export function oldHelper(): number {',
    '  return 1',
    '}',
    '',
    'export class OrderService {',
    '  constructor(@inject(ORDER_REPO) private readonly repo: OrderRepository, private readonly pricing: PricingClient) {}',
    '',
    '  find(id: string, notifier: Notifier) {',
    '    const order = this.repo.byId(id)',
    '    log(`found ${id}`)',
    '    notifier.send(id)',
    '    return [order].map(toDto)',
    '  }',
    '}'
  ),
  'apps/orders-api/src/handlers/http.ts': lines(
    'export function createHandler(cls: new (...a: any[]) => { handle(id: string): unknown }) {',
    '  return async (id: string) => new cls().handle(id)',
    '}'
  ),
  'apps/orders-api/src/handlers/get-order.handler.ts': lines(
    "import { createHandler } from './http'",
    "import { OrderService } from '../services/order.service'",
    "import { EmailNotifier } from '../services/notifier'",
    'export class GetOrderHandler {',
    '  constructor(private readonly orders: OrderService) {}',
    '  handle(id: string) {',
    '    return this.orders.find(id, new EmailNotifier())',
    '  }',
    '}',
    'export const handler = createHandler(GetOrderHandler)'
  ),
  'apps/orders-api/src/handlers/list-orders.handler.ts': lines(
    "import { log } from '../shared/logger'",
    'export async function listOrders() {',
    "  log('list')",
    '  return []',
    '}'
  ),
  'apps/orders-api/src/infra/orders.stack.ts': lines(
    "import { handler } from '../handlers/get-order.handler'",
    'export function ordersStack() {',
    '  return { entry: handler }',
    '}'
  ),
  'apps/orders-api/src/services/order.service.spec.ts': lines(
    "import { OrderService } from './order.service'",
    'declare const it: (name: string, fn: () => void) => void',
    "it('finds an order', () => {",
    "  new OrderService({ byId: (id: string) => ({ id, total: 1 }) }, { quote: () => 1 } as never).find('1', { send: () => {} })",
    '})'
  )
}

export const FLOW_HEAD: Record<string, string | null> = {
  'apps/orders-api/src/services/order.service.ts': lines(
    "import { inject } from '../di/inject'",
    "import { ORDER_REPO, type OrderRepository } from '../repositories/order.repository'",
    "import type { Order } from '../models/order'",
    "import type { Notifier } from './notifier'",
    "import { PricingClient } from 'acme-pricing'",
    "import { log } from '../shared/logger'",
    '',
    'function toDto(o: Order) {',
    '  return { id: o.id, total: o.total }',
    '}',
    '',
    'export function withDiscount(total: number): number {',
    '  return Math.round(total * 0.9)',
    '}',
    '',
    'export class OrderService {',
    '  constructor(@inject(ORDER_REPO) private readonly repo: OrderRepository, private readonly pricing: PricingClient) {}',
    '',
    '  find(id: string, notifier: Notifier) {',
    '    const order = this.repo.byId(id)',
    '    order.total = withDiscount(this.pricing.quote(order))',
    '    log(`found ${id}`)',
    '    notifier.send(id)',
    '    return [order].map(toDto)',
    '  }',
    '}'
  )
}

const PRICING_DTS = lines('export declare class PricingClient {', '  quote(order: unknown): number', '}')

/** The repository with typescript and the made-up `acme-pricing` package in node_modules (not in Git). */
export function makeFlowRepo() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-flow-'))
  const write = (files: Record<string, string | null>) => {
    for (const [filePath, text] of Object.entries(files)) {
      const abs = path.join(root, filePath)
      if (text === null) fs.rmSync(abs, { force: true })
      else {
        fs.mkdirSync(path.dirname(abs), { recursive: true })
        fs.writeFileSync(abs, text)
      }
    }
  }
  git(root, 'init', '-q', '-b', 'master')
  fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), 'node_modules/\n')
  write(FLOW_BASE)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'base')
  const base = git(root, 'rev-parse', 'HEAD')
  git(root, 'checkout', '-q', '-b', 'feat/discount')
  write(FLOW_HEAD)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'discount')
  const head = git(root, 'rev-parse', 'HEAD')
  const nodeModules = path.join(root, 'node_modules')
  fs.mkdirSync(path.join(nodeModules, 'acme-pricing'), { recursive: true })
  fs.writeFileSync(
    path.join(nodeModules, 'acme-pricing', 'package.json'),
    '{ "name": "acme-pricing", "version": "1.0.0", "types": "index.d.ts" }\n'
  )
  fs.writeFileSync(path.join(nodeModules, 'acme-pricing', 'index.d.ts'), PRICING_DTS)
  const tsDir = findTypescriptDir()
  if (tsDir) fs.symlinkSync(tsDir, path.join(nodeModules, 'typescript'), 'dir')
  return {
    root,
    base,
    head,
    branch: 'feat/discount',
    git: (...args: string[]) => git(root, ...args),
    dispose: () => fs.rmSync(root, { recursive: true, force: true })
  }
}
