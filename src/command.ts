/** Convert verified local paths and one goal to the command string Orca 1.4.287 accepts. */
import { basename, dirname } from 'node:path'

export function validateTarget(target: unknown): asserts target is string {
  if (typeof target !== 'string' || !target.trim() || target.includes('\0')) throw new Error('请输入一个 Make 目标。')
  // GNU Make still interprets variable assignments after `--` (including `+=`, `:=`, `!=`).
  if (target.includes('=')) throw new Error('目标不能含有 =。GNU Make 会把它当作变量赋值。')
}

function shellWord(value: string): string {
  // Keep literal backslashes outside single quotes so both POSIX shells and fish preserve them.
  return `'${value.replace(/[\\']/g, (char) => char === "'" ? `'"'"'` : `'"\\\\"'`)}'`
}

const controls = /[\x00-\x1f\x7f-\x9f]/

export function makeCommand(file: string, target: string): string {
  validateTarget(target)
  const args = [dirname(file), basename(file), target]
  if (!args.some((arg) => controls.test(arg))) {
    return `command make -C ${shellWord(args[0])} -f ${shellWord(args[1])} -- ${shellWord(args[2])}`
  }
  // The terminal transport receives one printable line. A sentinel retains trailing newlines
  // through shell command substitution. Filesystem text is never part of the inner script.
  const encode = (arg: string) => arg.replace(/[\\\x00-\x1f\x7f-\x9f]/g, (char) =>
    [...Buffer.from(char)].map((byte) => `\\0${byte.toString(8).padStart(3, '0')}`).join(''))
  const script = 'dir=$(printf "%b." "$1"); file=$(printf "%b." "$2"); goal=$(printf "%b." "$3"); exec make -C "${dir%.}" -f "${file%.}" -- "${goal%.}"'
  return `/bin/sh -c ${shellWord(script)} makefile ${args.map((arg) => shellWord(encode(arg))).join(' ')}`
}

export function terminalTitle(project: string, context: string, target: string): string {
  const visible = (text: string, max: number) => text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').slice(0, max)
  return `Make · ${visible(target, 170)} · ${visible(context, 150)} · ${visible(project, 150)}`
}
