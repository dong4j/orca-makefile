/** Read-only traversal scoped to one checkout, with one file identity shared by browse and run. */
import type { Stats } from 'node:fs'
import { lstat, readdir, realpath } from 'node:fs/promises'
import { basename, isAbsolute, join, relative, sep } from 'node:path'
import { keyFor, type Checkout } from './projects.ts'
import type { MakefileView } from './protocol.ts'

const ignored: Record<string, true> = {
  node_modules: true, vendor: true, pods: true, carthage: true, deriveddata: true,
  build: true, _build: true, dist: true, out: true, target: true, cmakefiles: true,
  coverage: true, venv: true, __pycache__: true, bower_components: true,
}

export type Scope = { checkout: Checkout; nestedRoots: Set<string> }
export type LocalFile = { path: string; stat: Stats }

export function scopeFor(checkout: Checkout, items: Checkout[]): Scope {
  return {
    checkout,
    nestedRoots: new Set(items.filter((item) => item !== checkout).map((item) => item.root)),
  }
}

function isMakefile(name: string): boolean {
  const folded = name.toLowerCase()
  return folded === 'makefile' || folded === 'gnumakefile' || folded.startsWith('makefile.')
}

function skipsDirectory(name: string): boolean {
  return name.startsWith('.') || Object.hasOwn(ignored, name.toLowerCase())
}

function fileView(scope: Scope, path: string, stat: Stats): MakefileView {
  return {
    path,
    key: keyFor('file', scope.checkout.view.key, path, stat.dev, stat.ino, stat.birthtimeMs),
  }
}

/** Each failed directory is local to that branch. Linked worktrees are separate scan roots. */
export async function scanMakefiles(scope: Scope, signal: AbortSignal) {
  const root = scope.checkout.root
  const files: MakefileView[] = []
  let skipped = 0
  const pending = [root]
  while (pending.length) {
    signal.throwIfAborted()
    const directory = pending.pop()!
    try {
      if (await realpath(directory) !== directory) continue
      const entries = await readdir(directory, { withFileTypes: true })
      for (const entry of entries) {
        const path = join(directory, entry.name)
        if (entry.isDirectory() && !skipsDirectory(entry.name) && !scope.nestedRoots.has(path)) {
          pending.push(path)
        } else if (entry.isFile() && isMakefile(entry.name)) {
          try {
            const info = await lstat(path)
            if (info.isFile()) files.push(fileView(scope, relative(root, path), info))
          } catch {
            skipped++
          }
        }
      }
    } catch {
      if (directory === root) throw new Error('检出目录已删除或不可访问。')
      skipped++
    }
  }
  files.sort((a, b) => {
    const rank = (path: string) => path === 'Makefile' ? 0 : path.includes(sep) ? 2 : 1
    return rank(a.path) - rank(b.path) || a.path.localeCompare(b.path, undefined, { numeric: true })
  })
  return { files, skipped }
}

/** Resolve components before handling `..` so a link cannot be hidden by normalization. */
export async function localFile(scope: Scope, base: string, filename: string, scanned = false): Promise<LocalFile | null> {
  if (!filename || filename.includes('\0')) return null
  const root = scope.checkout.root
  let from = base
  let name = filename
  if (isAbsolute(filename)) {
    if (!filename.startsWith(root === sep ? sep : root + sep)) return null
    from = root
    name = filename.slice(root === sep ? 1 : root.length + 1)
  }
  const parts = name.split(sep)
  try {
    for (const [index, part] of parts.entries()) {
      if (part === '..') {
        if (from === root) return null
        from = join(from, '..')
      } else if (part && part !== '.') {
        from = join(from, part)
        if (scope.nestedRoots.has(from)) return null
        const info = await lstat(from)
        if (index === parts.length - 1) {
          return info.isFile() && await realpath(from) === from ? { path: from, stat: info } : null
        }
        if (!info.isDirectory() || (scanned && skipsDirectory(part))) return null
      }
    }
  } catch {
    return null
  }
  return null
}

/** Check the selected path and the file identity that was returned by the scan. */
export async function resolveMakefile(scope: Scope, ref: MakefileView): Promise<LocalFile> {
  if (typeof ref?.key !== 'string' || typeof ref.path !== 'string' || isAbsolute(ref.path) ||
      ref.path.split(sep).some((part) => !part || part === '.' || part === '..') || !isMakefile(basename(ref.path))) {
    throw new Error('Makefile 选择无效。')
  }
  const file = await localFile(scope, scope.checkout.root, ref.path, true)
  if (!file || fileView(scope, ref.path, file.stat).key !== ref.key) {
    throw new Error('Makefile 已删除、移动或替换。请刷新后重新选择。')
  }
  return file
}
