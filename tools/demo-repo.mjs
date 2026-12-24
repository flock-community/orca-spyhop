#!/usr/bin/env node
// A made-up demo repository for screenshots, manual checks and demos: "bookshelf", a small Angular / Nx
// (test comment for the Spyhop write check)
// app on a fictional GitLab (gitlab.example.com/acme/bookshelf), with a base on master and a feature
// branch whose MR !42 touches models, store, UI, routes, translations, e2e, config and dependencies,
// so every map column and most change-kind tags show. `demoGitlab()` answers the GET calls the
// worker makes for that MR (list, MR, discussions). With `{ provider: 'github' }` the same repository
// sits on a fictional GitHub Enterprise (github.example.com/acme/bookshelf) as PR #42, and
// `demoGithub()` gives the PR and its review thread for a mocked gh (test/github.ts). Nothing here
// talks to a network.
//
//   node tools/demo-repo.mjs <dir> [--typescript <typescript package dir>] [--github]
import { execFileSync } from 'node:child_process'
import { createRequire } from 'node:module'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export const DEMO = { host: 'gitlab.example.com', projectPath: 'acme/bookshelf', iid: 42, branch: 'feat/reading-list-ratings', projectId: 101 }
export const DEMO_GH = { host: 'github.example.com', projectPath: 'acme/bookshelf', number: 42 }

const lines = (...l) => l.join('\n') + '\n'
const BASE = {
  'package.json': JSON.stringify({ name: 'bookshelf', private: true, scripts: { start: 'nx serve bookshelf', test: 'nx run-many -t test' }, dependencies: { '@angular/core': '19.1.0', '@angular/router': '19.1.0', '@ngrx/signals': '19.0.0', rxjs: '7.8.1' } }, null, 2) + '\n',
  'nx.json': '{ "defaultBase": "master" }\n',
  'tsconfig.base.json': JSON.stringify({ compilerOptions: { strict: true, paths: { '@bookshelf/models': ['libs/bookshelf/models/src/index.ts'], '@bookshelf/store': ['libs/bookshelf/store/src/index.ts'], '@bookshelf/ui': ['libs/bookshelf/ui/src/index.ts'] } } }, null, 2) + '\n',
  'README.md': '# Bookshelf\n\nA demo reading-list app.\n',
  'libs/bookshelf/models/project.json': '{ "name": "bookshelf-models" }\n',
  'libs/bookshelf/models/src/index.ts': "export * from './lib/book.model';\n",
  'libs/bookshelf/models/src/lib/book.model.ts': lines(
    'export interface Book {',
    '  id: string;',
    '  title: string;',
    '  author: string;',
    '  pages: number;',
    '}',
    '',
    "export type Shelf = 'to-read' | 'reading' | 'done';"
  ),
  'libs/bookshelf/store/project.json': '{ "name": "bookshelf-store" }\n',
  'libs/bookshelf/store/src/index.ts': "export * from './lib/reading-list.store';\nexport * from './lib/books.service';\n",
  'libs/bookshelf/store/src/lib/books.service.ts': lines(
    "import { Injectable, inject } from '@angular/core';",
    "import { HttpClient } from '@angular/common/http';",
    "import type { Book } from '@bookshelf/models';",
    '',
    "@Injectable({ providedIn: 'root' })",
    'export class BooksService {',
    '  private readonly http = inject(HttpClient);',
    '',
    '  list() { return this.http.get<Book[]>("/api/books") }',
    '',
    '  byId(id: string) { return this.http.get<Book>(`/api/books/${id}`) }',
    '}'
  ),
  'libs/bookshelf/store/src/lib/reading-list.store.ts': lines(
    "import { computed } from '@angular/core';",
    "import { signalStore, withComputed, withMethods, withState, patchState } from '@ngrx/signals';",
    "import type { Book, Shelf } from '@bookshelf/models';",
    '',
    'type State = { books: Book[]; shelf: Shelf };',
    '',
    'export const ReadingListStore = signalStore(',
    "  withState<State>({ books: [], shelf: 'to-read' }),",
    '  withComputed(({ books }) => ({',
    '    total: computed(() => books().length),',
    '    longReads: computed(() => books().filter((b) => b.pages > 500)),',
    '  })),',
    '  withMethods((store) => ({',
    '    add(book: Book) {',
    '      patchState(store, { books: [...store.books(), book] });',
    '    },',
    '    remove(id: string) {',
    '      patchState(store, { books: store.books().filter((b) => b.id !== id) });',
    '    },',
    '  })),',
    ');'
  ),
  'libs/bookshelf/ui/project.json': '{ "name": "bookshelf-ui" }\n',
  'libs/bookshelf/ui/src/index.ts': "export * from './lib/book-card/book-card.component';\n",
  'libs/bookshelf/ui/src/lib/book-card/book-card.component.ts': lines(
    "import { Component, input, output } from '@angular/core';",
    "import type { Book } from '@bookshelf/models';",
    "import { authorLine } from '../authors.util';",
    '',
    '@Component({',
    "  selector: 'bs-book-card',",
    "  templateUrl: './book-card.component.html',",
    '})',
    'export class BookCardComponent {',
    '  book = input.required<Book>();',
    '  removed = output<string>();',
    '',
    '  byline(): string {',
    '    return authorLine([this.book().author]);',
    '  }',
    '}'
  ),
  'libs/bookshelf/ui/src/lib/book-card/book-card.component.html': lines(
    '<article class="card">',
    '  <h3>{{ book().title }}</h3>',
    '  <p class="by">{{ byline() }}</p>',
    '  <button (click)="removed.emit(book().id)">Remove</button>',
    '</article>'
  ),
  'libs/bookshelf/ui/src/lib/authors.util.ts': lines(
    '/** Joins names. */',
    'export function authorLine(names: string[]): string {',
    "  if (names.length <= 2) return names.join(' & ');",
    "  return `${names[0]} et al.`;",
    '}'
  ),
  'libs/bookshelf/ui/src/i18n/en.json': '{\n  "remove": "Remove",\n  "pages": "{{count}} pages"\n}\n',
  'apps/bookshelf/project.json': '{ "name": "bookshelf" }\n',
  'apps/bookshelf/src/app/app.routes.ts': lines(
    "import type { Routes } from '@angular/router';",
    '',
    'export const routes: Routes = [',
    "  { path: '', loadComponent: () => import('./pages/reading-list.page').then((m) => m.ReadingListPage) },",
    '];'
  ),
  'apps/bookshelf/src/app/pages/reading-list.page.ts': lines(
    "import { Component, inject } from '@angular/core';",
    "import { ReadingListStore } from '@bookshelf/store';",
    "import { BookCardComponent } from '@bookshelf/ui';",
    '',
    '@Component({',
    "  selector: 'bs-reading-list-page',",
    '  imports: [BookCardComponent],',
    '  providers: [ReadingListStore],',
    "  template: `@for (b of store.books(); track b.id) { <bs-book-card [book]=\"b\" (removed)=\"store.remove($event)\" /> }`,",
    '})',
    'export class ReadingListPage {',
    '  readonly store = inject(ReadingListStore);',
    '}'
  ),
  'apps/bookshelf-e2e/project.json': '{ "name": "bookshelf-e2e" }\n',
  'apps/bookshelf-e2e/src/e2e/reading-list.cy.ts': lines(
    "describe('reading list', () => {",
    "  it('removes a book', () => {",
    "    cy.visit('/');",
    "    cy.get('bs-book-card').first().contains('Remove').click();",
    "    cy.get('bs-book-card').should('have.length', 2);",
    '  });',
    '});'
  )
}

const HEAD = {
  'package.json': JSON.stringify({ name: 'bookshelf', private: true, scripts: { start: 'nx serve bookshelf', test: 'nx run-many -t test', e2e: 'nx e2e bookshelf-e2e' }, dependencies: { '@angular/core': '19.2.0', '@angular/router': '19.2.0', '@ngrx/signals': '19.0.0', rxjs: '7.8.1' } }, null, 2) + '\n',
  'libs/bookshelf/models/src/index.ts': "export * from './lib/book.model';\nexport * from './lib/rating';\n",
  'libs/bookshelf/models/src/lib/book.model.ts': lines(
    "import type { Rating } from './rating';",
    '',
    'export interface Book {',
    '  id: string;',
    '  title: string;',
    '  authors: string[];',
    '  pages: number;',
    '  rating?: Rating;',
    '}',
    '',
    "export type Shelf = 'to-read' | 'reading' | 'done';"
  ),
  'libs/bookshelf/models/src/lib/rating.ts': lines(
    'export type Rating = 1 | 2 | 3 | 4 | 5;',
    '',
    'export function isRating(n: number): n is Rating {',
    '  return Number.isInteger(n) && n >= 1 && n <= 5;',
    '}'
  ),
  // formatting only: quotes, line breaks, semicolons
  'libs/bookshelf/store/src/lib/books.service.ts': lines(
    "import { Injectable, inject } from '@angular/core';",
    "import { HttpClient } from '@angular/common/http';",
    "import type { Book } from '@bookshelf/models';",
    '',
    "@Injectable({ providedIn: 'root' })",
    'export class BooksService {',
    '  private readonly http = inject(HttpClient);',
    '',
    '  list() {',
    "    return this.http.get<Book[]>('/api/books');",
    '  }',
    '',
    '  byId(id: string) {',
    '    return this.http.get<Book>(`/api/books/${id}`);',
    '  }',
    '}'
  ),
  'libs/bookshelf/store/src/lib/reading-list.store.ts': lines(
    "import { computed } from '@angular/core';",
    "import { signalStore, withComputed, withMethods, withState, patchState } from '@ngrx/signals';",
    "import { isRating, type Book, type Shelf } from '@bookshelf/models';",
    '',
    'type State = { books: Book[]; shelf: Shelf };',
    '',
    'export const ReadingListStore = signalStore(',
    "  withState<State>({ books: [], shelf: 'to-read' }),",
    '  withComputed(({ books }) => ({',
    '    total: computed(() => books().length),',
    '    longReads: computed(() => books().filter((b) => b.pages >= 400)),',
    '    favourites: computed(() => books().filter((b) => (b.rating ?? 0) >= 4)),',
    '  })),',
    '  withMethods((store) => ({',
    '    add(book: Book) {',
    '      patchState(store, { books: [...store.books(), book] });',
    '    },',
    '    remove(id: string) {',
    '      patchState(store, { books: store.books().filter((b) => b.id !== id) });',
    '    },',
    '    rate(id: string, rating: number) {',
    '      if (!isRating(rating)) return;',
    '      patchState(store, { books: store.books().map((b) => (b.id === id ? { ...b, rating } : b)) });',
    '    },',
    '  })),',
    ');'
  ),
  'libs/bookshelf/ui/src/index.ts': "export * from './lib/book-card/book-card.component';\nexport * from './lib/rating-stars/rating-stars.component';\n",
  'libs/bookshelf/ui/src/lib/book-card/book-card.component.ts': lines(
    "import { Component, input, output } from '@angular/core';",
    "import type { Book } from '@bookshelf/models';",
    "import { authorLine } from '../format-authors.util';",
    "import { RatingStarsComponent } from '../rating-stars/rating-stars.component';",
    '',
    '@Component({',
    "  selector: 'bs-book-card',",
    '  imports: [RatingStarsComponent],',
    "  templateUrl: './book-card.component.html',",
    '})',
    'export class BookCardComponent {',
    '  book = input.required<Book>();',
    '  removed = output<string>();',
    '  rated = output<number>();',
    '',
    '  byline(): string {',
    '    return authorLine(this.book().authors);',
    '  }',
    '}'
  ),
  'libs/bookshelf/ui/src/lib/book-card/book-card.component.html': lines(
    '<article class="card">',
    '  <h3>{{ book().title }}</h3>',
    '  <p class="by">{{ byline() }}</p>',
    '  <bs-rating-stars [value]="book().rating ?? 0" (picked)="rated.emit($event)" />',
    '  <button (click)="removed.emit(book().id)">Remove</button>',
    '</article>'
  ),
  'libs/bookshelf/ui/src/lib/rating-stars/rating-stars.component.ts': lines(
    "import { Component, computed, input, output } from '@angular/core';",
    '',
    '@Component({',
    "  selector: 'bs-rating-stars',",
    '  template: `@for (s of stars(); track $index) { <button (click)="picked.emit($index + 1)">{{ s }}</button> }`,',
    '})',
    'export class RatingStarsComponent {',
    '  value = input(0);',
    '  picked = output<number>();',
    "  stars = computed(() => [1, 2, 3, 4, 5].map((n) => (n <= this.value() ? '★' : '☆')));",
    '}'
  ),
  'libs/bookshelf/ui/src/lib/rating-stars/rating-stars.component.spec.ts': lines(
    "describe('RatingStarsComponent', () => {",
    "  it('shows five stars', () => {",
    '    expect([1, 2, 3, 4, 5].length).toBe(5);',
    '  });',
    '});'
  ),
  // renamed, with a better doc comment
  'libs/bookshelf/ui/src/lib/authors.util.ts': null,
  'libs/bookshelf/ui/src/lib/format-authors.util.ts': lines(
    '/**',
    ' * The author line under a title: "A & B" for one or two names, "A et al." for more.',
    ' */',
    'export function authorLine(names: string[]): string {',
    "  if (names.length <= 2) return names.join(' & ');",
    "  return `${names[0]} et al.`;",
    '}'
  ),
  'libs/bookshelf/ui/src/i18n/en.json': '{\n  "remove": "Remove",\n  "pages": "{{count}} pages",\n  "rate": "Rate this book",\n  "favourites": "Favourites"\n}\n',
  'apps/bookshelf/src/app/app.routes.ts': lines(
    "import type { Routes } from '@angular/router';",
    '',
    'export const routes: Routes = [',
    "  { path: '', loadComponent: () => import('./pages/reading-list.page').then((m) => m.ReadingListPage) },",
    "  { path: 'favourites', loadComponent: () => import('./pages/reading-list.page').then((m) => m.ReadingListPage), data: { only: 'favourites' } },",
    '];'
  ),
  'apps/bookshelf/src/app/pages/reading-list.page.ts': lines(
    "import { Component, inject } from '@angular/core';",
    "import { ReadingListStore } from '@bookshelf/store';",
    "import { BookCardComponent } from '@bookshelf/ui';",
    '',
    '@Component({',
    "  selector: 'bs-reading-list-page',",
    '  imports: [BookCardComponent],',
    '  providers: [ReadingListStore],',
    "  template: `@for (b of store.books(); track b.id) { <bs-book-card [book]=\"b\" (removed)=\"store.remove($event)\" (rated)=\"store.rate(b.id, $event)\" /> }`,",
    '})',
    'export class ReadingListPage {',
    '  readonly store = inject(ReadingListStore);',
    '}'
  ),
  'apps/bookshelf-e2e/src/e2e/reading-list.cy.ts': lines(
    "describe('reading list', () => {",
    "  it('removes a book', () => {",
    "    cy.visit('/');",
    "    cy.get('bs-book-card').first().contains('Remove').click();",
    "    cy.get('bs-book-card').should('have.length', 2);",
    '  });',
    '',
    "  it('rates a book', () => {",
    "    cy.visit('/');",
    "    cy.get('bs-rating-stars button').eq(3).click();",
    "    cy.get('bs-rating-stars').first().should('contain.text', '★★★★☆');",
    '  });',
    '});'
  )
}

const ENV = { ...process.env, GIT_AUTHOR_NAME: 'Demo Author', GIT_AUTHOR_EMAIL: 'demo@example.com', GIT_COMMITTER_NAME: 'Demo Author', GIT_COMMITTER_EMAIL: 'demo@example.com', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' }
const git = (cwd, ...args) => execFileSync('git', args, { cwd, encoding: 'utf8', env: ENV }).trim()
function write(root, files) {
  for (const [p, text] of Object.entries(files)) {
    const abs = path.join(root, p)
    if (text === null) fs.rmSync(abs, { force: true })
    else {
      fs.mkdirSync(path.dirname(abs), { recursive: true })
      fs.writeFileSync(abs, text)
    }
  }
}

/** A TypeScript package for the demo's symbols: the argument, SPYHOP_TYPESCRIPT, or Node's resolution from here. */
export function typescriptDir(explicit) {
  for (const c of [explicit, process.env.SPYHOP_TYPESCRIPT]) if (c && fs.existsSync(path.join(c, 'package.json'))) return c
  try {
    return path.dirname(createRequire(path.join(process.cwd(), 'x.js')).resolve('typescript/package.json'))
  } catch {
    return null
  }
}

/** Creates the demo repository in `dir` (must not exist or be empty). Returns its SHAs. */
export function makeDemoRepo(dir, opts = {}) {
  fs.mkdirSync(dir, { recursive: true })
  if (fs.readdirSync(dir).length) throw new Error(`${dir} is not empty`)
  const root = fs.realpathSync(dir)
  git(root, 'init', '-q', '-b', 'master')
  write(root, BASE)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'Reading list with book cards')
  const base = git(root, 'rev-parse', 'HEAD')
  git(root, 'checkout', '-q', '-b', DEMO.branch)
  write(root, HEAD)
  git(root, 'add', '-A')
  git(root, 'commit', '-q', '-m', 'Rate books on the reading list')
  const head = git(root, 'rev-parse', 'HEAD')
  git(root, 'remote', 'add', 'origin', opts.provider === 'github' ? `git@${DEMO_GH.host}:${DEMO_GH.projectPath}.git` : `git@${DEMO.host}:${DEMO.projectPath}.git`)
  git(root, 'update-ref', 'refs/remotes/origin/master', base)
  git(root, 'update-ref', `refs/remotes/origin/${DEMO.branch}`, head)
  fs.writeFileSync(path.join(root, '.git', 'info', 'exclude'), 'node_modules/\n')
  const ts = typescriptDir(opts.typescript)
  if (ts) {
    fs.mkdirSync(path.join(root, 'node_modules'), { recursive: true })
    fs.symlinkSync(ts, path.join(root, 'node_modules', 'typescript'), 'dir')
  }
  return { root, base, head, typescript: ts }
}

/** Answers for the worker's glab GET calls on the demo MR (open MR list, the MR, its discussions). */
export function demoGitlab(repo) {
  const webBase = `https://${DEMO.host}/${DEMO.projectPath}`
  const mr = {
    id: 7001, iid: DEMO.iid, project_id: DEMO.projectId, title: 'Rate books on the reading list',
    description: 'Readers can rate a book from one to five stars on its card. Adds a Favourites route that lists books rated four or more.\n\n- `Book.author` becomes `authors: string[]`\n- new `RatingStarsComponent`',
    state: 'opened', draft: false, source_branch: DEMO.branch, target_branch: 'master', web_url: `${webBase}/-/merge_requests/${DEMO.iid}`,
    author: { username: 'alex.demo', name: 'Alex Demo' }, sha: repo.head,
    diff_refs: { base_sha: repo.base, head_sha: repo.head, start_sha: repo.base }
  }
  const position = { base_sha: repo.base, head_sha: repo.head, start_sha: repo.base, position_type: 'text', old_path: 'libs/bookshelf/store/src/lib/reading-list.store.ts', new_path: 'libs/bookshelf/store/src/lib/reading-list.store.ts', new_line: 11, old_line: null }
  const discussions = [
    {
      id: 'd1'.padEnd(40, 'a'),
      notes: [
        { id: 8001, body: 'Is 400 pages the new threshold on purpose? The issue said 500.', author: { username: 'robin.demo', name: 'Robin Demo' }, created_at: '2026-12-20T09:12:00Z', resolvable: true, resolved: false, system: false, position },
        { id: 8002, body: 'Yes, product asked for 400 in the last refinement.', author: { username: 'alex.demo', name: 'Alex Demo' }, created_at: '2026-12-20T10:03:00Z', resolvable: true, resolved: false, system: false, position }
      ]
    }
  ]
  return (endpoint) => {
    const p = `projects/${encodeURIComponent(DEMO.projectPath)}/merge_requests`
    if (!endpoint.startsWith(p)) return undefined
    const rest = endpoint.slice(p.length)
    if (rest.startsWith('?')) return [mr]
    if (rest === `/${DEMO.iid}` || rest.startsWith(`/${DEMO.iid}?`)) return mr
    if (rest.startsWith(`/${DEMO.iid}/discussions`)) return discussions
    return undefined
  }
}

/** The demo as GitHub PR #42: the pull request and its one review thread, for a mocked gh. */
export function demoGithub(repo) {
  const web = `https://${DEMO_GH.host}/${DEMO_GH.projectPath}`
  const pr = {
    number: DEMO_GH.number, node_id: 'PR_demo42', title: 'Rate books on the reading list',
    body: 'Readers can rate a book from one to five stars on its card. Adds a Favourites route that lists books rated four or more.\n\n- `Book.author` becomes `authors: string[]`\n- new `RatingStarsComponent`',
    state: 'open', draft: false, html_url: `${web}/pull/${DEMO_GH.number}`, user: { login: 'alex-demo' },
    head: { ref: DEMO.branch, sha: repo.head, label: `acme:${DEMO.branch}`, repo: { full_name: DEMO_GH.projectPath, owner: { login: 'acme' } } },
    base: { ref: 'master', sha: repo.base, repo: { id: 101, full_name: DEMO_GH.projectPath } }
  }
  const threads = [
    {
      id: 'PRRT_demo1', isResolved: false, isOutdated: false, path: 'libs/bookshelf/store/src/lib/reading-list.store.ts', line: 11, startLine: null, diffSide: 'RIGHT', startDiffSide: null, subjectType: 'LINE',
      comments: { nodes: [
        { id: 'PRRC_demo1', databaseId: 8001, body: 'Is 400 pages the new threshold on purpose? The issue said 500.', createdAt: '2026-12-20T09:12:00Z', state: 'SUBMITTED', author: { login: 'robin-demo', name: 'Robin Demo' } },
        { id: 'PRRC_demo2', databaseId: 8002, body: 'Yes, product asked for 400 in the last refinement.', createdAt: '2026-12-20T10:03:00Z', state: 'SUBMITTED', author: { login: 'alex-demo', name: 'Alex Demo' } }
      ] }
    }
  ]
  const issueComments = [{ id: 8100, body: 'Screenshots of the stars are in the issue.', created_at: '2026-12-19T16:40:00Z', user: { login: 'alex-demo' } }]
  return { pr, threads, issueComments }
}

/** A mocked risk analysis of the demo MR (what `--risk mock` answers in --demo): made up, not a model's output. */
export const DEMO_RISK = {
  summary: 'Two changes deserve a close look: the long-read threshold in the store moved, and Book.author became authors[], which breaks every reader of the old field.',
  files: {
    'libs/bookshelf/store/src/lib/reading-list.store.ts': { risk: 'high', findings: [
      { severity: 'high', lines: { start: 11, end: 12, side: 'new' }, title: 'Long-read threshold lowered to 400 pages', risk: 'Books of 400 to 500 pages now show up as long reads, and favourites use the same filter style.', why: 'The filter changed from b.pages > 500 to b.pages >= 400.', check: 'Confirm the new threshold in the ticket, and look at the longReads snapshot in reading-list.store.spec.ts.', confidence: 'high', kind: 'logic' },
      { severity: 'medium', lines: { start: 21, end: 24, side: 'new' }, title: 'rate() drops invalid ratings silently', risk: 'A wrong value from the UI is lost without any message or log.', why: 'if (!isRating(rating)) return; has no else branch.', check: 'Check what RatingStarsComponent can emit, and whether the UI should show an error.', confidence: 'medium', kind: 'logic' }
    ] },
    'libs/bookshelf/models/src/lib/book.model.ts': { risk: 'high', findings: [
      { severity: 'high', lines: { start: 6, end: 6, side: 'new' }, title: 'Book.author replaced by authors[]', risk: 'Stored books and API responses that still send author no longer render a byline.', why: 'author: string is removed and authors: string[] is required.', check: 'Look up the /api/books response in the catalog service and any saved reading lists for the old field.', confidence: 'high', kind: 'api' }
    ] },
    'apps/bookshelf/src/app/app.routes.ts': { risk: 'medium', findings: [
      { severity: 'medium', lines: { start: 5, end: 5, side: 'new' }, title: 'Favourites route shows all books', risk: 'The page never reads data.only, so /favourites lists every book.', why: 'ReadingListPage is reused with data: { only: "favourites" }.', check: 'Search ReadingListPage for ActivatedRoute data; nothing reads it yet.', confidence: 'medium', kind: 'logic' }
    ] },
    'libs/bookshelf/ui/src/lib/rating-stars/rating-stars.component.ts': { risk: 'medium', findings: [
      { severity: 'medium', lines: { start: 5, end: 5, side: 'new' }, title: 'Star buttons have no accessible label', risk: 'Screen readers announce only the star characters.', why: 'The buttons contain only ★ / ☆.', check: 'Add an aria-label such as "Rate 4 of 5" and check with a screen reader.', confidence: 'high', kind: 'other' }
    ] },
    'package.json': { risk: 'low', findings: [
      { severity: 'low', lines: { start: 10, end: 11, side: 'new' }, title: 'Angular minor upgrade', risk: 'A minor upgrade (19.1 to 19.2); no breaking changes expected.', why: 'Both @angular packages move together.', check: 'Run the e2e suite once.', confidence: 'medium', kind: 'other' }
    ] }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2]
  if (!dir) {
    console.error('usage: node tools/demo-repo.mjs <dir> [--typescript <dir>] [--github]')
    process.exit(1)
  }
  const i = process.argv.indexOf('--typescript')
  const github = process.argv.includes('--github')
  const r = makeDemoRepo(path.resolve(dir), { typescript: i > 0 ? process.argv[i + 1] : undefined, provider: github ? 'github' : 'gitlab' })
  console.log(JSON.stringify({ ...r, ...DEMO, ...(github ? DEMO_GH : {}) }, null, 2))
}
