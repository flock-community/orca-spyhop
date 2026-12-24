// The pop-out server (127.0.0.1 only, per-session token, Host / Origin checks, CSP, the same worker
// handlers, posts as server-sent events, stop on deactivate / idle) and the editor-tab pointer.
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import * as main from '../src/worker.ts'
import { CSP, Popout, sameToken } from '../src/core/popout.ts'
import { pointerFrom } from '../src/view/logic.js'
import { makeRun } from '../src/core/exec.ts'
import { fakeGlab, makeFixtureRepo } from './fixture.ts'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
type Res = { status: number; headers: http.IncomingHttpHeaders; body: string }
function request(
  port: number,
  requestPath: string,
  options: { method?: string; host?: string; origin?: string; headers?: Record<string, string>; body?: unknown } = {}
): Promise<Res> {
  return new Promise((resolve, reject) => {
    const headers: Record<string, string> = {
      host: options.host ?? `127.0.0.1:${port}`,
      ...(options.origin ? { origin: options.origin } : {}),
      ...(options.headers ?? {})
    }
    const clientRequest = http.request(
      { host: '127.0.0.1', port, path: requestPath, method: options.method ?? 'GET', headers },
      (response) => {
        let body = ''
        response.on('data', (chunk) => (body += chunk))
        response.on('end', () => resolve({ status: response.statusCode ?? 0, headers: response.headers, body }))
      }
    )
    clientRequest.on('error', reject)
    if (options.body !== undefined) clientRequest.write(JSON.stringify(options.body))
    clientRequest.end()
  })
}
const api = (port: number, token: string, operation: string, body: unknown, extra: { origin?: string | null; header?: boolean } = {}) =>
  request(port, `/${token}/api/${operation}`, {
    method: 'POST',
    origin: extra.origin === null ? undefined : (extra.origin ?? `http://127.0.0.1:${port}`),
    headers: { 'content-type': 'application/json', ...(extra.header === false ? {} : { 'x-spyhop': '1' }) },
    body
  })

test('pop-out server: 127.0.0.1 only, token on every URL, Host and Origin checked, CSP, only src/ files', async () => {
  const handlers = new Map<string, any>([['mr.echo', async (input: unknown, context: any) => ({ input, panel: context.panel.id })]])
  const store = new Map<string, unknown>()
  const opened: string[] = []
  const popout = new Popout({
    root,
    handlers,
    storage: { get: async (key) => store.get(key) ?? null, set: async (key, value) => void store.set(key, value) },
    settings: { get: async () => ({ headCheckMinutes: 2 }) },
    openExternal: (url) => opened.push(url),
    log: () => {}
  })
  const { url, port } = await popout.open({
    surface: 'popout',
    workspaceId: 'ws-1',
    mode: 'mr',
    mr: 7,
    theme: { mode: 'dark', tokens: { '--orca-background': '#000' } }
  })
  try {
    assert.equal(popout.address?.address, '127.0.0.1', 'bound to the loopback address only')
    const match = /^http:\/\/127\.0\.0\.1:(\d+)\/([A-Za-z0-9_-]{32})\/src\/panel\.html$/.exec(url)
    assert.ok(match, url)
    const token = match![2]
    // the page: boot data and the shim injected; strict headers
    const page = await request(port, `/${token}/src/panel.html`)
    assert.equal(page.status, 200)
    assert.equal(page.headers['content-security-policy'], CSP)
    assert.match(CSP, /default-src 'none'.*script-src 'self'.*connect-src 'self'.*frame-ancestors 'none'/)
    assert.equal(page.headers['referrer-policy'], 'no-referrer', 'the token never leaks in a Referer')
    assert.equal(page.headers['cache-control'], 'no-store')
    assert.equal(page.headers['access-control-allow-origin'], undefined, 'no CORS')
    assert.match(
      page.body,
      /<meta name="spyhop-boot" content="\{&quot;surface&quot;:&quot;popout&quot;,&quot;workspaceId&quot;:&quot;ws-1&quot;/
    )
    assert.ok(page.body.indexOf('popout-shim.js') < page.body.indexOf('type="module"'), 'the shim runs before the page')
    assert.equal((await request(port, `/${token}/src/view/main.js`)).status, 200)
    const shim = await request(port, `/${token}/src/view/popout-shim.js`)
    assert.ok(!/https?:\/\//.test(shim.body.replace(/window\.orca/g, '')), 'the shim only calls relative URLs')
    // missing / wrong token, foreign Host (DNS rebinding), foreign Origin
    assert.equal((await request(port, '/src/panel.html')).status, 403)
    assert.equal((await request(port, `/${token.slice(0, -1)}${token.endsWith('x') ? 'y' : 'x'}/src/panel.html`)).status, 403)
    assert.equal((await request(port, `/x${token}/src/panel.html`)).status, 403)
    assert.equal((await request(port, `/${token}/src/panel.html`, { host: `localhost:${port}` })).status, 421)
    assert.equal((await request(port, `/${token}/src/panel.html`, { host: 'evil.example' })).status, 421)
    assert.equal((await request(port, `/${token}/src/panel.html`, { origin: 'http://evil.example' })).status, 403)
    // files outside src/ and other types are not served
    for (const bad of [
      `/${token}/orca-plugin.json`,
      `/${token}/src/../orca-plugin.json`,
      `/${token}/src/%2e%2e/orca-plugin.json`,
      `/${token}/test/popout.test.ts`,
      `/${token}/src/worker.ts`,
      `/${token}/src/core/popout.ts`
    ])
      assert.equal((await request(port, bad)).status, 404, bad)
    // the API: POST, own Origin, the custom header, JSON
    const ok = await api(port, token, 'request', { name: 'mr.echo', input: { a: 1 } })
    assert.equal(ok.status, 200)
    assert.deepEqual(JSON.parse(ok.body).result, { input: { a: 1 }, panel: 'popout' })
    assert.equal((await api(port, token, 'request', { name: 'mr.echo' }, { origin: null })).status, 403, 'API needs an Origin')
    assert.equal((await api(port, token, 'request', { name: 'mr.echo' }, { origin: 'http://evil.example' })).status, 403)
    assert.equal(
      (await api(port, token, 'request', { name: 'mr.echo' }, { header: false })).status,
      403,
      'needs the custom header (forces a CORS preflight elsewhere)'
    )
    assert.equal((await request(port, `/${token}/api/request`, { origin: `http://127.0.0.1:${port}` })).status, 405)
    assert.equal((await api(port, token, 'request', { name: 'nope' })).status, 404)
    // storage, settings, links
    await api(port, token, 'storage', { op: 'set', key: 'theme', value: 'dark' })
    assert.equal(JSON.parse((await api(port, token, 'storage', { op: 'get', key: 'theme' })).body).result, 'dark')
    assert.deepEqual(JSON.parse((await api(port, token, 'settings', { key: null })).body).result, { headCheckMinutes: 2 })
    assert.equal((await api(port, token, 'open', { url: 'file:///etc/passwd' })).status, 400)
    await api(port, token, 'open', { url: 'https://gitlab.example.invalid/x' })
    assert.deepEqual(opened, ['https://gitlab.example.invalid/x'])
    assert.ok(sameToken(token, token) && !sameToken(token, token + 'x'))
  } finally {
    await popout.stop()
  }
  await assert.rejects(request(port, '/x'), /ECONNREFUSED/)
})

test('pop-out server: posts arrive as events; idle with no window stops it', async () => {
  const popout = new Popout({
    root,
    handlers: new Map(),
    storage: { get: async () => null, set: async () => null },
    settings: { get: async () => ({}) },
    openExternal: () => {},
    log: () => {},
    idleMs: 300
  })
  const { url, port } = await popout.open({
    surface: 'popout',
    workspaceId: null,
    mode: 'auto',
    mr: null,
    theme: { mode: 'light', tokens: {} }
  })
  const token = url.split('/')[3]
  const got: string[] = []
  await new Promise<void>((resolve) => {
    const clientRequest = http.request(
      { host: '127.0.0.1', port, path: `/${token}/api/events`, headers: { host: `127.0.0.1:${port}` } },
      (response) => {
        response.on('data', (chunk) => {
          got.push(String(chunk))
          if (String(chunk).includes('mr.progress')) {
            clientRequest.destroy()
            resolve()
          }
        })
        setTimeout(() => popout.broadcast('mr.progress', { stage: 'Fetching' }), 50)
      }
    )
    clientRequest.end()
  })
  assert.ok(got.join('').includes('"event":"mr.progress","payload":{"stage":"Fetching"}'))
  // the window went away: after the idle time the server stops by itself
  for (let i = 0; i < 40 && popout.running; i++) await new Promise((resolve) => setTimeout(resolve, 50))
  assert.equal(popout.running, false)
})

test('worker: pop out opens the browser at the local URL, runs the same handlers, stops on deactivate', async () => {
  const opened: string[] = []
  main.deps.openUrl = (url) => opened.push(url)
  main.deps.run = fakeGlab(makeRun(), {}).run
  main.deps.cacheDir = null
  const host = mockHost({ results: { 'workspace.readContext': null, 'workspace.list': { workspaces: [], truncated: false } } })
  const worker = await mountWorker(main, { host })
  // the server's port, read after the finally block (the server must be gone by then)
  let port: number
  try {
    const answer = (await worker.request('mr.popout.open', {
      workspaceId: 'w1',
      mode: 'mr',
      mr: 5,
      theme: { mode: 'dark', tokens: { '--orca-background': '#111', '--evil': 'x', background: 'y' } }
    })) as any
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.deepEqual(opened, [answer.url])
    port = Number(new URL(answer.url).port)
    const token = new URL(answer.url).pathname.split('/')[1]
    const page = await request(port, new URL(answer.url).pathname)
    assert.match(
      page.body,
      /&quot;tokens&quot;:\{&quot;--orca-background&quot;:&quot;#111&quot;\}/,
      'only --orca-* theme tokens are passed on'
    )
    const surfaces = await api(port, token, 'request', { name: 'mr.surfaces', input: null })
    const hasTab = (JSON.parse(fs.readFileSync(path.join(root, 'orca-plugin.json'), 'utf8')).contributes.customEditors ?? []).length > 0
    assert.deepEqual(JSON.parse(surfaces.body).result, {
      popout: true,
      editorTab: hasTab,
      popoutRunning: true,
      flow: true,
      flowCollapseAbove: 250,
      flowDocs: 'https://github.com/flock-community/orca-spyhop#flow-alpha'
    })
    const again = (await worker.request('mr.popout.open', {})) as any
    assert.equal(new URL(again.url).port, String(port), 'one server, reused')
  } finally {
    await worker.deactivate()
    main.deps.openUrl = undefined
    main.deps.run = null
    main.deps.cacheDir = undefined
  }
  await assert.rejects(request(port, '/x'), /ECONNREFUSED/)
})

test('editor tab: pointer file inside the workspace (ignored by Git), opened with the Orca CLI; refused without the custom editor', async () => {
  const fixtureRepo = makeFixtureRepo({ typescript: false })
  const tabRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-tabbuild-'))
  const manifest = JSON.parse(fs.readFileSync(path.join(root, 'orca-plugin.json'), 'utf8'))
  manifest.contributes.customEditors = [{ id: 'spyhop-tab', title: 'Spyhop', extensions: ['.spyhop'], entry: 'src/panel.html' }]
  fs.writeFileSync(path.join(tabRoot, 'orca-plugin.json'), JSON.stringify(manifest))
  const cli: string[][] = []
  main.deps.orcaCli = { exe: '/fake/orca', run: (_executable, args) => (cli.push(args), '{"ok":true,"result":{"opened":true}}') }
  main.deps.run = fakeGlab(makeRun(), {}).run
  main.deps.cacheDir = null
  const id = `repo-1::${fixtureRepo.root}`
  const host = mockHost({
    results: {
      'workspace.readContext': { workspaceId: id, branch: fixtureRepo.branch, displayName: 'fixture', terminals: [] },
      'workspace.list': {
        workspaces: [{ id, kind: 'worktree', name: 'fixture', path: fixtureRepo.root, branch: fixtureRepo.branch, hostId: 'local' }],
        truncated: false
      }
    }
  })
  try {
    // a build without the custom editor: refused, nothing written
    const noTabRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'spyhop-notab-'))
    const manifest0 = JSON.parse(fs.readFileSync(path.join(root, 'orca-plugin.json'), 'utf8'))
    delete manifest0.contributes.customEditors
    fs.writeFileSync(path.join(noTabRoot, 'orca-plugin.json'), JSON.stringify(manifest0))
    main.deps.pluginRoot = noTabRoot
    let worker = await mountWorker(main, { host })
    const refused = (await worker.request('mr.openTab', { workspaceId: id, mode: 'mr', mr: 7 })) as any
    assert.equal(refused.ok, false)
    assert.equal(refused.error.code, 'no_tab_editor')
    assert.equal(fs.existsSync(path.join(fixtureRepo.root, '.spyhop')), false)
    assert.equal(((await worker.request('mr.surfaces', null)) as any).editorTab, false)
    await worker.deactivate()
    // the editor-tab build
    main.deps.pluginRoot = tabRoot
    worker = await mountWorker(main, { host })
    assert.equal(((await worker.request('mr.surfaces', null)) as any).editorTab, true)
    const answer = (await worker.request('mr.openTab', { workspaceId: id, mode: 'mr', mr: 7 })) as any
    assert.equal(answer.ok, true, JSON.stringify(answer.error))
    assert.equal(answer.opened, true)
    assert.equal(answer.path, path.join(fixtureRepo.root, '.spyhop', 'web-mr7.spyhop'))
    const pointer = JSON.parse(fs.readFileSync(answer.path, 'utf8'))
    assert.deepEqual(pointerFrom(pointer), { workspaceId: id, mode: 'mr', mr: 7 }, 'the tab opens the right MR')
    assert.deepEqual(cli[0], ['file', 'open', answer.path, '--worktree', `id:${id}`, '--focus', '--json'])
    assert.equal(
      execFileSync('git', ['status', '--porcelain'], { cwd: fixtureRepo.root, encoding: 'utf8' }),
      '',
      'Git does not see the pointer folder'
    )
    await worker.deactivate()
  } finally {
    main.deps.orcaCli = undefined
    main.deps.pluginRoot = undefined
    main.deps.run = null
    main.deps.cacheDir = undefined
    fixtureRepo.dispose()
    fs.rmSync(tabRoot, { recursive: true, force: true })
    for (const dir of fs.readdirSync(os.tmpdir()).filter((name) => name.startsWith('spyhop-notab-')))
      fs.rmSync(path.join(os.tmpdir(), dir), { recursive: true, force: true })
  }
})

test('pointer: what a .spyhop file or the pop-out boot data says', () => {
  assert.deepEqual(pointerFrom('{"workspaceId":"w","mode":"mr","mr":42}'), { workspaceId: 'w', mode: 'mr', mr: 42 })
  assert.deepEqual(pointerFrom({ workspaceId: 'w', mode: 'branch', mr: null }), { workspaceId: 'w', mode: 'branch', mr: null })
  assert.deepEqual(
    pointerFrom({ workspaceId: 'w', mode: 'mr' }),
    { workspaceId: 'w', mode: 'auto', mr: null },
    'mr mode without a number: the branch MR'
  )
  assert.deepEqual(pointerFrom({ workspaceId: 'w', mode: 'evil', mr: -1 }), { workspaceId: 'w', mode: 'auto', mr: null })
  assert.equal(pointerFrom('not json'), null)
  assert.equal(pointerFrom('{}'), null)
  assert.equal(pointerFrom(null), null)
})
