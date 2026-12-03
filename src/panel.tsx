/** Makefile navigation and target actions share one Orca components surface. */
import {
  atom, Box, Button, Callout, Collapsible, EmptyState, Heading, IconButton, Image, Input, List, ListItem,
  on, plugin, read, Row, Select, set, Spinner, Stack, Text, Tree, update,
  type PanelContext, type TreeItem,
} from 'orca'
import type { CheckoutView, FileContents, MakefileView, ProjectAvatar, ProjectView, TargetView } from './protocol.ts'

type Scope = { project: ProjectView; checkout: CheckoutView; files: MakefileView[] }
type Selection = { scope: Scope; path: string; key: string }
type Launch = { id: number; pending: boolean; message?: string; error?: string }
type State = {
  scopes: Scope[]
  avatars: Record<string, ProjectAvatar | null>
  selection?: Selection
  expanded: string[]
  discovering: boolean
  failure?: string
  unreadable: number
  remote: number
  truncated: boolean
  indexed: Record<string, FileContents | null>
  indexing: boolean
  launch?: Launch
}

const state = atom<State>({ scopes: [], avatars: {}, expanded: [], discovering: true, unreadable: 0, remote: 0, truncated: false, indexed: {}, indexing: false })
const search = atom('')
const manualTarget = atom('')
const manualFile = atom('')
const highlightedTarget = atom('')
const showProjects = atom(true)
let discovery: AbortController | undefined
let indexing: AbortController | undefined
let lifetime: AbortSignal
let nextLaunchId = 0

function message(error: unknown): string {
  return (error instanceof Error ? error.message : '操作失败。').slice(0, 1000)
}

function fileMatches(file: MakefileView, path: string): boolean {
  return !path || file.path === path || (path.endsWith('/') && file.path.startsWith(path))
}

/** Folder projects appear as a single navigation row; Git projects have checkout rows. */
function scopeKey(scope: Scope): string {
  return scope.project.kind === 'folder' ? scope.project.key : scope.checkout.key
}

/** Preserve order while indexing the selected checkout in small bridge requests. */
async function loadTargets(scope: Scope, signal: AbortSignal): Promise<void> {
  const { checkout, project, files } = scope
  for (let offset = 0; offset < files.length && !signal.aborted; offset += 8) {
    const batch = files.slice(offset, offset + 8)
    try {
      const response = await plugin.request('makefile.targets', { projectKey: project.key, checkoutKey: checkout.key, files: batch }, { signal, timeoutMs: 90_000 })
      if (signal.aborted) return
      update(state, (current) => ({ ...current, indexed: {
        ...current.indexed,
        ...Object.fromEntries(response.map(({ file, contents }) => [file.key, contents])),
      } }))
    } catch {
      if (signal.aborted) return
      update(state, (current) => ({ ...current, indexed: {
        ...current.indexed,
        ...Object.fromEntries(batch.map(({ key }) => [key, null])),
      } }))
    }
  }
  if (!signal.aborted) update(state, (current) => ({ ...current, indexing: false }))
}

function choose(scope: Scope, path = '', key = scopeKey(scope), preserveSearch = false) {
  const changed = read(state).selection?.scope.checkout.key !== scope.checkout.key
  const selection = { scope, path, key }
  set(manualTarget, '')
  set(manualFile, '')
  if (changed && !preserveSearch) set(search, '')
  set(highlightedTarget, '')
  update(state, (current) => ({
    ...current,
    selection,
    expanded: [...new Set([...current.expanded, scope.project.key, scopeKey(scope)])],
    ...(changed ? { indexed: {}, indexing: true, launch: undefined } : {}),
  }))
  if (changed) {
    indexing?.abort()
    indexing = new AbortController()
    return loadTargets(scope, indexing.signal)
  }
}

/** Publish only nonempty scans, with the current checkout ahead of background discovery. */
async function discover(followWorkspace: boolean): Promise<void> {
  discovery?.abort()
  indexing?.abort()
  discovery = new AbortController()
  const { signal } = discovery
  const previous = followWorkspace ? undefined : read(state).selection
  update(state, (current) => ({
    ...current, scopes: [], selection: undefined, discovering: true, failure: undefined,
    unreadable: 0, indexed: {}, indexing: false, launch: undefined,
  }))

  const unreadable = (count = 1) => {
    if (!signal.aborted) update(state, (current) => ({ ...current, unreadable: current.unreadable + count }))
  }

  try {
    const catalog = await plugin.request('makefile.catalog', undefined, { signal })
    if (signal.aborted) return
    const local = catalog.projects.filter(({ local }) => local)
    const preferredKey = previous?.scope.project.key ?? catalog.activeProjectKey
    const rank = new Map(local.map(({ key }, index) => [key, index]))
    update(state, (current) => ({ ...current, remote: catalog.projects.length - local.length, truncated: catalog.truncated }))
    const avatarProjects = new Set<string>()
    let avatarQueue = Promise.resolve()
    function queueAvatar(project: ProjectView): void {
      if (project.kind !== 'git' || avatarProjects.has(project.key)) return
      avatarProjects.add(project.key)
      avatarQueue = avatarQueue.then(async () => {
        if (signal.aborted) return
        const avatar = await plugin.request('makefile.avatar', { projectKey: project.key }, { signal }).catch(() => null)
        if (!signal.aborted) update(state, (current) => ({ ...current, avatars: { ...current.avatars, [project.key]: avatar } }))
      })
    }

    async function scanProject(project: ProjectView): Promise<void> {
      try {
        const { checkouts, activeCheckoutKey } = await plugin.request('makefile.project', { projectKey: project.key }, { signal })
        const firstKey = previous?.scope.project.key === project.key ? previous.scope.checkout.key : activeCheckoutKey
        const first = checkouts.find(({ key }) => key === firstKey)
        const ordered = first ? [first, ...checkouts.filter(({ key }) => key !== first.key)] : checkouts
        for (const checkout of ordered) {
          if (signal.aborted) return
          try {
            const result = await plugin.request('makefile.scan', { projectKey: project.key, checkoutKey: checkout.key }, { signal, timeoutMs: 90_000 })
            if (signal.aborted) return
            if (result.skipped) unreadable(result.skipped)
            if (!result.files.length) continue
            const scope = { project, checkout, files: result.files }
            update(state, (current) => ({ ...current, scopes: [...current.scopes, scope]
              .sort((a, b) => rank.get(a.project.key)! - rank.get(b.project.key)!) }))
            queueAvatar(project)
            if (!read(state).selection) {
              const preserve = previous?.scope.checkout.key === checkout.key &&
                scope.files.some((file) => fileMatches(file, previous.path))
              void choose(scope, preserve ? previous.path : '',
                preserve ? scope.files.find(({ path }) => path === previous.path)?.key ?? previous.key : scopeKey(scope), preserve)
            }
          } catch {
            unreadable()
          }
        }
      } catch {
        unreadable()
      }
    }

    // Other worktrees can be large. After the preferred one becomes visible, limit the remaining I/O.
    const preferred = local.find(({ key }) => key === preferredKey)
    if (preferred) await scanProject(preferred)
    const pending = local.filter(({ key }) => key !== preferredKey)
    let next = 0
    await Promise.all(Array.from({ length: Math.min(2, pending.length) }, async () => {
      while (next < pending.length && !signal.aborted) await scanProject(pending[next++])
    }))
  } catch (error) {
    if (!signal.aborted) update(state, (current) => ({ ...current, failure: message(error) }))
  } finally {
    if (!signal.aborted) update(state, (current) => ({ ...current, discovering: false }))
  }
}

export function setup(ctx: PanelContext): void {
  lifetime = ctx.signal
  let sawContext = false
  let focused: string | undefined
  ctx.signal.addEventListener('abort', () => { discovery?.abort(); indexing?.abort() }, { once: true })
  ctx.subscriptions.push(
    on('workspace.created', () => { void discover(false) }),
    on('workspace.removed', () => { void discover(false) }),
    on('workspace.changed', ({ context }) => {
      const next = context?.workspaceId
      // Focusing the terminal created by this panel should leave its selected targets in place.
      if (sawContext && next !== focused && !read(state).launch?.pending) void discover(true)
      sawContext = true
      focused = next
    }),
  )
  void discover(true)
}

async function run(scope: Scope, file: MakefileView, target: string, manual: boolean): Promise<void> {
  const current = read(state)
  if (current.selection?.scope.checkout.key !== scope.checkout.key || !current.indexed[file.key]?.runnable || current.launch?.pending) return
  const id = ++nextLaunchId
  update(state, (view) => ({ ...view, launch: { id, pending: true } }))
  let launch: Launch
  try {
    const answer = await plugin.request('makefile.run', { projectKey: scope.project.key, checkoutKey: scope.checkout.key, file, target, manual }, { signal: lifetime })
    launch = { id, pending: false, message: answer.focused ? `已启动 ${target}` : `已启动 ${target}，请从工作区打开终端。` }
  } catch (error) {
    launch = { id, pending: false, error: message(error) }
  }
  if (!lifetime.aborted && read(state).launch?.id === id) update(state, (view) => ({ ...view, launch }))
}


function Avatar({ project, avatar, large = false }: { project: ProjectView; avatar?: ProjectAvatar | null; large?: boolean }) {
  const size = large ? 36 : 24
  return <Box width={size} height={size} shrink={false} align="center" justify="center" radius="full" background="muted">
    {avatar ? <Image src={avatar.path} alt={`GitHub · ${avatar.owner}`} size={large ? 'sm' : 'xs'} fit="cover" rounded />
      : <Text weight="semibold" size={large ? 'md' : 'xs'}>{Array.from(project.name.trim())[0]?.toUpperCase() ?? '?'}</Text>}
  </Box>
}

/** Keep directory keys identical in normal navigation and the expand-all operation. */
function splitFilePath(path: string): { name: string; directories: string[] } {
  const directories = path.split('/')
  const name = directories.pop()!
  if (directories.length > 10) directories.splice(9, directories.length - 9, directories.slice(9).join('/'))
  return { name, directories }
}
type Branch = TreeItem & { children?: Branch[] }

/** Construct navigation from actual files, so empty projects and directory branches never render. */
function ProjectTree({ current }: { current: State }) {
  const expanded = new Set(current.expanded)
  const actions = new Map<string, () => unknown>()
  const allBranches = new Set<string>()
  const projects = new Map<string, Scope[]>()
  for (const scope of current.scopes) {
    const checkouts = projects.get(scope.project.key) ?? []
    checkouts.push(scope)
    projects.set(scope.project.key, checkouts)
  }
  function paths(scope: Scope, visible: boolean): Branch[] | undefined {
    const { checkout, files } = scope
    const key = checkout.key
    const roots: Branch[] | undefined = visible ? [] : undefined
    const directories = new Map<string, Branch>()
    for (const file of files) {
      const { name, directories: parts } = splitFilePath(file.path)
      let parent: Branch[] | undefined = roots
      let prefix = ''
      for (const part of parts) {
        prefix += `${part}/`
        const branchKey = `${key}:dir:${prefix}`.slice(0, 1024)
        allBranches.add(branchKey)
        if (!parent) continue
        let item = directories.get(prefix)
        if (!item) {
          const fullPath = prefix
          item = { key: branchKey, label: part.slice(0, 1000), icon: 'folder', hasChildren: true }
          if (expanded.has(branchKey)) item.children = []
          directories.set(fullPath, item)
          parent.push(item)
          actions.set(branchKey, () => choose(scope, fullPath, branchKey))
        }
        parent = item.children
      }
      if (parent) {
        parent.push({ key: file.key, label: name, icon: 'file-text' })
        actions.set(file.key, () => choose(scope, file.path, file.key))
      }
    }
    return roots
  }

  const items = [...projects.values()].map((scopes): TreeItem => {
    const first = scopes[0]
    const { project } = first
    const preferred = current.selection?.scope.project.key === project.key ? current.selection.scope : first
    allBranches.add(project.key)
    const projectOpen = expanded.has(project.key)
    actions.set(project.key, () => choose(preferred))
    const children = project.kind === 'folder' ? paths(first, projectOpen) : scopes.flatMap((scope): TreeItem[] => {
      const { checkout } = scope
      allBranches.add(checkout.key)
      const files = paths(scope, projectOpen && expanded.has(checkout.key))
      if (!projectOpen) return []
      actions.set(checkout.key, () => choose(scope))
      return [{
        key: checkout.key, label: checkout.name,
        description: checkout.context === checkout.name ? undefined : checkout.context.startsWith(`${checkout.name} ·`) ? checkout.context.slice(checkout.name.length + 3) : checkout.context,
        icon: 'branch', hasChildren: true, children: files,
      }]
    })
    return { key: project.key, label: project.name, icon: project.kind === 'folder' ? 'folder' : 'layers', hasChildren: true, children: projectOpen ? children : undefined }
  })

  const allOpen = allBranches.size > 0 && [...allBranches].every((key) => expanded.has(key))
  return <Box direction="column" minHeight={0} grow gap="xs">
    <Row justify="between" align="center" gap="xs">
      <Text weight="semibold">项目</Text>
      <IconButton icon={allOpen ? 'collapse' : 'expand'} label={allOpen ? '全部折叠' : '全部展开'} variant="ghost" size="sm"
        disabled={!items.length} onPress={() => update(state, (view) => ({ ...view, expanded: allOpen ? [] : [...allBranches] }))} />
    </Row>
    <Box direction="column" minHeight={0} grow scroll="y" gap="xs" shrink>
      {current.selection && <Row gap="xs" align="center">
        <Avatar project={current.selection.scope.project} avatar={current.avatars[current.selection.scope.project.key]} />
        <Text size="xs" truncate>{current.selection.scope.project.name}</Text>
      </Row>}
      {projects.size > 1 && <Collapsible title="切换项目">
        {[...projects.values()].map(([scope]) => <Row key={scope.project.key} gap="xs" align="center">
          <Avatar project={scope.project} avatar={current.avatars[scope.project.key]} />
          <Button variant="ghost" size="sm" onPress={() => choose(scope)}>{scope.project.name}</Button>
        </Row>)}
      </Collapsible>}
      {items.length > 0 && <Tree label="项目 Makefile" items={items} expanded={current.expanded} selected={current.selection?.key} maxHeight="none"
        onSelect={({ key }) => actions.get(key)?.()}
        onAction={({ key }) => actions.get(key)?.()}
        onToggle={({ key, expanded: open }) => update(state, (view) => ({ ...view, expanded: open
          ? [...new Set([...view.expanded, key])]
          : view.expanded.filter((item) => item !== key) }))} />}
      {current.discovering && <Text size="xs" muted>正在查找 Makefile…</Text>}
      {(current.unreadable > 0 || current.truncated) && <Text size="xs" muted>部分项目或路径无法读取。</Text>}
      {current.remote > 0 && <Text size="xs" muted>此面板只扫描 Orca 插件宿主机上的项目。</Text>}
    </Box>
  </Box>
}


function Manual({ selection, current }: { selection: Selection; current: State }) {
  const { scope, path } = selection
  const available = scope.files.filter((file) => fileMatches(file, path) && current.indexed[file.key]?.runnable)
  if (!available.length) return null
  const file = available.find(({ key }) => key === read(manualFile)) ?? available[0]
  const target = read(manualTarget)
  return <Collapsible title="手工运行">
    {available.length > 1 && <Select label="Makefile" value={file.key} onChange={(key) => set(manualFile, key)}
      options={available.slice(0, 500).map(({ key, path }) => ({ value: key, label: path.slice(0, 1000) }))} />}
    <Row align="end" gap="xs">
      <Input label="手工目标" placeholder="输入目标名" value={target} onChange={(value) => set(manualTarget, value)} />
      <Button size="sm" disabled={!target.trim() || current.launch?.pending} onPress={() => run(scope, file, target, true)}>运行</Button>
    </Row>
  </Collapsible>
}

function Targets({ current, selection }: { current: State; selection: Selection }) {
  const { scope, path } = selection
  const filter = read(search).trim().toLowerCase()
  const files = scope.files.filter((file) => fileMatches(file, path))
  const rows: { file: MakefileView; targets: TargetView[] }[] = []
  let total = 0
  let matches = 0
  for (const file of files) {
    const targets = current.indexed[file.key]?.targets ?? []
    total += targets.length
    const matching = filter ? targets.filter(({ name, note, source }) => [name, note, source].some((value) => value.toLowerCase().includes(filter))) : targets
    matches += matching.length
    if (matching.length) rows.push({ file, targets: matching })
  }
  const highlighted = read(highlightedTarget)
  const context = scope.checkout.name === scope.checkout.context || scope.checkout.context.startsWith(`${scope.checkout.name} ·`)
    ? scope.checkout.context : `${scope.checkout.name} · ${scope.checkout.context}`
  const warning = files.flatMap(({ key }) => current.indexed[key]?.warnings ?? [])[0]
  const unreadable = files.filter(({ key }) => current.indexed[key] === null).length
  return <Box direction="column" grow minHeight={0} gap="sm">
    <Row gap="sm" align="center">
      <Avatar project={scope.project} avatar={current.avatars[scope.project.key]} large />
      <Stack gap="none">
        <Heading level={2}>{scope.project.name}</Heading>
        <Text muted size="xs">{scope.checkout.kind === 'folder' ? '文件夹' : context}{path && ` / ${path}`}</Text>
      </Stack>
    </Row>
    <Row align="center" justify="between" wrap gap="xs">
      <Text weight="semibold">Targets {filter ? `${matches} / ${total}` : total}</Text>
      <Input label="搜索目标" labelHidden placeholder="搜索 target" type="search" value={read(search)} onChange={(value) => set(search, value)} />
    </Row>
    {current.launch?.error && <Callout tone="danger" title={current.launch.error} />}
    {current.launch?.message && <Text size="xs" muted>{current.launch.message}</Text>}
    <Box direction="column" grow shrink minHeight={0} scroll="y" gap="sm">
      {warning && <Callout tone="warning" title="部分 include 无法读取"><Text size="xs">{warning.slice(0, 1000)}</Text></Callout>}
      {unreadable > 0 && <Text muted size="xs">{unreadable} 个 Makefile 无法读取。可以刷新重新扫描。</Text>}
      {rows.map(({ file, targets }) => <Stack key={file.key} gap="xs">
        <Text muted size="xs">{file.path.slice(0, 1000)}</Text>
        <Stack gap="none">
          {targets.map(({ name, note, source, line }, index) => {
            const key = `${file.key}:${name}`
            const description = [note, source === file.path ? '' : `${source}:${line}`].filter(Boolean).join(' · ')
            return <Box key={key} direction="row" align="center" gap="xs" radius="sm" background={index % 2 === 0 ? 'muted' : 'none'}>
              <Box grow direction="column" minWidth={0}>
                <List label={name.slice(0, 1000)}>
                  <ListItem title={name.slice(0, 1000)} description={description.slice(0, 1000) || undefined} current={highlighted === key}
                    onPress={() => set(highlightedTarget, key)} />
                </List>
              </Box>
              <Box paddingX="xs" shrink={false}>
                <IconButton key={`run:${key}`} label={`运行 ${name}`.slice(0, 1000)} icon="play" variant="ghost" size="sm"
                  disabled={current.launch?.pending || !current.indexed[file.key]?.runnable} onPress={() => run(scope, file, name, false)} />
              </Box>
            </Box>
          })}
        </Stack>
      </Stack>)}
      {current.indexing && <Spinner label="读取 Make 目标" />}
      {!current.indexing && !matches && <EmptyState title={filter ? '没有匹配的目标' : '没有可静态列出的目标'} icon="search" />}
    </Box>
    <Manual selection={selection} current={current} />
  </Box>
}

export default function MakefilePanel() {
  const current = read(state)
  const projectsVisible = read(showProjects)
  return <Box direction="column" height="100%" minHeight={0} gap="sm">
    <Row justify="between" align="center" gap="xs">
      <Heading level={2}>Makefile</Heading>
      <Row gap="xs" align="center">
        <IconButton icon="folder" label={projectsVisible ? '隐藏项目树' : '显示项目树'} variant="ghost" onPress={() => set(showProjects, !projectsVisible)} />
        <IconButton icon="refresh" label="刷新" variant="ghost" disabled={current.launch?.pending} onPress={() => discover(false)} />
      </Row>
    </Row>
    {current.failure && <Callout tone="danger" title={current.failure} />}
    <Box direction="row" align="stretch" grow minHeight={0} minWidth={0} gap="sm">
      {projectsVisible && <Box direction="column" width="35%" maxWidth={360} minWidth={0} minHeight={0} shrink={false}>
        <ProjectTree current={current} />
      </Box>}
      <Box direction="column" grow minHeight={0} minWidth={0}>
        {current.selection && <Targets current={current} selection={current.selection} />}
        {!current.selection && current.discovering && <Spinner label="扫描项目中的 Makefile" />}
        {!current.selection && !current.discovering && !current.failure && <EmptyState title="未发现 Makefile" icon="file-text" />}
      </Box>
    </Box>
  </Box>
}
