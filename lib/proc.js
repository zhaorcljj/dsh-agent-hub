/** Process inspection helpers: own implementation reading /proc (v1 supports Linux only). */
import { readFile, readdir } from 'node:fs/promises'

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

/** Signal a process group without ever falling back to signalling pid 1 or the caller's group. */
export function signalProcessGroup(pgrp, signal) {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return false
  try {
    process.kill(-pgrp, signal)
    return true
  } catch {
    return false
  }
}

/**
 * Find live (non-zombie) members of a process group created by us. `minStarttime`
 * guards against pid/pgrp reuse: only processes that started at or after the
 * group leader are considered our descendants.
 * @param {number} pgrp
 * @param {{ minStarttime?: string }} [options]
 * @returns {Promise<number[]>}
 */
export async function findProcessGroupMembers(pgrp, { minStarttime } = {}) {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return []
  const target = String(pgrp)
  let min = null
  if (typeof minStarttime === 'string' && /^\d+$/.test(minStarttime)) {
    try { min = BigInt(minStarttime) } catch { min = null }
  }
  let names
  try {
    names = await readdir('/proc')
  } catch {
    return []
  }
  const members = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    const stat = await readProcStat(pid)
    if (!stat || stat.pgrp !== target || stat.state === 'Z') continue
    if (min !== null) {
      let starttime
      try { starttime = BigInt(stat.starttime) } catch { continue }
      if (starttime < min) continue
    }
    members.push(pid)
  }
  return members
}

/**
 * Signal a process group only after verifying that at least one member belongs
 * to the process we started (pgrp match and a valid starttime floor).
 * Returns false when verification fails so callers can fall back to the leader.
 */
export async function signalVerifiedProcessGroup(pgrp, signal, { minStarttime } = {}) {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return false
  // Never signal an unverified process group: without the leader's starttime
  // the group may have been reused or not belong to us. Callers fall back to
  // signalling only the tracked leader pid.
  if (typeof minStarttime !== 'string' || !/^\d+$/.test(minStarttime)) return false
  const members = await findProcessGroupMembers(pgrp, { minStarttime })
  if (members.length === 0) return false
  return signalProcessGroup(pgrp, signal)
}
