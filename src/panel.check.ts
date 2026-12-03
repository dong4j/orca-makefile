/** Check the native components with an empty catalog and same-page target groups. */
import { defineCheck } from 'orca/testing'

export default defineCheck({
  empty: { results: {
    'project.list': { projects: [], truncated: false },
    'workspace.list': { workspaces: [], truncated: false },
    'workspace.readContext': null,
  } },
  checkouts: { requests: {
    'makefile.catalog': () => ({ activeProjectKey: 'fixture', truncated: false, projects: [
      { key: 'fixture', name: 'Makefile Fixture', kind: 'git', local: true },
      { key: 'empty', name: 'Empty Fixture', kind: 'folder', local: true },
    ] }),
    'makefile.project': ({ projectKey }) => projectKey === 'fixture' ? { activeCheckoutKey: 'main', checkouts: [
      { key: 'main', name: '主检出', context: 'main', kind: 'main' },
      { key: 'linked', name: 'fixture-linked', context: 'fixture-linked · Git 工作树', kind: 'worktree' },
    ] } : { activeCheckoutKey: null, checkouts: [{ key: 'folder', name: 'Empty Fixture', context: '文件夹', kind: 'folder' }] },
    'makefile.scan': ({ checkoutKey }) => ({ files: checkoutKey === 'folder' ? [] : [
      { key: `${checkoutKey}-makefile`, path: 'Makefile' }, { key: `${checkoutKey}-ci`, path: 'ci/Makefile.ci' },
    ], skipped: 0 }),
    'makefile.targets': ({ files }) => files.map((file) => ({ file, contents: { runnable: true, warnings: [], targets: [
      { name: file.path === 'Makefile' ? 'build' : 'check', note: '验证当前检出的构建', source: file.path, line: 3 },
    ] } })),
  } },
})
