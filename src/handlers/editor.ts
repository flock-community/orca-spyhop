// Worker handlers for Orca's editor: the review in an editor tab (a .spyhop pointer file inside the
// workspace, opened by this plugin's custom editor) and opening a file of the workspace at a line.
import fs from 'node:fs'
import nodePath from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import { ReviewError } from '../core/exec.ts'
import { findRemote, resolveRepo } from '../core/load.ts'
import { differsFromRev } from '../core/fetch.ts'
import { defaultCliRun, findOrcaCli, openInOrca } from '../core/open.ts'
import type { HandlerContext, HandlerKit } from './context.ts'

/** Registers mr.openTab (with its palette command) and mr.openFile. */
export function registerEditorHandlers(orca: OrcaWorkerApi, context: HandlerContext, kit: HandlerKit) {
  const { settings, wrap } = kit
  // ---------- editor tab: a .spyhop pointer inside the workspace, opened by this plugin's editor ----------
  const manifest = () => {
    try {
      return JSON.parse(fs.readFileSync(nodePath.join(context.pluginRoot, 'orca-plugin.json'), 'utf8')) as {
        contributes?: { customEditors?: { extensions?: string[] }[]; commands?: { id: string }[] }
      }
    } catch {
      return {}
    }
  }
  const hasTabEditor = () => (manifest().contributes?.customEditors ?? []).some((editor) => editor.extensions?.includes('.spyhop'))
  /** Last source shown per workspace, for the palette command. */
  const lastSource = new Map<string, { mode: string; mr: number | null }>()
  context.onLoaded?.((workspaceId, mode, requestNumber) => lastSource.set(workspaceId, { mode, mr: requestNumber }))
  async function openTab(input: { workspaceId?: string | null; mode?: string; mr?: number | null; baseRef?: string | null }) {
    if (!hasTabEditor())
      throw new ReviewError(
        'no_tab_editor',
        'This build has no editor tab yet (it needs the .spyhop custom editor, which the owner approves).'
      )
    const workspace = await context.resolveWorkspace(orca, input?.workspaceId)
    if (!workspace.id) throw new ReviewError('no_workspace', 'No workspace id to point the tab at.')
    const run = await context.runner()
    const repo = resolveRepo(workspace.path, run)
    const mode = ['auto', 'mr', 'branch'].includes(String(input?.mode)) ? String(input?.mode) : 'auto'
    const requestNumber = Number.isInteger(input?.mr) && (input!.mr as number) > 0 ? (input!.mr as number) : null
    const remote = findRemote(repo.root, run, (await context.remoteOpts?.()) ?? {})
    const slug = (text: string) =>
      text
        .replace(/[^A-Za-z0-9._-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 60) || 'review'
    const name = `${slug(remote?.projectPath.split('/').pop() ?? nodePath.basename(repo.root))}-${requestNumber ? `${remote?.provider === 'github' ? 'pr' : 'mr'}${requestNumber}` : `branch-${slug(repo.branch ?? 'head')}`}.spyhop`
    // inside the workspace (Orca opens files of a workspace), in a folder that ignores itself
    const dir = nodePath.join(workspace.path, '.spyhop')
    fs.mkdirSync(dir, { recursive: true })
    const ignore = nodePath.join(dir, '.gitignore')
    if (!fs.existsSync(ignore)) fs.writeFileSync(ignore, '# Spyhop editor-tab pointers (Orca plugin Spyhop); ignored by Git\n*\n')
    const file = nodePath.join(dir, name)
    const pointer = {
      kind: 'spyhop',
      version: 1,
      workspaceId: workspace.id,
      mode: requestNumber && mode === 'auto' ? 'mr' : mode,
      mr: requestNumber,
      baseRef: input?.baseRef ?? null,
      workspace: workspace.name
    }
    fs.writeFileSync(file, JSON.stringify(pointer, null, 2) + '\n')
    const all = await settings()
    const cli =
      context.deps.orcaCli !== undefined && context.deps.orcaCli !== null
        ? context.deps.orcaCli.exe
        : findOrcaCli(typeof all.orcaCliPath === 'string' && all.orcaCliPath.trim() ? all.orcaCliPath.trim() : null)
    const result = await openInOrca({
      workspaceId: workspace.id,
      workspacePath: workspace.path,
      absolutePath: file,
      cliPath: cli,
      cliRun: context.deps.orcaCli?.run ?? defaultCliRun,
      host: (method, params) => orca.host.call(method as never, params as never) as Promise<unknown>,
      mode: all.openWith === 'plugin-api' ? 'plugin-api' : 'auto'
    })
    orca.log(`mr.openTab ${file}: ${result.opened ? `opened via ${result.via}` : result.message}`)
    return { opened: result.opened, path: file, pointer, message: result.message ?? null }
  }
  orca.panels.handle('mr.openTab', wrap(openTab) as never)
  if ((manifest().contributes?.commands ?? []).some((command) => command.id === 'spyhop.openTab')) {
    orca.commands?.register('spyhop.openTab', async () => {
      const focused = await orca.host.call('workspace.readContext', {}).catch(() => null)
      const id = focused?.workspaceId ?? null
      const workspace = id ? await context.resolveWorkspace(orca, id).catch(() => null) : null
      const last = workspace?.id ? lastSource.get(workspace.id) : undefined
      const result = await openTab({ workspaceId: workspace?.id ?? id, mode: last?.mode ?? 'auto', mr: last?.mr ?? null }).catch(
        (error) => ({
          opened: false,
          message: (error as Error).message,
          path: ''
        })
      )
      return result.opened
        ? `Opened the Spyhop tab (${nodePath.basename(result.path)}).`
        : `Could not open the Spyhop tab: ${result.message}`
    })
  }

  // ---------- open in editor ----------
  orca.panels.handle('mr.openFile', async ({ workspaceId, path: rel, line, head }) => {
    try {
      const workspace = await context.resolveWorkspace(orca, workspaceId)
      const run = await context.runner()
      const root = resolveRepo(workspace.path, run).root
      const all = await settings()
      const cli =
        context.deps.orcaCli !== undefined && context.deps.orcaCli !== null
          ? context.deps.orcaCli.exe
          : findOrcaCli(typeof all.orcaCliPath === 'string' && all.orcaCliPath.trim() ? all.orcaCliPath.trim() : null)
      const result = await openInOrca({
        workspaceId: workspace.id ?? workspaceId ?? '',
        workspacePath: workspace.path,
        absolutePath: nodePath.join(root, rel),
        line: line ?? null,
        cliPath: cli,
        cliRun: context.deps.orcaCli?.run ?? defaultCliRun,
        host: (method, params) => orca.host.call(method as never, params as never) as Promise<unknown>,
        mode: all.openWith === 'plugin-api' ? 'plugin-api' : 'auto'
      })
      // the checkout's file may not be the MR head's version (checkout behind, local edits, other branch)
      if (result.opened && head && /^[0-9a-f]{7,40}$/.test(head)) {
        const diff = differsFromRev(run, root, head, rel)
        if (diff)
          Object.assign(result, {
            differs: true,
            message: `${result.message} Note: the file in your checkout differs from the head version (${head.slice(0, 8)}), so lines may not match the diff.`
          })
      }
      orca.log(
        `mr.openFile ${rel}${line ? `:${line}` : ''}: ${result.opened ? `opened via ${result.via}` : `failed (${result.code}): ${result.message}`}`
      )
      return result
    } catch (error) {
      const err = error as { code?: string; message?: string }
      return { opened: false, code: err.code ?? 'failed', message: String(err.message ?? error) }
    }
  })
}
