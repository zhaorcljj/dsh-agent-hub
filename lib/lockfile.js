/** Single-instance coordination through an exclusive lockfile in the data directory. */
import { open, readFile, unlink, chmod } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { ensureDir, fsyncDir, pathExists } from './fs.js'
import { sleep } from './util.js'
import { isProcessAlive, readBootId, readProcStat } from './proc.js'

export const LOCK_FILE = 'hub.lock'
const RECLAIM_FILE = 'hub.lock.reclaim'

async function readLockText(file) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

function parseLock(text) {
  if (typeof text !== 'string') return undefined
  try {
    const value = JSON.parse(text)
    if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined
    if (!Number.isInteger(value.pid) || value.pid <= 0) return undefined
    if (typeof value.starttime !== 'string' || value.starttime.length === 0) return undefined
    if (typeof value.bootId !== 'string' || value.bootId.length === 0) return undefined
    if (typeof value.token !== 'string' || value.token.length === 0) return undefined
    return value
  } catch {
    // corrupt lock treat as stale
  }
  return undefined
}

/**
 * Decide whether an existing lock belongs to a live process.
 * A lock is live only when the pid exists, its recorded starttime matches the
 * current process start time (guards pid reuse), and the boot id is compatible.
 */
export async function isLockActive(lock, currentBootId) {
  if (!lock || !Number.isInteger(lock.pid) || lock.pid <= 0) return false
  if (typeof lock.starttime !== 'string' || lock.starttime.length === 0) return false
  if (typeof lock.bootId !== 'string' || lock.bootId.length === 0) return false
  if (!isProcessAlive(lock.pid)) return false
  const stat = await readProcStat(lock.pid)
  if (!stat) return false
  if (lock.starttime !== stat.starttime) return false
  if (currentBootId && lock.bootId !== currentBootId) return false
  return true
}

async function acquireReclaimGuard(dataDir, self, currentBootId) {
  const path = join(dataDir, RECLAIM_FILE)
  for (let attempt = 0; attempt < 100; attempt++) {
    let handle
    try {
      handle = await open(path, 'wx', 0o600)
      await handle.writeFile(`${JSON.stringify(self)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      await chmod(path, 0o600).catch(() => {})
      return { path, token: self.token }
    } catch (error) {
      await handle?.close().catch(() => {})
      if (error?.code !== 'EEXIST') throw error
    }
    const text = await readLockText(path)
    if (text === undefined) continue
    const existing = parseLock(text)
    if (existing && await isLockActive(existing, currentBootId)) {
      await sleep(20)
      continue
    }
    // The guard's owner is gone (or the guard is corrupt): remove it and retry.
    await unlink(path).catch(() => {})
  }
  throw new Error('agent-hub: unable to acquire lock reclaim guard')
}

async function releaseReclaimGuard(guard) {
  if (!guard?.path) return
  const text = await readLockText(guard.path)
  if (text === undefined) return
  const existing = parseLock(text)
  if (existing && existing.token !== guard.token) return
  await unlink(guard.path).catch(() => {})
}

/**
 * Try to claim the data directory.
 * @returns {Promise<{ locked: boolean, lock: object, acquired: boolean, warnings: string[] }>}
 */
export async function acquireLock(dataDir) {
  const warnings = []
  if (!(await pathExists(dataDir))) await ensureDir(dataDir)
  const lockPath = join(dataDir, LOCK_FILE)
  const selfStat = await readProcStat(process.pid)
  if (!selfStat || !selfStat.starttime) throw new Error('agent-hub: cannot read own process stat')
  const self = {
    pid: process.pid,
    starttime: selfStat.starttime,
    bootId: (await readBootId()) ?? 'unknown',
    token: randomUUID(),
  }
  const currentBootId = self.bootId

  for (let attempt = 0; attempt < 4; attempt++) {
    let handle
    try {
      handle = await open(lockPath, 'wx', 0o600)
      await handle.writeFile(`${JSON.stringify(self, null, 2)}\n`, 'utf8')
      await handle.sync()
      await handle.close()
      handle = undefined
      await chmod(lockPath, 0o600).catch(() => {})
      await fsyncDir(dirname(lockPath))
      // Read back our freshly created lock and verify it is still the same token
      // before reporting the data directory as exclusively ours.
      const readBack = parseLock(await readLockText(lockPath))
      if (!readBack || readBack.token !== self.token) {
        warnings.push('agent-hub: lock verification failed after create; refusing ownership')
        return {
          locked: true,
          lock: readBack ?? { pid: process.pid, starttime: self.starttime, bootId: self.bootId, token: 'unknown' },
          acquired: false,
          warnings,
        }
      }
      return { locked: false, lock: self, acquired: true, warnings }
    } catch (error) {
      await handle?.close().catch(() => {})
      if (error?.code !== 'EEXIST') throw error
    }

    const existingText = await readLockText(lockPath)
    if (existingText === undefined) continue
    const existing = parseLock(existingText)
    if (existing && await isLockActive(existing, currentBootId)) {
      return {
        locked: true,
        lock: { pid: existing.pid, starttime: existing.starttime ?? null, bootId: existing.bootId ?? null },
        acquired: false,
        warnings,
      }
    }
    const guard = await acquireReclaimGuard(dataDir, self, currentBootId)
    try {
      const againText = await readLockText(lockPath)
      if (againText !== undefined) {
        const again = parseLock(againText)
        if (again && await isLockActive(again, currentBootId)) {
          return {
            locked: true,
            lock: { pid: again.pid, starttime: again.starttime ?? null, bootId: again.bootId ?? null },
            acquired: false,
            warnings,
          }
        }
        warnings.push(
          again
            ? `recycled a stale agent-hub lockfile (pid=${again.pid})`
            : 'recycled a corrupt agent-hub lockfile',
        )
        await unlink(lockPath).catch(() => {})
      }
    } finally {
      await releaseReclaimGuard(guard)
    }
  }
  throw new Error('agent-hub: unable to acquire data directory lock')
}

/** Release our own lockfile; leaves a lock owned by another process untouched. */
export async function releaseLock(dataDir, self) {
  const lockPath = join(dataDir, LOCK_FILE)
  const matches = (existing) => {
    if (!existing) return false
    if (existing.pid !== self.pid) return false
    if (existing.starttime !== self.starttime) return false
    if (self.bootId && existing.bootId !== self.bootId) return false
    if (self.token && existing.token !== self.token) return false
    return true
  }
  // Fast-path check avoids taking the guard when there is nothing to release.
  if (!matches(parseLock(await readLockText(lockPath)))) return
  // Serialize release against concurrent stale-lock reclaim: re-read and verify
  // under the same guard used by acquireLock before unlinking.
  const guard = await acquireReclaimGuard(dataDir, self, self.bootId)
  try {
    const existing = parseLock(await readLockText(lockPath))
    if (!matches(existing)) return
    await unlink(lockPath).catch(() => {})
  } finally {
    await releaseReclaimGuard(guard)
  }
}
