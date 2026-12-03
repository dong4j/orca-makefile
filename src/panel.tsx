/** Orca right sidebar. Native controls keep the tree, target search and execution in one panel. */
import {
  atom, Button, Callout, EmptyState, Heading, IconButton, Input, on, plugin, read, Row,
  set, Spinner, Stack, Text, Tree, update, type PanelContext, type TreeItem,
} from 'orca'
import type {
  CatalogView, CheckoutRef, CheckoutView, FileContents, FileRef, MakefileView, ProjectContents, ProjectView,
} from './protocol.ts'

type Load<T> = { value?: T; error?: string }
type Scan = { files: MakefileView[]; skipped: number }
type Selection = { ref: FileRef; project: ProjectView; checkout: CheckoutView }
type Detail = Selection & Load<FileContents> & { id: number; busy?: boolean; message?: string; problem?: string }
type State = {
  catalog: Load<CatalogView>
  projects: Record<string, Load<ProjectContents>>
  scans: Record<string, Load<Scan>>
  expanded: string[]
  selected?: string
  detail?: Detail
}

const state = atom<State>({ catalog: {}, projects: {}, scans: {}, expanded: [] })
const search = atom('')
const manual = atom('')
const targetLimit = atom(80)
const filePages = atom<Record<string, number>>({})
const filePageSize = 80
let signal: AbortSignal
let generation = 0
let detailId = 0

function errorText(error: unknown): string {
  return (error instanceof Error ? error.message : '操作失败。').slice(0, 1000)
}

function expand(key: string, expanded: boolean): void {
  update(state, (current) => ({
    ...current,
    expanded: expanded
      ? current.expanded.includes(key) ? current.expanded : [...current.expanded, key]
      : current.expanded.filter((item) => item !== key),
  }))
}

async function scan(ref: CheckoutRef, again = false): Promise<Scan | undefined> {
  const key = ref.checkoutKey
  const existing = read(state).scans[key]
  if (existing && !again) return existing.value
  const epoch = generation
  update(state, (current) => ({ ...current, scans: { ...current.scans, [key]: {} } }))
  let result: Load<Scan>
  try {
    result = { value: await plugin.request('makefile.scan', ref, { signal, timeoutMs: 90_000 }) }
  } catch (error) {
    result = { error: errorText(error) }
  }
  if (epoch !== generation || signal.aborted) return
  update(state, (current) => ({ ...current, scans: { ...current.scans, [key]: result } }))
  return result.value
}

async function loadProject(project: ProjectView, locate = false): Promise<void> {
  if (!project.local || read(state).projects[project.key]) return
  const epoch = generation
  update(state, (current) => ({ ...current, projects: { ...current.projects, [project.key]: {} } }))
  let result: Load<ProjectContents>
  try {
    result = { value: await plugin.request('makefile.project', { projectKey: project.key }, { signal }) }
  } catch (error) {
    result = { error: errorText(error) }
  }
  if (epoch !== generation || signal.aborted) return
  update(state, (current) => ({ ...current, projects: { ...current.projects, [project.key]: result } }))
  if (!result.value || !read(state).expanded.includes(project.key)) return
  const { activeCheckoutKey, checkouts } = result.value
  if (locate && activeCheckoutKey && !read(state).detail && read(state).selected === project.key && project.kind === 'git') {
    expand(activeCheckoutKey, true)
    update(state, (current) => ({ ...current, selected: activeCheckoutKey }))
  }
  await Promise.all(checkouts.filter(({ key, kind }) => kind === 'folder' || read(state).expanded.includes(key))
    .map(({ key }) => scan({ projectKey: project.key, checkoutKey: key })))
}

async function selectFile(selection: Selection, preserveInput = false, refreshIdentity = false): Promise<void> {
  const id = ++detailId
  if (!preserveInput) {
    set(search, '')
    set(manual, '')
    set(targetLimit, 80)
  }
  update(state, (current) => ({ ...current, selected: selection.ref.file.key, detail: { ...selection, id } }))
  let result: Load<FileContents>
  let ref = selection.ref
  try {
    if (refreshIdentity) {
      const scanned = await scan({ projectKey: ref.projectKey, checkoutKey: ref.checkoutKey }, true)
      const next = scanned?.files.find(({ path }) => path === ref.file.path)
      if (!next) throw new Error('Makefile 已删除或该检出不可访问。')
      ref = { ...ref, file: next }
    }
    if (id !== detailId || signal.aborted) return
    result = { value: await plugin.request('makefile.targets', ref, { signal }) }
  } catch (error) {
    result = { error: errorText(error) }
  }
  if (id !== detailId || signal.aborted) return
  update(state, (current) => ({ ...current, selected: ref.file.key, detail: { ...selection, ref, id, ...result } }))
}

/** Generation numbers prevent a stale scan or catalog response taking over a newer view. */
async function reload(locate: boolean, reloadFile = false): Promise<void> {
  const epoch = ++generation
  let catalog: CatalogView
  try {
    catalog = await plugin.request('makefile.catalog', undefined, { signal })
  } catch (error) {
    if (epoch === generation && !signal.aborted) update(state, (current) => ({ ...current, catalog: { error: errorText(error) } }))
    return
  }
  if (epoch !== generation || signal.aborted) return
  update(state, (current) => ({ ...current, catalog: { value: catalog }, projects: {}, scans: {} }))
  const active = catalog.projects.find(({ key, local }) => local && key === catalog.activeProjectKey)
  if (locate && active && !read(state).detail) {
    expand(active.key, true)
    update(state, (current) => ({ ...current, selected: active.key }))
  }
  const selectedFile = read(state).detail
  if (reloadFile && selectedFile && !selectedFile.busy) void selectFile(selectedFile, true, true)
  await Promise.all(catalog.projects.filter(({ key }) => read(state).expanded.includes(key))
    .map((project) => loadProject(project, locate && project.key === active?.key)))
}

export function setup(ctx: PanelContext): void {
  signal = ctx.signal
  let sawContext = false
  let focused: string | undefined
  ctx.subscriptions.push(
    on('workspace.created', () => { void reload(false) }),
    on('workspace.removed', () => { void reload(false, true) }),
    on('workspace.changed', ({ context }) => {
      const next = context?.workspaceId
      if (sawContext && next !== focused) void reload(!read(state).detail)
      sawContext = true
      focused = next
    }),
  )
  void reload(true)
}

async function run(detail: Detail, target: string, isManual: boolean): Promise<void> {
  const current = read(state).detail
  if (!current?.value?.runnable || current.id !== detail.id || current.busy) return
  update(state, (view) => ({ ...view, detail: { ...current, busy: true, message: undefined, problem: undefined } }))
  let message: string | undefined
  let problem: string | undefined
  try {
    const answer = await plugin.request('makefile.run', { ...detail.ref, target, manual: isManual }, { signal })
    message = answer.focused ? `已启动 ${answer.title}` : `已启动 ${answer.title}，请从工作区打开终端。`
  } catch (error) {
    problem = errorText(error)
  }
  if (detail.id !== detailId || signal.aborted) return
  update(state, (view) => ({ ...view, detail: { ...current, busy: false, message, problem } }))
}

type MutableTreeItem = TreeItem & { children?: MutableTreeItem[] }

/** Build only visible native tree rows. Pages keep large scopes compatible with Orca's tree cap. */
function browseTree(current: State) {
  const opened = new Set(current.expanded)
  const actions = new Map<string, () => unknown>()
  const disclosures = new Map<string, () => unknown>()
  const pages = read(filePages)

  function filesFor(project: ProjectView, checkout: CheckoutView): TreeItem[] {
    const ref = { projectKey: project.key, checkoutKey: checkout.key }
    const loaded = current.scans[checkout.key]
    const key = checkout.key
    if (!loaded) return []
    if (!loaded.value) return [{ key: `${key}:status`, label: loaded.error ?? '扫描 Makefile…', disabled: true }]
    const { files, skipped } = loaded.value
    const roots: MutableTreeItem[] = []
    const directories = new Map<string, MutableTreeItem>()
    const page = Math.min(pages[key] ?? 0, Math.max(0, Math.ceil(files.length / filePageSize) - 1))
    const start = page * filePageSize
    for (const file of files.slice(start, start + filePageSize)) {
      const parts = file.path.split('/')
      const filename = parts.pop()!
      if (parts.length > 10) parts.splice(9, parts.length - 9, parts.slice(9).join('/'))
      let parent = roots
      let prefix = ''
      let visible = true
      for (const part of parts) {
        prefix += `/${part}`
        let item = directories.get(prefix)
        if (!item) {
          const dirKey = `${key}:dir:${prefix}`.slice(0, 1024)
          item = { key: dirKey, label: part.slice(0, 1024), icon: 'folder', hasChildren: true }
          if (opened.has(dirKey)) item.children = []
          parent.push(item)
          directories.set(prefix, item)
        }
        if (!item.children) {
          visible = false
          break
        }
        parent = item.children
      }
      if (visible) {
        parent.push({ key: file.key, label: filename, icon: 'file-text' })
        actions.set(file.key, () => selectFile({ ref: { ...ref, file }, project, checkout }))
      }
    }
    if (!files.length) roots.push({ key: `${key}:empty`, label: '没有找到 Makefile', disabled: true })
    if (skipped) roots.push({ key: `${key}:skipped`, label: `${skipped} 个路径无法读取`, icon: 'warning', disabled: true })
    for (const [step, label] of [[-1, '上一页'], [1, '下一页']] as const) {
      if (page + step < 0 || (page + step) * filePageSize >= files.length) continue
      const pageKey = `${key}:page:${step}`
      roots.push({ key: pageKey, label: `${label} · ${start + 1}–${Math.min(start + filePageSize, files.length)} / ${files.length}`, icon: 'next' })
      actions.set(pageKey, () => update(filePages, (before) => ({ ...before, [key]: page + step })))
    }
    return roots
  }

  const items = current.catalog.value?.projects.map((project): TreeItem => {
    const { key, name, kind, local } = project
    if (!local) return { key, label: name, description: '首版仅支持插件宿主机', icon: 'globe', disabled: true }
    disclosures.set(key, () => loadProject(project))
    const root: TreeItem = { key, label: name, icon: kind === 'git' ? 'layers' : 'folder', hasChildren: true }
    if (!opened.has(key)) return root
    const loaded = current.projects[key]
    if (!loaded?.value) return { ...root, children: [{ key: `${key}:status`, label: loaded?.error ?? '读取检出…', disabled: true }] }
    const { checkouts } = loaded.value
    if (kind === 'folder' && checkouts[0]) return { ...root, children: filesFor(project, checkouts[0]) }
    const children = checkouts.map((checkout): TreeItem => {
      const ref = { projectKey: key, checkoutKey: checkout.key }
      disclosures.set(checkout.key, () => scan(ref))
      return {
        key: checkout.key, label: checkout.name, description: checkout.context, icon: 'branch', hasChildren: true,
        children: opened.has(checkout.key) ? filesFor(project, checkout) : undefined,
      }
    })
    return { ...root, children: children.length ? children : [{ key: `${key}:empty`, label: '没有可用检出', disabled: true }] }
  }) ?? []
  return { items, actions, disclosures }
}

function ApiWarning({ detail }: { detail: Detail }) {
  const warnings = detail.value?.warnings ?? []
  return warnings.length ? <Callout tone="warning" title="部分 include 无法读取">
    {warnings.slice(0, 5).map((text, index) => <Text key={String(index)} size="xs">{text.slice(0, 1000)}</Text>)}
    {warnings.length > 5 && <Text size="xs">另有 {warnings.length - 5} 项</Text>}
  </Callout> : null
}

function Targets({ detail }: { detail: Detail }) {
  const query = read(search).trim().toLowerCase()
  const target = read(manual)
  const matches = detail.value?.targets.filter(({ name, note, source }) => `${name} ${note} ${source}`.toLowerCase().includes(query)) ?? []
  const max = read(targetLimit)
  const disabled = !detail.value?.runnable || detail.busy
  return <Stack gap="sm">
    <Heading level={2}>{detail.ref.file.path.slice(0, 1024)}</Heading>
    <Text size="xs" muted>{detail.project.name} · {detail.checkout.kind === 'folder' ? detail.checkout.context : `${detail.checkout.name} · ${detail.checkout.context}`}</Text>
    {detail.error && <Callout tone="danger" title={detail.error} />}
    {!detail.value && !detail.error && <Spinner label="读取 Make 目标" />}
    {detail.value && <Stack gap="sm">
      <Input label="搜索目标" labelHidden placeholder="搜索目标" type="search" value={read(search)} onChange={(value) => { set(search, value); set(targetLimit, 80) }} />
      <Row align="end" gap="xs">
        <Input label="手工目标" placeholder="输入目标名" value={target} onChange={(value) => set(manual, value)} />
        <Button variant="outline" size="sm" disabled={disabled || !target.trim()} onPress={() => run(detail, target, true)}>运行</Button>
      </Row>
      {!detail.value.runnable && <Text muted size="xs">此检出没有可用的本机 Orca 终端工作区。</Text>}
      {detail.problem && <Callout tone="danger" title={detail.problem} />}
      {detail.message && <Text size="xs" muted>{detail.message}</Text>}
      <ApiWarning detail={detail} />
      {!matches.length && <EmptyState title={query ? '没有匹配的目标' : '未找到可静态列出的目标'} icon="search" />}
      {matches.slice(0, max).map(({ name, note, source, line }) => <Row key={name} justify="between" align="center" gap="sm">
        <Stack gap="none">
          <Text weight="medium">{name.slice(0, 1000)}</Text>
          {note && <Text size="xs" muted>{note.slice(0, 1000)}</Text>}
          {source !== detail.ref.file.path && <Text size="xs" muted>{`${source}:${line}`.slice(0, 1000)}</Text>}
        </Stack>
        <Button key={`run:${name}`} size="sm" variant="ghost" icon="play" tooltip={`运行 ${name}`.slice(0, 1000)} disabled={disabled} onPress={() => run(detail, name, false)}>运行</Button>
      </Row>)}
      {matches.length > max && <Button variant="ghost" onPress={() => set(targetLimit, max + 80)}>显示更多目标</Button>}
    </Stack>}
  </Stack>
}

export default function MakefilePanel() {
  const current = read(state)
  const { detail, catalog } = current
  const tree = detail ? null : browseTree(current)
  const open = (key: string, expanded: boolean) => {
    expand(key, expanded)
    if (expanded) return tree?.disclosures.get(key)?.()
  }
  const select = ({ key }: { key: string }) => {
    update(state, (before) => ({ ...before, selected: key }))
    return tree?.actions.get(key)?.()
  }
  return <Stack gap="sm">
    <Row justify="between" align="center">
      {detail ? <Button size="sm" variant="ghost" onPress={() => {
        detailId++
        update(state, (before) => ({ ...before, detail: undefined }))
      }}>返回项目</Button> : <Heading level={2}>Makefile</Heading>}
      <IconButton icon="refresh" label="刷新" variant="ghost" disabled={detail?.busy} onPress={() => reload(false, true)} />
    </Row>
    {detail ? <Targets detail={detail} /> : <Stack gap="sm">
      {catalog.error && <Callout tone="danger" title={catalog.error} />}
      {!catalog.value && !catalog.error && <Spinner label="读取 Orca 项目" />}
      {catalog.value?.truncated && <Text size="xs" muted>Orca 仅返回了部分工作区。</Text>}
      {tree && tree.items.length > 0 && <Tree label="项目 Makefile" items={tree.items} selected={current.selected} expanded={current.expanded}
        onSelect={select} onToggle={({ key, expanded }) => open(key, expanded)}
        onAction={({ key }) => tree.disclosures.has(key) ? open(key, !current.expanded.includes(key)) : tree.actions.get(key)?.()} />}
      {catalog.value && !catalog.value.projects.length && <EmptyState title="没有可见的 Orca 项目" icon="folder" />}
    </Stack>}
  </Stack>
}

