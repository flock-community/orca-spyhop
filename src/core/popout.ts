// "Pop out": the review page in a normal browser window, served by the worker on 127.0.0.1 only.
// Every URL carries a random per-session token (/<token>/...), compared in constant time; the Host
// must be 127.0.0.1:<port> (no DNS rebinding) and an Origin, when sent, this server's own (required
// on API calls, with a custom header, so other sites cannot post to it); no CORS headers; a strict
// CSP; no caching; no referrer. The page is the panel's own (src/panel.html + src/view) with a small
// shim for `window.orca` that calls this server, which runs the same worker handlers. The server
// stops with the worker, on stop(), or after an idle time with no window connected.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'

export type Handler = (
  input: unknown,
  context: { panel: { id: string; surface: 'panel'; contributionId: string }; signal: AbortSignal }
) => unknown
export type PopoutDeps = {
  /** The plugin folder: files are served from its src/ only. */
  root: string
  handlers: Map<string, Handler>
  storage: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<unknown>
    delete?(key: string): Promise<unknown>
    keys?(): Promise<string[]>
  }
  settings: { get(key?: string): Promise<unknown> }
  openExternal: (url: string) => void
  log: (message: string) => void
  idleMs?: number
}
export type Boot = {
  surface: 'popout'
  workspaceId: string | null
  mode: string
  mr: number | null
  theme: { mode: 'light' | 'dark'; tokens: Record<string, string> }
}

export const PANEL_ID = 'popout'
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8'
}
export const CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'"
const SHIM = `// Stand-in for Orca's frame API in the popped-out window: everything goes to this local server.
(() => {
  const meta = document.querySelector('meta[name="spyhop-boot"]')
  const boot = JSON.parse(meta ? meta.content : '{}')
  const api = (p, body, timeoutMs) => {
    const ac = new AbortController()
    const t = setTimeout(() => ac.abort(), timeoutMs || 120000)
    return fetch('../api/' + p, { method: 'POST', headers: { 'content-type': 'application/json', 'x-spyhop': '1' }, body: JSON.stringify(body ?? null), signal: ac.signal, credentials: 'same-origin' })
      .then(async (r) => { const j = await r.json(); if (!r.ok) throw Object.assign(new Error(j.error || r.statusText), { code: j.code || 'failed' }); return j.result })
      .catch((e) => { throw e.name === 'AbortError' ? Object.assign(new Error('timed out'), { code: 'timeout' }) : e })
      .finally(() => clearTimeout(t))
  }
  const listeners = {}
  let es = null
  const events = () => {
    if (es) return
    es = new EventSource('../api/events')
    es.onmessage = (m) => { try { const { event, payload } = JSON.parse(m.data); (listeners['post:' + event] || []).forEach((f) => f(payload)) } catch {} }
  }
  // the theme captured when the window popped out
  const root = document.documentElement
  root.classList.add(boot.theme && boot.theme.mode === 'dark' ? 'dark' : 'light')
  for (const [k, v] of Object.entries((boot.theme && boot.theme.tokens) || {})) if (/^--orca-[a-z0-9-]+$/.test(k)) root.style.setProperty(k, String(v))
  window.__spyhopBoot = boot
  window.orca = {
    api: { major: 1, minor: 10 },
    locale: navigator.language || 'en',
    surface: 'popout',
    on(event, fn) {
      ;(listeners[event] = listeners[event] || []).push(fn)
      if (event === 'workspace.changed' && boot.workspaceId) setTimeout(() => fn({ context: { workspaceId: boot.workspaceId, branch: '', displayName: '', terminals: [] } }), 0)
      return { dispose() {} }
    },
    plugin: {
      request: (name, input, opts) => api('request', { name, input: input ?? null }, opts && opts.timeoutMs),
      on(event, fn) { events(); (listeners['post:' + event] = listeners['post:' + event] || []).push(fn); return { dispose() {} } }
    },
    storage: { get: (k) => api('storage', { op: 'get', key: k }), set: (k, v) => api('storage', { op: 'set', key: k, value: v }), delete: (k) => api('storage', { op: 'delete', key: k }), keys: () => api('storage', { op: 'keys' }), onDidChange: () => ({ dispose() {} }) },
    settings: { get: (k) => api('settings', { key: k ?? null }), set: async () => { throw new Error('read-only here') }, onDidChange: () => ({ dispose() {} }) },
    shell: { openExternal: (url) => api('open', { url }).then(() => ({ opened: true })) },
    host: { call: async (m) => { throw Object.assign(new Error('not available in the popped-out window: ' + m), { code: 'unknown_method' }) } }
  }
})()
`

const sha256 = (text: string) => createHash('sha256').update(text).digest()
/** Constant-time compare (hashes first, so lengths never leak or throw). */
export const sameToken = (left: string, right: string) => timingSafeEqual(sha256(left), sha256(right))
const escapeAttribute = (text: string) => text.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;')

/** The pop-out server: serves the panel's own files and its requests on 127.0.0.1 behind a per-session token. */
export class Popout {
  private server: http.Server | null = null
  private token = ''
  private port = 0
  private boot: Boot | null = null
  private clients = new Set<http.ServerResponse>()
  private lastActivity = Date.now()
  private idleTimer: ReturnType<typeof setInterval> | null = null
  private deps: PopoutDeps
  constructor(deps: PopoutDeps) {
    this.deps = deps
  }

  get running() {
    return !!this.server
  }
  get address() {
    return this.server ? (this.server.address() as { address: string; port: number }) : null
  }

  /** Starts (or reuses) the server and returns the page URL with the token. */
  async open(boot: Boot): Promise<{ url: string; port: number }> {
    this.boot = boot
    if (!this.server) await this.start()
    this.lastActivity = Date.now()
    return { url: `http://127.0.0.1:${this.port}/${this.token}/src/panel.html`, port: this.port }
  }

  private async start() {
    this.token = randomBytes(24).toString('base64url')
    const server = http.createServer(
      (request, response) =>
        void this.handle(request, response).catch((error) => this.fail(response, 500, String((error as Error).message)))
    )
    server.headersTimeout = 15_000
    server.requestTimeout = 300_000
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    this.server = server
    this.port = (server.address() as { port: number }).port
    const idle = this.deps.idleMs ?? 30 * 60_000
    this.idleTimer = setInterval(
      () => {
        if (!this.clients.size && Date.now() - this.lastActivity > idle) {
          this.deps.log('pop-out server idle: stopping')
          void this.stop()
        }
      },
      Math.min(60_000, Math.max(50, idle / 4))
    )
    this.idleTimer.unref?.()
    this.deps.log(`pop-out server on 127.0.0.1:${this.port}`)
  }

  async stop() {
    if (this.idleTimer) clearInterval(this.idleTimer)
    this.idleTimer = null
    for (const client of this.clients) client.end()
    this.clients.clear()
    const server = this.server
    this.server = null
    this.token = ''
    if (server) await new Promise<void>((resolve) => server.close(() => resolve()))
  }

  /** A worker post (progress, risk progress) for the popped-out window. */
  broadcast(event: string, payload: unknown) {
    const data = `data: ${JSON.stringify({ event, payload })}\n\n`
    for (const client of this.clients) client.write(data)
  }

  private headers(type: string) {
    return {
      'content-type': type,
      'content-security-policy': CSP,
      'x-content-type-options': 'nosniff',
      'x-frame-options': 'DENY',
      'referrer-policy': 'no-referrer',
      'cache-control': 'no-store',
      'cross-origin-opener-policy': 'same-origin',
      'cross-origin-resource-policy': 'same-origin'
    }
  }
  private fail(response: http.ServerResponse, code: number, message: string) {
    if (response.headersSent) return response.end()
    response.writeHead(code, this.headers('application/json')).end(JSON.stringify({ error: message }))
  }

  private async handle(request: http.IncomingMessage, response: http.ServerResponse) {
    const self = `127.0.0.1:${this.port}`
    // DNS rebinding: only our own host name; cross-site: only our own origin
    if (request.headers.host !== self) return this.fail(response, 421, 'wrong host')
    const origin = request.headers.origin
    if (origin !== undefined && origin !== `http://${self}`) return this.fail(response, 403, 'wrong origin')
    const url = new URL(request.url ?? '/', `http://${self}`)
    const [token, ...rest] = url.pathname.split('/').filter(Boolean)
    if (!token || !this.token || !sameToken(decodeURIComponent(token), this.token)) return this.fail(response, 403, 'bad token')
    this.lastActivity = Date.now()
    const sub = rest.join('/')
    if (sub.startsWith('api/')) {
      if (sub === 'api/events' && request.method === 'GET') return this.events(request, response)
      if (request.method !== 'POST') return this.fail(response, 405, 'POST only')
      if (
        origin === undefined ||
        request.headers['x-spyhop'] !== '1' ||
        !String(request.headers['content-type'] ?? '').startsWith('application/json')
      )
        return this.fail(response, 403, 'not from the review page')
      const body = await readBody(request, 4 << 20)
      return this.api(sub.slice(4), body, response)
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return this.fail(response, 405, 'GET only')
    if (sub === 'src/view/popout-shim.js') return response.writeHead(200, this.headers(MIME['.js'])).end(SHIM)
    // static files: src/ only, known types, no way out of the folder
    const file = path.resolve(this.deps.root, sub)
    const srcDir = path.resolve(this.deps.root, 'src') + path.sep
    if (
      !sub.startsWith('src/') ||
      !file.startsWith(srcDir) ||
      !MIME[path.extname(file)] ||
      !fs.existsSync(file) ||
      !fs.statSync(file).isFile()
    )
      return this.fail(response, 404, 'not found')
    let text = fs.readFileSync(file, 'utf8')
    if (sub === 'src/panel.html') {
      // the boot data as a meta tag (no inline script under the CSP) and the shim before the page's module
      const boot = escapeAttribute(JSON.stringify(this.boot ?? {}))
      text = text
        .replace('<head>', `<head>\n<meta name="spyhop-boot" content="${boot}" />`)
        .replace('<script type="module"', '<script src="./view/popout-shim.js"></script>\n<script type="module"')
    }
    response.writeHead(200, this.headers(MIME[path.extname(file)])).end(request.method === 'HEAD' ? undefined : text)
  }

  private events(request: http.IncomingMessage, response: http.ServerResponse) {
    response.writeHead(200, { ...this.headers('text/event-stream'), connection: 'keep-alive' })
    response.write(': hello\n\n')
    this.clients.add(response)
    request.on('close', () => {
      this.clients.delete(response)
      this.lastActivity = Date.now()
    })
  }

  private async api(operation: string, body: any, response: http.ServerResponse) {
    const ok = (result: unknown) =>
      response.writeHead(200, this.headers('application/json')).end(JSON.stringify({ result: result ?? null }))
    if (operation === 'request') {
      const handler = this.deps.handlers.get(String(body?.name ?? ''))
      if (!handler) return this.fail(response, 404, `unknown_method ${body?.name}`)
      const abort = new AbortController()
      response.on('close', () => abort.abort())
      try {
        return ok(
          await handler(body?.input ?? null, { panel: { id: PANEL_ID, surface: 'panel', contributionId: 'spyhop' }, signal: abort.signal })
        )
      } catch (error) {
        const err = error as { code?: string; message?: string }
        return response
          .writeHead(500, this.headers('application/json'))
          .end(JSON.stringify({ error: String(err.message ?? error), code: err.code ?? 'action_failed' }))
      }
    }
    if (operation === 'storage') {
      const key = String(body?.key ?? '')
      if (body?.op === 'get') return ok(await this.deps.storage.get(key))
      if (body?.op === 'set') return ok(await this.deps.storage.set(key, body.value))
      if (body?.op === 'delete') return ok(await this.deps.storage.delete?.(key))
      if (body?.op === 'keys') return ok((await this.deps.storage.keys?.()) ?? [])
      return this.fail(response, 400, 'bad storage op')
    }
    if (operation === 'settings') return ok(await this.deps.settings.get(body?.key ?? undefined))
    if (operation === 'open') {
      const url = String(body?.url ?? '')
      if (!/^https?:\/\//.test(url)) return this.fail(response, 400, 'only http(s) links')
      this.deps.openExternal(url)
      return ok({ opened: true })
    }
    return this.fail(response, 404, 'unknown api')
  }
}

function readBody(request: http.IncomingMessage, max: number): Promise<unknown> {
  return new Promise((resolve, reject) => {
    let size = 0
    const chunks: Buffer[] = []
    request.on('data', (chunk: Buffer) => {
      size += chunk.length
      if (size > max) {
        reject(new Error('request too large'))
        request.destroy()
      } else chunks.push(chunk)
    })
    request.on('end', () => {
      try {
        resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : null)
      } catch {
        reject(new Error('bad JSON'))
      }
    })
    request.on('error', reject)
  })
}
