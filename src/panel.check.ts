/** Render the empty catalog through the worker and a representative populated project tree. */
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
      { key: 'remote', name: '远程示例', kind: 'folder', local: false },
    ] }),
    'makefile.project': () => ({ activeCheckoutKey: 'main', checkouts: [
      { key: 'main', name: '主检出', context: 'main', kind: 'main' },
      { key: 'linked', name: 'fixture-linked', context: 'fixture-linked · Git 工作树', kind: 'worktree' },
    ] }),
    'makefile.scan': () => ({ files: [{ key: 'root-makefile', path: 'Makefile' }, { key: 'ci-makefile', path: 'ci/Makefile.ci' }], skipped: 0 }),
  } },
})
