/** Index Makefile declarations without evaluating Make syntax or executing a recipe. */
import { constants } from 'node:fs'
import { lstat, open, readdir } from 'node:fs/promises'
import { dirname, isAbsolute, join, matchesGlob, relative, sep } from 'node:path'
import { localFile, type LocalFile, type Scope } from './files.ts'
import type { TargetView } from './protocol.ts'

type Word = { value: string; pattern: string; dynamic: boolean; wildcard: boolean; percent: boolean }
const assignment = /^(?:(?:override|export|private)\s+)*[^\s:=]+\s*(?:[:]{1,3}|[+?!])?=/
const directives = /^(?:ifeq|ifneq|ifdef|ifndef|else|endif|undefine|export|unexport|vpath)(?:\s|$)/
const special = /^(?:\.(?:PHONY|SUFFIXES|DEFAULT|PRECIOUS|INTERMEDIATE|NOTINTERMEDIATE|SECONDARY|SECONDEXPANSION|DELETE_ON_ERROR|IGNORE|LOW_RESOLUTION_TIME|SILENT|EXPORT_ALL_VARIABLES|NOTPARALLEL|ONESHELL|POSIX|WAIT)|\.\w+\.\w+)$/

/** GNU Make joins continued declarations and leaves the first physical line's recipe prefix. */
function* logicalLines(source: string) {
  let pending = ''
  let start = 1
  let line = 0
  for (const physical of source.split(/\r?\n/)) {
    line++
    if (!pending) start = line
    if ((physical.match(/\\+$/)?.[0].length ?? 0) % 2 === 1) {
      pending += physical.slice(0, -1) + ' '
    } else {
      yield { text: pending + physical, line: start }
      pending = ''
    }
  }
  if (pending) yield { text: pending, line: start }
}

/** A variable reference stays one token even when its expression contains blanks. */
function makeWords(text: string): Word[] {
  const words: Word[] = []
  let word: Word = { value: '', pattern: '', dynamic: false, wildcard: false, percent: false }
  const nesting: string[] = []
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '\\' && index + 1 < text.length) {
      const next = text[++index]
      word.value += next
      word.pattern += '*?['.includes(next) ? `[${next}]` : next
      if (next === '$') word.dynamic = true
      continue
    }
    if (char === '$') {
      word.dynamic = true
      const open = text[index + 1]
      if (open === '(' || open === '{') {
        nesting.push(open === '(' ? ')' : '}')
        word.value += char + open
        word.pattern += char + open
        index++
        continue
      }
    }
    if (nesting.length) {
      const close = nesting.at(-1)
      if (char === close) nesting.pop()
      else if ((close === ')' && char === '(') || (close === '}' && char === '{')) nesting.push(close)
    } else if (/\s/.test(char)) {
      if (word.value) words.push(word)
      word = { value: '', pattern: '', dynamic: false, wildcard: false, percent: false }
      continue
    }
    word.value += char
    word.pattern += char
    if ('*?['.includes(char)) word.wildcard = true
    if (char === '%') word.percent = true
  }
  if (word.value) words.push(word)
  return words
}

/** Locate syntax at the outer level. Colons from a Make function are never rules. */
function syntax(text: string) {
  let comment = -1
  let colon = -1
  let recipe = false
  const nesting: string[] = []
  for (let index = 0; index < text.length; index++) {
    const char = text[index]
    if (char === '\\') {
      index++
      continue
    }
    const close = nesting.at(-1)
    const next = text[index + 1]
    if (char === '$' && (next === '(' || next === '{')) {
      nesting.push(next === '(' ? ')' : '}')
      index++
    } else if (close) {
      if (char === close) nesting.pop()
      else if ((close === ')' && char === '(') || (close === '}' && char === '{')) nesting.push(close)
    } else if (char === '#') {
      comment = index
      break
    } else if (char === ':' && colon < 0) {
      colon = index
    } else if (char === ';' && colon >= 0) {
      recipe = true
    }
  }
  return { comment, colon, recipe }
}

/** Resolve literal and glob includes from make's initial cwd, including in nested includes. */
async function includeFiles(scope: Scope, cwd: string, word: Word): Promise<LocalFile[]> {
  if (word.dynamic || word.value.startsWith('~')) return []
  if (!word.wildcard) {
    const local = await localFile(scope, cwd, word.value)
    return local ? [local] : []
  }
  const root = scope.checkout.root
  let pattern = word.pattern
  let directories = [cwd]
  if (isAbsolute(pattern)) {
    const prefix = root === sep ? sep : root + sep
    if (!pattern.startsWith(prefix)) return []
    pattern = pattern.slice(prefix.length)
    directories = [root]
  }
  const files: LocalFile[] = []
  const parts = pattern.split(sep)
  for (const [index, part] of parts.entries()) {
    if (!part || part === '.') continue
    const next: string[] = []
    for (const directory of directories) {
      if (part === '..') {
        if (directory !== root) next.push(dirname(directory))
        continue
      }
      try {
        const names = /[*?[]/.test(part)
          ? (await readdir(directory)).filter((name) => (!name.startsWith('.') || part.startsWith('.')) && matchesGlob(name, part)).sort()
          : [part]
        for (const name of names) {
          if (index === parts.length - 1) {
            const file = await localFile(scope, directory, name)
            if (file) files.push(file)
          } else {
            const path = join(directory, name)
            if (!scope.nestedRoots.has(path) && (await lstat(path).catch(() => null))?.isDirectory()) next.push(path)
          }
        }
      } catch {
        // A missing or unreadable directory is just an unmatched include alternative.
      }
    }
    directories = next
  }
  return files
}

/** Index declared goals by first rule occurrence. `source` is relative to the checkout root. */
export async function indexMakefile(scope: Scope, entry: LocalFile, signal: AbortSignal) {
  const targets = new Map<string, TargetView>()
  const phony = new Map<string, TargetView>()
  const warnings: string[] = []
  const visited = new Set<string>()
  const active = new Set<string>()
  const cwd = dirname(entry.path)
  let recipePrefix = '\t'

  const add = (list: Map<string, TargetView>, lhs: string, note: string, source: string, line: number) => {
    for (const word of makeWords(lhs)) {
      const name = word.value
      if (word.dynamic || word.wildcard || word.percent || /[=\0]/.test(name) || special.test(name)) continue
      const old = list.get(name)
      if (!old) list.set(name, { name, note, source, line })
      else if (note && !old.note) list.set(name, { name, note, source, line })
    }
  }

  async function visit(file: LocalFile, via?: string): Promise<void> {
    signal.throwIfAborted()
    const source = relative(scope.checkout.root, file.path)
    if (active.has(file.path)) {
      warnings.push(`${via}：包含循环，已跳过 ${source}`)
      return
    }
    if (visited.has(file.path)) return
    visited.add(file.path)
    let text: string
    try {
      const handle = await open(file.path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
      try {
        const info = await handle.stat()
        if (!info.isFile() || info.dev !== file.stat.dev || info.ino !== file.stat.ino) throw new Error('文件已替换。')
        text = await handle.readFile({ encoding: 'utf8', signal })
      } finally {
        await handle.close()
      }
    } catch {
      signal.throwIfAborted()
      if (!via) throw new Error('无法读取 Makefile。请刷新后重试。')
      warnings.push(`${via}：无法读取 ${source}`)
      return
    }
    active.add(file.path)
    let defineDepth = 0
    let comments: string[] = []
    for (const { text: raw, line } of logicalLines(text)) {
      if (raw.startsWith(recipePrefix)) {
        comments = []
        continue
      }
      const trimmed = raw.trim()
      if (/^(?:(?:override|export|private)\s+)*define(?:\s|$)/.test(trimmed)) {
        defineDepth++
        comments = []
        continue
      }
      if (defineDepth) {
        if (/^endef(?:\s|$)/.test(trimmed)) defineDepth--
        continue
      }
      if (trimmed.startsWith('#')) {
        const note = trimmed.replace(/^#+\s*/, '')
        if (/[\p{L}\p{N}]/u.test(note)) comments.push(note)
        else comments = []
        continue
      }
      const { comment, colon, recipe } = syntax(trimmed)
      const code = (comment < 0 ? trimmed : trimmed.slice(0, comment)).trimEnd()
      const note = (!recipe && comment >= 0 && trimmed.startsWith('##', comment) ? trimmed.slice(comment + 2).trim() : '') || comments.join(' ')
      comments = []
      const includes = /^(include|-include|sinclude)\s+(.+)$/.exec(code)
      if (includes) {
        const where = `${source}:${line}`
        for (const word of makeWords(includes[2])) {
          signal.throwIfAborted()
          if (word.dynamic || word.value.startsWith('~')) continue
          const files = await includeFiles(scope, cwd, word)
          if (!files.length && includes[1] === 'include') warnings.push(`${where}：未读取 ${word.value}`)
          for (const include of files) await visit(include, where)
        }
        continue
      }
      const prefix = /^\.RECIPEPREFIX\s*(?::?=)\s*(.*)$/.exec(code)
      if (prefix && !prefix[1].includes('$')) recipePrefix = prefix[1][0] ?? '\t'
      if (colon < 0 || assignment.test(code) || directives.test(code)) continue
      const lhs = code.slice(0, colon).replace(/&$/, '').trimEnd()
      const rhs = code.slice(colon + 1).replace(/^:/, '').trimStart()
      if (lhs === '.PHONY') add(phony, rhs.split(';', 1)[0], note, source, line)
      else if (!assignment.test(rhs)) add(targets, lhs, note, source, line)
    }
    active.delete(file.path)
  }

  await visit(entry)
  for (const [name, target] of phony) if (!targets.has(name)) targets.set(name, target)
  return { targets: [...targets.values()], warnings }
}
