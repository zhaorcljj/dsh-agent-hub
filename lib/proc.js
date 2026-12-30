/** Process inspection helpers: Linux /proc plus the Windows Win32 process backend. */
import { readFile, readdir } from 'node:fs/promises'
import {
  findWindowsProcessTreeMembers,
  readWindowsBootId,
  readWindowsProcessStat,
  signalWindowsProcessTree,
} from './win32.js'

export const PROC_ENUM_FAILED = 'PROC_ENUM_FAILED'

/**
 * Read the Linux `/proc/<pid>/stat` fields we need.
 * Field 1 is pid, field 2 is the parenthesised command (may contain spaces/parens),
 * field 22 is starttime, field 5 is pgrp.
 * @returns {{ state: string, pgrp: string, starttime: string } | null}
 */
export async function readProcStat(pid, root = '/proc') {
  if (!Number.isInteger(pid) || pid <= 0) return null
  if (process.platform === 'win32') return readWindowsProcessStat(pid)
  let text
  try {
    text = await readFile(`${root}/${pid}/stat`, 'utf8')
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
  if (process.platform === 'win32') return readWindowsBootId()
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
  if (process.platform === 'win32') return signalWindowsProcessTree(pgrp)
  try {
    process.kill(-pgrp, signal)
    return true
  } catch {
    return false
  }
}

function parseStarttime(value) {
  if (typeof value !== 'string' || !/^\d+$/.test(value)) return null
  try { return BigInt(value) } catch { return null }
}

/**
 * Check the process group leader still has the identity we recorded:
 * pid === pgrp, real pgrp matches, and (when supplied) the full starttime is
 * exactly the recorded one rather than merely "at or after" it.
 * @returns {Promise<{ state: 'match' | 'missing' | 'mismatch', stat: object | null }>}
 */
export async function verifyProcessGroupLeader(pgrp, expectedStarttime, root = '/proc') {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return { state: 'missing', stat: null }
  const stat = await readProcStat(pgrp, root)
  if (!stat) return { state: 'missing', stat: null }
  if (stat.pgrp !== String(pgrp)) return { state: 'mismatch', stat }
  if (expectedStarttime !== undefined && expectedStarttime !== null) {
    const expected = parseStarttime(expectedStarttime)
    if (expected === null) return { state: 'mismatch', stat }
    if (stat.starttime !== expectedStarttime) return { state: 'mismatch', stat }
  }
  return { state: 'match', stat }
}

/**
 * Find live (non-zombie) members of a process group. `minStarttime` is the
 * leader's recorded starttime: descendants can only have started at or after
 * it, so older members belong to a reused group and are skipped.
 * @param {number} pgrp
 * @param {{ minStarttime?: string | null, exclude?: Set<number>, root?: string }} [options]
 * @returns {Promise<number[]>}
 */
export async function findProcessGroupMembers(pgrp, { minStarttime, exclude, root = '/proc' } = {}) {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return []
  if (process.platform === 'win32') {
    return await findWindowsProcessTreeMembers(pgrp, { minStarttime, exclude })
  }
  const target = String(pgrp)
  const min = parseStarttime(minStarttime)
  let names
  try {
    names = await readdir(root)
  } catch (error) {
    // An unreadable /proc says nothing about whether the group is empty.
    // Surface it as an enumeration failure so callers report 'unverified'
    // instead of silently treating the group as drained.
    const failure = new Error(`无法枚举进程组（/proc 不可读）: ${error?.code ?? 'error'}`)
    failure.code = PROC_ENUM_FAILED
    throw failure
  }
  const members = []
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue
    const pid = Number(name)
    if (exclude?.has(pid)) continue
    const stat = await readProcStat(pid, root)
    if (!stat || stat.pgrp !== target || stat.state === 'Z') continue
    if (min !== null) {
      const starttime = parseStarttime(stat.starttime)
      if (starttime === null || starttime < min) continue
    }
    members.push(pid)
  }
  return members
}

/**
 * Signal a process group only when its identity is verifiable:
 * - the leader's full starttime must match when `expectedStarttime` is given
 *   (identity + starttime, not just a floor);
 * - when the leader already exited, only members whose starttime is at or
 *   after the recorded leader starttime are considered (a live leader with a
 *   different starttime means the group id was reused and we refuse to signal);
 * - when no starttime was recorded at all, refuse rather than guess.
 * Returns `{ state, members }` where state is:
 * - 'signalled': the group was verified and signalled (members observed before
 *   signalling);
 * - 'empty': the group was verified/absent and has no live members (normal
 *   shutdown path; no signal needed);
 * - 'unverified': identity could not be established; nothing was signalled.
 */
export async function signalVerifiedProcessGroup(pgrp, signal, { expectedStarttime, minStarttime, root = '/proc' } = {}) {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return { state: 'unverified', members: [] }
  const floorRaw = parseStarttime(expectedStarttime) !== null
    ? expectedStarttime
    : (parseStarttime(minStarttime) !== null ? minStarttime : null)
  if (floorRaw === null) return { state: 'unverified', members: [] }
  let leader
  try {
    leader = await verifyProcessGroupLeader(pgrp, expectedStarttime ?? null, root)
  } catch (error) {
    if (error?.code === PROC_ENUM_FAILED) return { state: 'unverified', members: [], reason: 'enumerate-failed' }
    throw error
  }
  if (leader.state === 'mismatch') return { state: 'unverified', members: [] }
  const floor = parseStarttime(floorRaw)
  // On Windows pgrp === pid, so a reused PID is a fresh leader. When the
  // caller only supplied a floor (no expectedStarttime), refuse to treat a
  // different leader starttime as a drained group.
  if (leader.state === 'match' && leader.stat) {
    const current = parseStarttime(leader.stat.starttime)
    if (current === null || current !== floor) return { state: 'unverified', members: [] }
  }
  let members
  try {
    members = await findProcessGroupMembers(pgrp, { minStarttime: floorRaw, root })
  } catch (error) {
    if (error?.code === PROC_ENUM_FAILED) return { state: 'unverified', members: [], reason: 'enumerate-failed' }
    throw error
  }
  if (members.length === 0) return { state: 'empty', members: [] }
  // Re-check after listing: a reused group whose leader appeared in between
  // must not be signalled.
  let recheck
  try {
    recheck = await verifyProcessGroupLeader(pgrp, expectedStarttime ?? null, root)
  } catch (error) {
    if (error?.code === PROC_ENUM_FAILED) return { state: 'unverified', members: [], reason: 'enumerate-failed' }
    throw error
  }
  if (recheck.state === 'mismatch') return { state: 'unverified', members: [] }
  if (recheck.state === 'match') {
    const current = parseStarttime(recheck.stat?.starttime)
    if (current === null || current < floor) return { state: 'unverified', members: [] }
  }
  if (!signalProcessGroup(pgrp, signal)) {
    if (process.platform === 'win32') {
      let signalledAny = false
      for (const pid of members) {
        try {
          process.kill(pid, signal)
          signalledAny = true
        } catch {}
      }
      if (signalledAny) return { state: 'signalled', members }
    }
    return { state: 'unverified', members: [] }
  }
  return { state: 'signalled', members }
}

/**
 * Wait until no live member of the verified process group remains.
 * @returns {Promise<boolean>} true when the group has drained.
 */
export async function waitForProcessGroupExit(pgrp, { expectedStarttime, minStarttime, timeoutMs = 2000, pollMs = 50, root = '/proc', members: knownMembers } = {}) {
  if (!Number.isInteger(pgrp) || pgrp <= 1) return true
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0)
  if (process.platform === 'win32') {
    let tracked
    if (Array.isArray(knownMembers)) {
      tracked = [...new Set(knownMembers.filter(pid => Number.isInteger(pid) && pid > 1))]
    } else {
      try {
        tracked = await findProcessGroupMembers(pgrp, { minStarttime: expectedStarttime ?? minStarttime, root })
      } catch (error) {
        if (error?.code === PROC_ENUM_FAILED) return false
        throw error
      }
    }
    for (;;) {
      if (tracked.every(pid => !isProcessAlive(pid))) return true
      if (Date.now() >= deadline) return false
      await new Promise(resolve => setTimeout(resolve, pollMs))
    }
  }
  const floorRaw = parseStarttime(expectedStarttime) !== null
    ? expectedStarttime
    : (parseStarttime(minStarttime) !== null ? minStarttime : null)
  for (;;) {
    let members
    try {
      members = floorRaw === null
        ? await findProcessGroupMembers(pgrp, { root })
        : await findProcessGroupMembers(pgrp, { minStarttime: floorRaw, root })
    } catch (error) {
      // Enumeration failure means "not verified as drained", never "exited".
      if (error?.code === PROC_ENUM_FAILED) return false
      throw error
    }
    if (members.length === 0) return true
    if (Date.now() >= deadline) return false
    await new Promise(resolve => setTimeout(resolve, pollMs))
  }
}
