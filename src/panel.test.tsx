/** Drive Orca's real components runtime through browsing, filtering and explicit run controls. */
import { setImmediate } from 'node:timers/promises'
import { assert, mockHost, mount, test } from 'orca/testing'
import type { FileContents } from './protocol.ts'
import * as panel from './panel.tsx'

const project = { key: 'project', name: 'Fixture', kind: 'git', local: true } as const
const checkout = { key: 'main', name: '主检出', context: 'main', kind: 'main' } as const
const file = { key: 'file-a', path: 'Makefile' }
const second = { key: 'file-b', path: 'Makefile.ci' }
const tree = { label: '项目 Makefile' }

test('locates the current checkout, filters targets, and only runs from the explicit button', async () => {
  let reads = 0
  let runs = 0
  const host = mockHost({ capabilities: ['workspace:read'], requests: {
    'makefile.catalog': () => { reads++; return { projects: [project], activeProjectKey: project.key, truncated: false } },
    'makefile.project': () => ({ checkouts: [checkout], activeCheckoutKey: checkout.key }),
    'makefile.scan': () => ({ files: [file, second], skipped: 0 }),
    'makefile.targets': ({ file: selected }) => ({ runnable: true, warnings: [], targets: [
      { name: 'build', note: 'Compile', source: selected.path, line: 1 },
      { name: 'check', note: 'Verify', source: 'support.mk', line: 3 },
    ] }),
    'makefile.run': (request) => {
      assert.deepEqual(request, { projectKey: project.key, checkoutKey: checkout.key, file, target: 'check', manual: false })
      runs++
      return { terminalId: 'terminal', title: 'Make · check', focused: true }
    },
  } })
  const view = await mount(panel, { host })
  try {
    assert.deepEqual(view.expandedOf(tree), [project.key, checkout.key])
    await view.selectItem(tree, file.key)
    assert.equal(runs, 0)
    assert.ok(view.find({ text: 'Compile' }))
    await view.type({ label: '搜索目标' }, 'verify')
    assert.equal(view.find({ text: 'Compile' }), null)
    assert.ok(view.find({ text: 'support.mk:3' }))
    await view.type({ label: '手工目标' }, 'custom', { submit: true })
    assert.equal(runs, 0)
    await view.press({ testId: 'run:check' })
    assert.equal(runs, 1)
    assert.ok(view.find({ text: '已启动 Make · check' }))
    await view.press({ text: '返回项目' })
    assert.deepEqual(view.expandedOf(tree), [project.key, checkout.key])
    await view.emit('workspace.created', { workspaceId: 'new', kind: 'worktree', path: '/fixture/linked', branch: 'linked' })
    assert.equal(reads, 2)
    assert.deepEqual(view.errors, [])
    assert.deepEqual(view.refusals, [])
  } finally {
    view.unmount()
  }
})

test('ignores late target results after returning to the tree and selecting another file', async () => {
  const old = Promise.withResolvers<FileContents>()
  const oldStarted = Promise.withResolvers<void>()
  const secondStarted = Promise.withResolvers<void>()
  let oldResult: FileContents | undefined
  const host = mockHost({ capabilities: ['workspace:read'], requests: {
    'makefile.catalog': () => ({ projects: [project], activeProjectKey: project.key, truncated: false }),
    'makefile.project': () => ({ checkouts: [checkout], activeCheckoutKey: checkout.key }),
    'makefile.scan': () => ({ files: [file, second], skipped: 0 }),
    'makefile.targets': ({ file: selected }) => {
      const result = { runnable: true, warnings: [], targets: [{ name: selected.key, note: '', source: selected.path, line: 1 }] }
      if (selected.key !== file.key) {
        secondStarted.resolve()
        return result
      }
      oldResult = result
      oldStarted.resolve()
      return old.promise
    },
  } })
  const view = await mount(panel, { host })
  try {
    const first = view.selectItem(tree, file.key)
    await oldStarted.promise
    await setImmediate()
    assert.ok(view.find({ text: '返回项目' }))
    const back = view.press({ text: '返回项目' })
    await setImmediate()
    const replacement = view.selectItem(tree, second.key)
    await secondStarted.promise
    assert.ok(oldResult)
    old.resolve(oldResult)
    await Promise.all([first, back, replacement])
    assert.ok(view.find({ text: second.key }))
    assert.equal(view.find({ text: file.key }), null)
  } finally {
    view.unmount()
  }
})
