/** Filesystem and Git fixtures exercise the real worker against Orca's test host. */
import { execFileSync } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { access, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, mockHost, mountWorker, test } from 'orca/testing'
import type { HostMethods } from 'orca/host'
import { makeCommand } from './command.ts'
import * as workerModule from './worker.ts'

const capabilities = ['workspace:read', 'workspace:write', 'terminal:send']
type ProjectRow = HostMethods['project.list']['result']['projects'][number]
type WorkspaceRow = HostMethods['workspace.list']['result']['workspaces'][number]

function fixtureHost(projects: ProjectRow[], workspaces: WorkspaceRow[], current: string) {
  return mockHost({ capabilities, results: {
    'project.list': { projects, truncated: false },
    'workspace.list': { workspaces, truncated: false },
    'workspace.readContext': { workspaceId: current, displayName: 'Current', branch: '', terminals: [] },
    'terminal.create': { terminalId: 'new-terminal' },
    'terminal.focus': { focused: true },
  } })
}

test('ordinary files and recursive includes are indexed without executing Make syntax', async () => {
  const directory = await mkdtemp(join(realpathSync(tmpdir()), 'orca make '))
  const folder = join(directory, 'folder')
  const host = fixtureHost([
    { id: 'remote', hostId: 'ssh:dev', kind: 'folder', name: 'Remote', path: folder },
    { id: 'folder', hostId: 'local', kind: 'folder', name: 'Folder', path: folder },
    { id: 'hidden', hostId: 'local', kind: 'folder', name: 'Hidden', path: folder, hidden: true },
  ], [
    { id: 'folder-id', projectId: 'folder', hostId: null, kind: 'folder', name: 'Folder', path: folder, branch: null },
    { id: 'hidden-id', projectId: 'hidden', hostId: null, kind: 'folder', name: 'Hidden', path: folder, branch: null },
  ], 'folder-id')
  const worker = await mountWorker(workerModule, { host })
  try {
    const cwd = join(folder, 'src with spaces')
    for (const path of ['src with spaces/frags', '.hidden', 'node_modules/pkg', 'build', 'docs']) {
      await mkdir(join(folder, path), { recursive: true })
    }
    for (const path of ['.hidden/Makefile', 'node_modules/pkg/Makefile', 'build/Makefile', 'docs/GNUmakefile']) {
      await writeFile(join(folder, path), 'unrelated:\n')
    }
    await writeFile(join(directory, 'outside.mk'), 'outside:\n')
    await symlink(directory, join(cwd, 'shortcut'))
    await symlink(join(cwd, 'Makefile.ci'), join(cwd, 'makefile'))
    await writeFile(join(cwd, 'Makefile.ci'), [
      'SIDE_EFFECT := $(shell touch SHOULD_NOT_EXIST)',
      '.PHONY: first phony-only second',
      '# A preceding note',
      'first second \\',
      ' third: prerequisite',
      '\tprintf "recipe-fake: something" \\',
      'recipe-fake: still-recipe',
      'scoped: export NAME := something',
      '%.o: %.c',
      '$(eval GENERATED: ; @touch SHOULD_NOT_EXIST)',
      'define content',
      'defined-fake: something',
      'endef',
      'include frags/extra.mk literal\\ file.mk frags/group-*.mk',
      '-include missing.mk',
      'include shortcut/outside.mk ../../outside.mk required.mk',
      '.RECIPEPREFIX := >',
      'last: ## Last note',
      '>fake-prefix: still-recipe',
    ].join('\n'))
    await writeFile(join(cwd, 'frags/extra.mk'), 'included: ## Included\ninclude nested.mk\n')
    await writeFile(join(cwd, 'nested.mk'), 'nested:\ninclude frags/extra.mk\n')
    await writeFile(join(cwd, 'literal file.mk'), 'literal-file:\n')
    await writeFile(join(cwd, 'frags/group-1.mk'), 'globbed:\n')

    const catalog = await worker.request('makefile.catalog')
    assert.deepEqual(catalog.projects.map(({ name, local }) => [name, local]), [['Folder', true], ['Remote', false]])
    const projectKey = catalog.projects[0].key
    assert.equal(catalog.activeProjectKey, projectKey)
    await assert.rejects(worker.request('makefile.project', { projectKey: catalog.projects[1].key }), /宿主机/)
    const project = await worker.request('makefile.project', { projectKey })
    const checkoutKey = project.checkouts[0].key
    assert.equal(project.activeCheckoutKey, checkoutKey)
    const scan = await worker.request('makefile.scan', { projectKey, checkoutKey })
    assert.deepEqual(scan.files.map(({ path }) => path), ['docs/GNUmakefile', 'src with spaces/Makefile.ci'])
    const ref = { projectKey, checkoutKey, file: scan.files[1] }
    const [docs, makefile] = await worker.request('makefile.targets', { projectKey, checkoutKey, files: scan.files })
    assert.equal(docs.contents?.targets[0]?.name, 'unrelated')
    const result = makefile.contents
    assert.ok(result)
    assert.deepEqual(result.targets.map(({ name }) => name), ['first', 'second', 'third', 'included', 'nested', 'literal-file', 'globbed', 'last', 'phony-only'])
    assert.equal(result.targets[0].note, 'A preceding note')
    assert.deepEqual(result.targets[3], { name: 'included', note: 'Included', source: 'src with spaces/frags/extra.mk', line: 1 })
    assert.equal(result.targets[7].note, 'Last note')
    assert.ok(result.warnings.some((entry) => entry.includes('包含循环')))
    assert.ok(result.warnings.some((entry) => entry.includes('required.mk')))
    assert.ok(result.warnings.some((entry) => entry.includes('shortcut/outside.mk')))
    assert.ok(!result.warnings.some((entry) => entry.includes('missing.mk')))
    await assert.rejects(access(join(cwd, 'SHOULD_NOT_EXIST')), /ENOENT/)
    assert.deepEqual(host.callsOf('terminal.create'), [])
    await assert.rejects(worker.request('makefile.run', { ...ref, target: 'A!=touch SHOULD_NOT_EXIST', manual: true }), /变量赋值/)
    await assert.rejects(worker.request('makefile.run', { ...ref, target: 'removed', manual: false }), /目标已变更/)
    assert.deepEqual(host.callsOf('terminal.create'), [])
    const answer = await worker.request('makefile.run', { ...ref, target: 'manual-goal', manual: true })
    assert.equal(answer.focused, true)
    assert.match(JSON.stringify(host.callsOf('terminal.create')), /folder-id.*manual-goal/)
    await rm(join(cwd, 'Makefile.ci'))
    const [stillPresent, removed] = await worker.request('makefile.targets', { projectKey, checkoutKey, files: scan.files })
    assert.equal(stillPresent.contents?.targets[0]?.name, 'unrelated')
    assert.equal(removed.contents, null)
    await assert.rejects(worker.request('makefile.run', { ...ref, target: 'first', manual: true }), /已删除/)
    assert.equal(host.callsOf('terminal.create').length, 1)
    assert.deepEqual(worker.refusals, [])
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true })
  }
})

test('uses each actual Git checkout, excludes nested roots and rejects a stale worktree', async () => {
  const directory = await mkdtemp(join(realpathSync(tmpdir()), 'orca make git '))
  const root = join(directory, "main 'quoted'")
  const linked = join(root, 'linked checkout')
  const detached = join(directory, 'detached checkout')
  const git = (...args: string[]) => execFileSync('git', ['-C', root, ...args], { encoding: 'utf8' })
  const source = (marker: string) => `.PHONY: same\nsame: ## ${marker}\n\t@printf '%s\\n' '${marker}'\n\t@pwd\n`
  const host = fixtureHost([{ id: 'git', hostId: 'local', kind: 'git', name: 'Fixture', path: root }], [
    { id: 'main-id', projectId: 'git', hostId: 'local', kind: 'worktree', name: 'main', path: root, branch: 'main' },
    { id: 'linked-id', projectId: 'git', hostId: 'local', kind: 'worktree', name: 'linked in Orca', path: linked, branch: 'linked' },
    { id: 'wrong-host-id', projectId: 'git', hostId: 'ssh:dev', kind: 'worktree', name: 'Remote', path: detached, branch: null },
  ], 'worktree:linked-id')
  const worker = await mountWorker(workerModule, { host })
  try {
    await mkdir(root)
    git('init', '-b', 'main')
    await writeFile(join(root, 'Makefile'), source('FIXTURE_MAIN'))
    git('add', '--', 'Makefile')
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '-m', 'Fixture')
    git('worktree', 'add', '-b', 'linked', linked)
    git('worktree', 'add', '--detach', detached)
    await writeFile(join(linked, 'Makefile'), source('FIXTURE_LINKED'))
    await writeFile(join(detached, 'Makefile'), source('FIXTURE_DETACHED'))
    const catalog = await worker.request('makefile.catalog')
    const projectKey = catalog.projects[0].key
    const project = await worker.request('makefile.project', { projectKey })
    assert.equal(project.checkouts.length, 3)
    const [main, external, registered] = project.checkouts
    assert.equal(main.kind, 'main')
    assert.match(external.context, /^detached HEAD [\da-f]+ · Git 工作树$/)
    assert.equal(registered.name, 'linked in Orca')
    assert.equal(project.activeCheckoutKey, registered.key)
    const runs = []
    for (const [index, checkout] of [main, registered, external].entries()) {
      const scope = { projectKey, checkoutKey: checkout.key }
      const files = await worker.request('makefile.scan', scope)
      assert.deepEqual(files.files.map(({ path }) => path), ['Makefile'])
      const ref = { ...scope, file: files.files[0], target: 'same', manual: false }
      const [indexed] = await worker.request('makefile.targets', { ...scope, files: files.files })
      const marker = ['FIXTURE_MAIN', 'FIXTURE_LINKED', 'FIXTURE_DETACHED'][index]
      assert.equal(indexed.contents?.targets[0]?.note, marker)
      assert.equal(host.callsOf('terminal.create').length, index)
      const untrusted = { ...ref, workspaceId: 'wrong-host-id', command: 'invalid', argv: ['invalid'] }
      const answer = await worker.request('makefile.run', untrusted)
      assert.match(answer.title, /Make · same/)
      const calls = host.calls.filter(({ method }) => method === 'terminal.create')
      const params = calls[index].params as HostMethods['terminal.create']['params']
      assert.equal(params.workspaceId, index === 1 ? 'linked-id' : 'main-id')
      const cwd = [root, linked, detached][index]
      const output = execFileSync('/bin/zsh', ['-c', params.command!], { cwd: root, encoding: 'utf8' })
      assert.deepEqual(output.trim().split('\n'), [marker, cwd])
      runs.push(ref)
    }
    assert.deepEqual(host.calls.filter(({ method }) => method.startsWith('terminal.')).map(({ method }) => method),
      ['terminal.create', 'terminal.focus', 'terminal.create', 'terminal.focus', 'terminal.create', 'terminal.focus'])
    git('worktree', 'remove', '--force', linked)
    await assert.rejects(worker.request('makefile.run', runs[1]), /检出已删除/)
    assert.equal(host.callsOf('terminal.create').length, 3)
  } finally {
    await worker.deactivate()
    await rm(directory, { recursive: true, force: true })
  }
})

test('command transport preserves spaces, quotes, backslashes and newlines as single argv entries', async () => {
  const directory = await mkdtemp(join(realpathSync(tmpdir()), 'orca argv '))
  try {
    const receiver = join(directory, 'make')
    await writeFile(receiver, '#!/bin/sh\nprintf "%s\\000" "$@"\n', { mode: 0o755 })
    const marker = join(directory, 'SHOULD_NOT_EXIST')
    for (const variant of ['one line', 'two\nlines\n']) {
      const cwd = join(directory, `work 'quoted' \\ ${variant}`)
      const filename = `Makefile.\"$; ${variant}`
      const target = `-goal ' \\ $(touch ${marker}) ; ${variant}`
      const cmd = makeCommand(join(cwd, filename), target)
      assert.ok(!cmd.includes('\n'))
      const env = { ...process.env, PATH: `${directory}:${process.env.PATH}` }
      for (const shell of ['/bin/sh', '/bin/zsh']) {
        const output = execFileSync(shell, ['-c', cmd], { env, encoding: 'utf8' })
        assert.deepEqual(output.split('\0'), ['-C', cwd, '-f', filename, '--', target, ''])
      }
    }
    await assert.rejects(readFile(marker), /ENOENT/)
  } finally {
    await rm(directory, { recursive: true, force: true })
  }
})
