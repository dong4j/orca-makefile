/** Orca Node worker. Only the explicit run request creates or focuses a terminal. */
import type { OrcaWorkerApi } from 'orca/worker'
import { makeCommand, terminalTitle, validateTarget } from './command.ts'
import { resolveMakefile, scanMakefiles, scopeFor } from './files.ts'
import { indexMakefile } from './makefile.ts'
import { getCheckouts, makeCatalog, type Catalog } from './projects.ts'
import type { CheckoutRef } from './protocol.ts'

export default function activate(orca: OrcaWorkerApi): void {
  let snapshot: Promise<Catalog> | undefined

  function loadCatalog(): Promise<Catalog> {
    return Promise.all([
      orca.host.call('project.list'),
      orca.host.call('workspace.list'),
      orca.host.call('workspace.readContext'),
    ]).then(([projects, workspaces, active]) => makeCatalog(projects, workspaces, active?.workspaceId))
  }

  function refreshCatalog(): Promise<Catalog> {
    const pending = loadCatalog()
    snapshot = pending
    void pending.catch(() => { if (snapshot === pending) snapshot = undefined })
    return pending
  }

  async function projectContents(catalog: Promise<Catalog>, projectKey: string, signal: AbortSignal) {
    const { projects, activeId } = await catalog
    const project = projects.get(projectKey)
    if (!project) throw new Error('项目已移除或隐藏。请刷新。')
    return { project, ...await getCheckouts(project, activeId, signal) }
  }

  async function checkout(catalog: Promise<Catalog>, ref: CheckoutRef, signal: AbortSignal) {
    const { items, project } = await projectContents(catalog, ref?.projectKey, signal)
    const match = items.find((item) => item.view.key === ref.checkoutKey)
    if (!match) throw new Error('检出已删除或不再登记。请刷新。')
    return { scope: scopeFor(match, items), project }
  }

  orca.panels.handle('makefile.catalog', async () => (await refreshCatalog()).view)
  orca.panels.handle('makefile.project', async (ref, { signal }) => {
    const result = await projectContents(snapshot ?? refreshCatalog(), ref?.projectKey, signal)
    return { checkouts: result.items.map(({ view }) => view), activeCheckoutKey: result.activeCheckoutKey }
  })
  orca.panels.handle('makefile.scan', async (ref, { signal }) => {
    const { scope } = await checkout(snapshot ?? refreshCatalog(), ref, signal)
    return scanMakefiles(scope, signal)
  })
  orca.panels.handle('makefile.targets', async (ref, { signal }) => {
    const { scope } = await checkout(snapshot ?? refreshCatalog(), ref, signal)
    const file = await resolveMakefile(scope, ref.file)
    const index = await indexMakefile(scope, file, signal)
    return { ...index, runnable: !!scope.checkout.terminalWorkspaceId }
  })
  orca.panels.handle('makefile.run', async (ref, { signal }) => {
    validateTarget(ref?.target)
    if (typeof ref.manual !== 'boolean') throw new Error('目标选择无效。')
    // The catalog and Git registry can change after the panel selected a file.
    const { scope, project } = await checkout(refreshCatalog(), ref, signal)
    const { terminalWorkspaceId, view } = scope.checkout
    if (!terminalWorkspaceId) throw new Error('此项目没有可用的本机 Orca 终端工作区。')
    const file = await resolveMakefile(scope, ref.file)
    if (!ref.manual) {
      const { targets } = await indexMakefile(scope, file, signal)
      if (!targets.some(({ name }) => name === ref.target)) throw new Error('目标已变更。请刷新。')
    }
    await resolveMakefile(scope, ref.file)
    signal.throwIfAborted()
    const title = terminalTitle(project.view.name, view.kind === 'main' ? `主检出 ${view.context}` : view.context, ref.target)
    const command = makeCommand(file.path, ref.target)
    const { terminalId } = await orca.host.call('terminal.create', { workspaceId: terminalWorkspaceId, title, command })
    // A focus failure does not undo the new terminal or justify starting another make process.
    const { focused } = await orca.host.call('terminal.focus', { terminalId }).catch(() => ({ focused: false }))
    return { terminalId, title, focused }
  })
}
