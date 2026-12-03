/** Resolve Orca projects to local checkout roots and their owning terminal workspaces. */
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { lstat, realpath, stat } from 'node:fs/promises'
import { basename, isAbsolute } from 'node:path'
import { promisify } from 'node:util'
import type { HostMethods } from 'orca/host'
import type { CatalogView, CheckoutView, ProjectView } from './protocol.ts'

const exec = promisify(execFile)
type ProjectRow = HostMethods['project.list']['result']['projects'][number]
type WorkspaceRow = HostMethods['workspace.list']['result']['workspaces'][number]

type Project = {
  view: ProjectView
  path: string
  workspaces: WorkspaceRow[]
}

export type Checkout = {
  view: CheckoutView
  root: string
  terminalWorkspaceId?: string
}

export type ProjectCheckouts = { items: Checkout[]; activeCheckoutKey: string | null }

export type Catalog = {
  view: CatalogView
  projects: Map<string, Project>
  activeId?: string
}

export function keyFor(...parts: (string | number)[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
}

function hostKey(host: string | null): string {
  return host ?? 'local'
}

function isLocal(host: string | null, path: string): boolean {
  return hostKey(host) === 'local' && isAbsolute(path) && !path.startsWith('//')
}

function workspaceMatches(row: WorkspaceRow, activeId: string | undefined): boolean {
  return !!activeId && (row.id === activeId || `${row.kind}:${row.id}` === activeId)
}

/** Match by project ID and host first. Folder contexts without a project row have their own root. */
export function makeCatalog(
  projects: HostMethods['project.list']['result'],
  workspaces: HostMethods['workspace.list']['result'],
  activeId: string | undefined,
): Catalog {
  const known = new Map<string, ProjectRow>()
  const assigned = new Map<string, WorkspaceRow[]>()
  const folderPaths = new Map<string, string>()
  const visible = new Map<string, Project>()
  const identity = (host: string | null, id: string) => JSON.stringify([hostKey(host), id])
  for (const row of projects.projects) {
    known.set(identity(row.hostId, row.id), row)
    if (row.kind === 'folder') folderPaths.set(identity(row.hostId, row.path), row.id)
  }
  for (const row of workspaces.workspaces) {
    const id = row.projectId ?? (row.kind === 'folder' ? folderPaths.get(identity(row.hostId, row.path)) : undefined)
    const owner = id ? identity(row.hostId, id) : undefined
    if (owner && known.has(owner)) {
      const rows = assigned.get(owner) ?? []
      rows.push(row)
      assigned.set(owner, rows)
    } else if (row.kind === 'folder') {
      const key = keyFor('folder', hostKey(row.hostId), row.id, row.path)
      visible.set(key, {
        path: row.path,
        workspaces: [row],
        view: { key, name: row.name, kind: 'folder', local: isLocal(row.hostId, row.path) },
      })
    }
  }
  for (const [id, row] of known) {
    if (row.hidden) continue
    const key = keyFor('project', id, row.path)
    visible.set(key, {
      path: row.path,
      workspaces: assigned.get(id) ?? [],
      view: { key, name: row.name, kind: row.kind, local: isLocal(row.hostId, row.path) },
    })
  }
  const ordered = [...visible.values()]
  const activeIndex = ordered.findIndex(({ workspaces: rows }) => rows.some((row) => workspaceMatches(row, activeId)))
  const active = activeIndex < 0 ? undefined : ordered[activeIndex]
  // Native Tree selection does not scroll an off-screen project into view.
  if (active && activeIndex > 0) {
    ordered.splice(activeIndex, 1)
    ordered.unshift(active)
  }
  return {
    projects: visible,
    activeId,
    view: {
      projects: ordered.map((project) => project.view),
      activeProjectKey: active?.view.key ?? null,
      truncated: projects.truncated || workspaces.truncated,
    },
  }
}

type GitCheckout = { path: string; head: string; branch: string; detached: boolean; bare: boolean; prunable: boolean }

/** Porcelain's NUL record separator preserves paths containing spaces, quotes and newlines. */
export function parseWorktrees(output: string): GitCheckout[] {
  const records: GitCheckout[] = []
  let current: GitCheckout | undefined
  for (const field of output.split('\0')) {
    if (field.startsWith('worktree ')) {
      current = { path: field.slice(9), head: '', branch: '', detached: false, bare: false, prunable: false }
      records.push(current)
    } else if (!field) {
      current = undefined
    } else if (current) {
      if (field.startsWith('HEAD ')) current.head = field.slice(5)
      if (field.startsWith('branch ')) current.branch = field.slice(7).replace(/^refs\/heads\//, '')
      if (field === 'detached') current.detached = true
      if (field === 'bare') current.bare = true
      if (field === 'prunable' || field.startsWith('prunable ')) current.prunable = true
    }
  }
  return records
}

async function directory(path: string): Promise<string | null> {
  try {
    const canonical = await realpath(path)
    return (await stat(canonical)).isDirectory() ? canonical : null
  } catch {
    return null
  }
}

async function gitDirectory(path: string): Promise<string | null> {
  const root = await directory(path)
  if (!root) return null
  try {
    const marker = await lstat(`${root}/.git`)
    return marker.isDirectory() || marker.isFile() ? root : null
  } catch {
    return null
  }
}

async function getGitWorktrees(roots: string[], signal: AbortSignal): Promise<GitCheckout[]> {
  for (const root of new Set(roots)) {
    signal.throwIfAborted()
    let records: GitCheckout[]
    try {
      // A plugin worker can inherit Git overrides. The checkout path must select the repo.
      const env: NodeJS.ProcessEnv = { ...process.env, GIT_OPTIONAL_LOCKS: '0' }
      for (const name of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_COMMON_DIR', 'GIT_PREFIX']) delete env[name]
      const { stdout } = await exec('git', ['-C', root, 'worktree', 'list', '--porcelain', '-z'], { env, signal })
      records = parseWorktrees(stdout)
    } catch {
      signal.throwIfAborted()
      continue
    }
    // Git can discover a parent repo. Verify the selected root belongs to this worktree list.
    const paths = await Promise.all(records.map((record) => directory(record.path)))
    if (paths.includes(root)) return records
  }
  throw new Error('无法读取此项目的 Git 检出。')
}

/** Orca terminal IDs come only from the catalog and are joined on the real checkout path. */
export async function getCheckouts(project: Project, activeId: string | undefined, signal: AbortSignal): Promise<ProjectCheckouts> {
  if (!project.view.local) throw new Error('首版只支持 Orca 插件宿主机上的项目。')
  const projectRoot = await directory(project.path)
  const workspacePaths = await Promise.all(project.workspaces.map(async (row) => ({
    row,
    root: isLocal(row.hostId, row.path) ? await directory(row.path) : null,
  })))
  const workspaceAt = (root: string | null) => {
    if (!root) return undefined
    const matches = workspacePaths.filter((entry) => entry.root === root &&
      entry.row.kind === (project.view.kind === 'git' ? 'worktree' : 'folder'))
    return matches.find(({ row }) => workspaceMatches(row, activeId))?.row ?? matches[0]?.row
  }
  const items: Checkout[] = []
  if (project.view.kind === 'folder') {
    if (!projectRoot) throw new Error('项目目录已删除或不可访问。')
    items.push({
      root: projectRoot,
      terminalWorkspaceId: workspaceAt(projectRoot)?.id,
      view: { key: keyFor('checkout', project.view.key, projectRoot), name: project.view.name, context: '文件夹', kind: 'folder' },
    })
  } else {
    const roots = [projectRoot, ...workspacePaths.filter(({ row }) => row.kind === 'worktree').map(({ root }) => root)]
      .filter((root): root is string => root !== null)
    const records = await getGitWorktrees(roots, signal)
    const resolved = await Promise.all(records.map((record) => record.bare || record.prunable ? null : gitDirectory(record.path)))
    const original = workspaceAt(projectRoot) ?? workspaceAt(resolved[0] ?? null)
    const seen = new Set<string>()
    for (const [index, record] of records.entries()) {
      const root = resolved[index]
      if (!root || seen.has(root)) continue
      seen.add(root)
      const workspace = workspaceAt(root)
      const branch = record.detached ? `detached HEAD ${record.head.slice(0, 8)}` : record.branch || basename(root)
      items.push({
        root,
        terminalWorkspaceId: (workspace ?? original)?.id,
        view: {
          key: keyFor('checkout', project.view.key, root),
          name: index === 0 ? '主检出' : workspace?.name || branch,
          context: index === 0 ? branch : workspace ? branch : `${branch} · Git 工作树`,
          kind: index === 0 ? 'main' : 'worktree',
        },
      })
    }
  }
  signal.throwIfAborted()
  const activeRoot = workspacePaths.find(({ row }) => workspaceMatches(row, activeId))?.root
  const activeCheckout = items.find(({ root }) => root === activeRoot)
  return { items, activeCheckoutKey: activeCheckout?.view.key ?? null }
}
