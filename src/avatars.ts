/** Resolve GitHub owner avatars into Orca's private, plugin-local image cache. */
import { execFile } from 'node:child_process'
import { mkdir, rename, rm, stat, writeFile } from 'node:fs/promises'
import { promisify } from 'node:util'
import { randomUUID } from 'node:crypto'

const exec = promisify(execFile)
const cache = new URL('../.orca/makefile-avatars/', import.meta.url)
const relativeCache = '.orca/makefile-avatars/'
const maximumBytes = 128 * 1024
const maxAge = 7 * 24 * 60 * 60 * 1000
const pngHeader = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])
const downloadByOwner = new Map<string, Promise<string | null>>()
const formats = ['png', 'jpg', 'webp'] as const

/** Accept standard GitHub remote forms. Only the normalized owner crosses the network. */
export function githubOwner(remote: string): string | null {
  let path: string
  if (/^git@github\.com:/i.test(remote)) {
    path = remote.slice('git@github.com:'.length)
  } else {
    try {
      const url = new URL(remote)
      if (url.hostname !== 'github.com' || !['https:', 'http:', 'ssh:', 'git:'].includes(url.protocol)) return null
      path = url.pathname.slice(1)
    } catch {
      return null
    }
  }
  const [, owner] = /^([a-z0-9](?:[a-z0-9-]{0,37}[a-z0-9])?)\/[a-z0-9_.-]+\/?$/i.exec(path) ?? []
  return owner?.toLowerCase() ?? null
}

async function cacheAvatar(owner: string): Promise<string | null> {
  let cached: string | null = null
  for (const extension of formats) {
    const name = `${owner}.${extension}`
    const info = await stat(new URL(name, cache)).catch(() => null)
    if (!info?.isFile() || info.size > maximumBytes) continue
    cached = relativeCache + name
    if (Date.now() - info.mtimeMs < maxAge) return cached
  }
  const signal = AbortSignal.timeout(5_000)
  const temporary = new URL(`${owner}.${randomUUID()}.tmp`, cache)
  try {
    const response = await fetch(`https://github.com/${owner}.png?size=64`, { signal, redirect: 'manual' })
    const location = response.headers.get('location')
    if (!location || response.status !== 302) return cached
    const redirect = new URL(location)
    if (redirect.origin !== 'https://avatars.githubusercontent.com' || !/^\/(?:u|in)\/\d+$/.test(redirect.pathname)) return cached
    const image = await fetch(redirect, { signal, redirect: 'error' })
    if (!image.ok || !image.body) return cached
    const chunks: Uint8Array[] = []
    let bytes = 0
    const reader = image.body.getReader()
    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        bytes += value.byteLength
        if (bytes > maximumBytes) return cached
        chunks.push(value)
      }
    } finally {
      await reader.cancel().catch(() => {})
    }
    const body = Buffer.concat(chunks, bytes)
    const extension = matchFormat(body)
    if (!extension) return cached
    const name = `${owner}.${extension}`
    await mkdir(cache, { recursive: true })
    await writeFile(temporary, body, { flag: 'wx' })
    await rename(temporary, new URL(name, cache))
    return relativeCache + name
  } catch {
    return cached
  } finally {
    await rm(temporary, { force: true }).catch(() => {})
  }
}

/** Validate the bytes even when the CDN content type or URL has another extension. */
function matchFormat(body: Buffer): (typeof formats)[number] | null {
  if (body.subarray(0, pngHeader.length).equals(pngHeader)) return 'png'
  if (body[0] === 0xff && body[1] === 0xd8 && body[2] === 0xff) return 'jpg'
  if (body.toString('ascii', 0, 4) === 'RIFF' && body.toString('ascii', 8, 12) === 'WEBP') return 'webp'
  return null
}

/** Read only local remote configuration and coalesce downloads for shared owners. */
export async function projectAvatar(root: string, signal: AbortSignal) {
  try {
    const { stdout } = await exec('git', ['-C', root, 'config', '--local', '--null', '--get-regexp', '^remote\\..*\\.url$'], { signal })
    const remotes = stdout.split('\0').map((line) => line.split('\n', 2))
    const origin = remotes.find(([key]) => key === 'remote.origin.url')
    const owner = (origin ? githubOwner(origin[1] ?? '') : null) ?? remotes.map(([, url]) => githubOwner(url ?? '')).find(Boolean)
    if (!owner || signal.aborted) return null
    let pending = downloadByOwner.get(owner)
    if (!pending) {
      pending = cacheAvatar(owner).finally(() => downloadByOwner.delete(owner))
      downloadByOwner.set(owner, pending)
    }
    const path = await pending
    return path ? { owner, path } : null
  } catch {
    return null
  }
}
