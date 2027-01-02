/** Single-instance coordination through an exclusive lockfile in the data directory. */
import { open, unlink, chmod, link, rename, mkdir } from 'node:fs/promises'
import { constants as fsConstants } from 'node:fs'
import { join, dirname } from 'node:path'
import { randomUUID } from 'node:crypto'
import { fsyncDir, warnFs } from './fs.js'
import { sleep } from './util.js'
import { isProcessAlive, readBootId, readProcStat } from './proc.js'

export const LOCK_FILE = 'hub.lock'
const RECLAIM_FILE = 'hub.lock.reclaim'
let linkFallbackWarned = false

/**
 * Create `path` exclusively with complete content: write a private temp file,
 * fsync it, then hard-link it into place. link(2) is atomic and fails with EEXIST
 * when the target exists, so readers never observe a half-written lock or guard.
 */
async function createExclusiveFile(path, content, mode = 0o600) {
  const temp = `${path}.tmp-${process.pid}-${randomUUID()}`
  let handle
  try {
    handle = await open(temp, 'wx', mode)
    await handle.writeFile(content, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    try {
      await chmod(temp, mode)
    } catch (error) {
      warnFs(`could not enforce mode ${mode.toString(8)} on lock file: ${error?.code ?? 'error'}`)
    }
    try {
      await link(temp, path)
      return true
    } catch (error) {
      if (error?.code === 'EEXIST') return false
      // NTFS supports hard links, but FAT/exFAT and some network shares do not.
      // Fall back to an exclusive direct create so single-instance locking still works.
      if (process.platform === 'win32' && ['EPERM', 'ENOSYS', 'ENOTSUP', 'EXDEV'].includes(error?.code)) {
        if (!linkFallbackWarned) {
          linkFallbackWarned = true
          warnFs(`hard link unavailable (${error.code}); using exclusive file creation for ${path}`)
        }
        let direct
        try {
          direct = await open(path, 'wx', mode)
          await direct.writeFile(content, 'utf8')
          await direct.sync()
          return true
        } catch (directError) {
          if (directError?.code === 'EEXIST') return false
          if (direct) {
            await direct.close().catch(() => {})
            direct = undefined
            await unlink(path).catch(() => {})
          }
          throw directError
        } finally {
          await direct?.close().catch(() => {})
        }
      }
      throw error
    }
  } finally {
    await handle?.close().catch(() => {})
    await unlink(temp).catch(() => {})
  }
}

async function readLockText(file) {
  let handle
  try {
    handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    return await handle.readFile('utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  } finally {
    await handle?.close().catch(() => {})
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
  // 'unknown' means the boot id could not be read; never treat that as proof
  // that a live process (already verified by pid + starttime) is stale.
  const lockBootId = lock.bootId === 'unknown' ? '' : lock.bootId
  const liveBootId = currentBootId === 'unknown' ? '' : currentBootId
  if (liveBootId && lockBootId && lock.bootId !== currentBootId) return false
  return true
}

async function acquireReclaimGuard(dataDir, self, currentBootId) {
  const path = join(dataDir, RECLAIM_FILE)
  for (let attempt = 0; attempt < 200; attempt++) {
    if (await createExclusiveFile(path, `${JSON.stringify(self)}\n`)) {
      const readBack = parseLock(await readLockText(path))
      if (readBack && readBack.token === self.token) {
        try {
          await fsyncDir(dirname(path))
        } catch (error) {
          warnFs(`directory fsync failed after guard create: ${error?.code ?? 'error'}`)
        }
        return { path, token: self.token }
      }
      // The guard we created is no longer ours; never remove an unknown guard.
      await sleep(20)
      continue
    }
    const text = await readLockText(path)
    if (text === undefined) continue
    const existing = parseLock(text)
    if (!existing || await isLockActive(existing, currentBootId)) {
      // A valid live guard or an unknown (unparseable) guard is never deleted.
      await sleep(20)
      continue
    }
    // The guard's owner is gone: claim the stale guard by an atomic rename so
    // only one reclaimer wins; the loser sees ENOENT and retries cleanly.
    const trash = `${path}.stale-${process.pid}-${randomUUID()}`
    try {
      await rename(path, trash)
      await unlink(trash).catch(() => {})
      warnFs(`recycled a stale lock reclaim guard (pid=${existing.pid})`)
    } catch (error) {
      if (error?.code !== 'ENOENT') throw error
    }
  }
  throw new Error('agent-hub: unable to acquire lock reclaim guard')
}

async function releaseReclaimGuard(guard) {
  if (!guard?.path) return
  const text = await readLockText(guard.path)
  if (text === undefined) return
  const existing = parseLock(text)
  // Only remove the guard we created; an invalid or foreign guard is left alone.
  if (!existing || existing.token !== guard.token) return
  await unlink(guard.path).catch(() => {})
}

/**
 * Try to claim the data directory.
 * @returns {Promise<{ locked: boolean, lock: object, acquired: boolean, warnings: string[] }>}
 */
export async function acquireLock(dataDir) {
  const warnings = []
  await mkdir(dataDir, { recursive: true, mode: 0o700 })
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
    if (await createExclusiveFile(lockPath, `${JSON.stringify(self, null, 2)}\n`)) {
      try {
        await fsyncDir(dirname(lockPath))
      } catch (error) {
        warnFs(`directory fsync failed after lock create: ${error?.code ?? 'error'}`)
      }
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
