/** Process inspection helpers: own implementation reading /proc (v1 supports Linux only). */
import { readFile } from 'node:fs/promises'

/**
 * Read the Linux `/proc/<pid>/stat` fields we need.
 * Field 1 is pid, field 2 is the parenthesised command (may contain spaces/parens),
 * field 22 is starttime, field 5 is pgrp.
 * @returns {{ state: string, pgrp: string, starttime: string } | null}
 */
export async function readProcStat(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return null
  let text
  try {
    text = await readFile(`/proc/${pid}/stat`, 'utf8')
  } catch {
    return null
  }
  const close = text.lastIndexOf(')')
  if (close < 0) return null
  const rest = text.slice(close + 2).trim().split(/\s+/)
  if (rest.length < 20) return null
  return { state: rest[0], pgrp: rest[2], starttime: rest[19] }
}

/** True when a process with this pid exists (EPERM still means alive). */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code === 'EPERM'
  }
}

/** Linux kernel boot id, used to distinguish pid reuse across reboots; null when unavailable. */
export async function readBootId() {
  try {
    const id = (await readFile('/proc/sys/kernel/random/boot_id', 'utf8')).trim()
    return id.length > 0 ? id : null
  } catch {
    return null
  }
}
