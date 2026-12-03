/** Exercise the native MakeBar-style navigation and same-page target list. */
import { setImmediate } from 'node:timers/promises'
import { assert, mockHost, mount, test } from 'orca/testing'
import type { IndexedFile, MakefileView } from './protocol.ts'
import * as panel from './panel.tsx'

const project = { key: 'project', name: 'Fixture', kind: 'git', local: true } as const
const emptyProject = { key: 'empty-project', name: 'Empty folder project', kind: 'folder', local: true } as const
const main = { key: 'main', name: '主检出', context: 'main', kind: 'main' } as const
const linked = { key: 'linked', name: 'linked', context: 'linked', kind: 'worktree' } as const
const empty = { key: 'empty-checkout', name: 'Empty checkout', context: 'empty', kind: 'worktree' } as const
const folder = { key: 'folder', name: 'Empty folder project', context: '文件夹', kind: 'folder' } as const
const file = { key: 'root-file', path: 'Makefile' }
const second = { key: 'nested-file', path: 'tools/Makefile.ci' }
const other = { key: 'linked-file', path: 'Makefile' }
const tree = { label: '项目 Makefile' }

function entry(file: MakefileView, target: string, note: string, source = file.path): IndexedFile {
  return { file, contents: { runnable: true, warnings: [], targets: [{ name: target, note, source, line: 3 }] } }
}

test('shows current targets immediately, excludes empty branches, and runs from the matching file', async () => {
  let reads = 0
  let runs = 0
  const host = mockHost({ capabilities: ['workspace:read'], requests: {
    'makefile.catalog': () => { reads++; return { projects: [project, emptyProject], activeProjectKey: project.key, truncated: false } },
    'makefile.project': ({ projectKey }) => projectKey === project.key
      ? { checkouts: [main, linked, empty], activeCheckoutKey: main.key }
      : { checkouts: [folder], activeCheckoutKey: null },
    'makefile.avatar': ({ projectKey }) => projectKey === project.key ? { owner: 'fixture', path: '.orca/makefile-avatars/fixture.png' } : null,
    'makefile.scan': ({ checkoutKey }) => ({ files: checkoutKey === main.key ? [file, second] : checkoutKey === linked.key ? [other] : [], skipped: 0 }),
    'makefile.targets': ({ files }) => files.map((item) => item.key === file.key ? entry(item, 'build', 'Compile main')
      : item.key === second.key ? entry(item, 'check', 'Verify tools', 'tools/support.mk') : entry(item, 'build', 'Compile linked')),
    'makefile.run': (request) => {
      const expected = runs === 0 ? { checkoutKey: main.key, file: second, target: 'check', manual: false }
        : { checkoutKey: linked.key, file: other, target: 'build', manual: false }
      assert.deepEqual(request, { projectKey: project.key, ...expected })
      runs++
      return { terminalId: 'terminal', title: `Make · ${request.target}`, focused: true }
    },
  } })
  const view = await mount(panel, { host })
  try {
    assert.deepEqual(view.expandedOf(tree), [project.key, main.key])
    assert.ok(view.find({ label: '运行 build' }))
    assert.ok(view.find({ label: '运行 check' }))
    assert.equal(view.findAll({ type: 'Image' }).length, 2)
    await view.press({ label: '全部展开' })
    await view.selectItem(tree, second.key)
    assert.equal(view.find({ label: '运行 build' }), null)
    assert.ok(view.find({ label: '运行 check' }))
    await view.press({ label: '全部折叠' })
    assert.equal(view.findAll({ label: '全部折叠' }).length, 0)
    assert.ok(!JSON.stringify(view.tree()).includes('"key":"linked"'))
    assert.ok(view.find({ label: '运行 check' }))
    await view.press({ label: '全部展开' })
    await view.selectItem(tree, main.key)
    await view.press({ type: 'ListItem', text: /build/ })
    assert.equal(runs, 0)
    assert.ok(JSON.stringify(view.tree()).includes('"current":true'))
    const output = JSON.stringify(view.tree())
    assert.ok(output.includes('tools'))
    assert.ok(output.includes('"key":"linked"'))
    assert.ok(!output.includes(emptyProject.name))
    assert.ok(!output.includes(empty.name))
    await view.type({ label: '搜索目标' }, 'verify')
    assert.equal(view.find({ label: '运行 build' }), null)
    assert.match(JSON.stringify(view.tree()), /tools\/support\.mk:3/)
    assert.equal(runs, 0)
    await view.press({ label: '运行 check' })
    assert.equal(runs, 1)
    assert.ok(view.find({ text: '已启动 check' }))
    await view.selectItem(tree, linked.key)
    assert.ok(view.find(tree))
    assert.ok(view.find({ label: '运行 build' }))
    assert.equal(view.find({ label: '运行 check' }), null)
    await view.press({ label: '运行 build' })
    assert.equal(runs, 2)
    await view.emit('workspace.created', { workspaceId: 'new', kind: 'worktree', path: '/fixture/linked', branch: 'linked' })
    assert.equal(reads, 2)
    assert.ok(view.find({ label: '运行 build' }))
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    view.unmount()
  }
})

test('late targets from a previous checkout do not replace the active target list', async () => {
  const stale = Promise.withResolvers<IndexedFile[]>()
  const started = Promise.withResolvers<void>()
  const host = mockHost({ capabilities: ['workspace:read'], requests: {
    'makefile.catalog': () => ({ projects: [project], activeProjectKey: project.key, truncated: false }),
    'makefile.project': () => ({ checkouts: [main, linked], activeCheckoutKey: main.key }),
    'makefile.avatar': () => null,
    'makefile.scan': ({ checkoutKey }) => ({ files: [checkoutKey === main.key ? file : other], skipped: 0 }),
    'makefile.targets': ({ checkoutKey }) => {
      if (checkoutKey === main.key) return [entry(file, 'current-goal', 'On main')]
      started.resolve()
      return stale.promise
    },
  } })
  const view = await mount(panel, { host })
  try {
    const waiting = view.selectItem(tree, linked.key)
    await started.promise
    await setImmediate()
    const replacement = view.selectItem(tree, main.key)
    await setImmediate()
    stale.resolve([entry(other, 'stale-goal', 'On linked')])
    await Promise.all([waiting, replacement])
    assert.ok(view.find({ label: '运行 current-goal' }))
    assert.equal(view.find({ label: '运行 stale-goal' }), null)
  } finally {
    view.unmount()
  }
})
