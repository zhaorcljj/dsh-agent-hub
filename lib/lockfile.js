/** Single-instance coordination through an exclusive lockfile in the data directory. */
import { open, readFile, unlink, chmod } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { ensureDir, fsyncDir } from './fs.js'
import { isProcessAlive, readBootId, readProcStat } from './proc.js'

export const LOCK_FILE = 'hub.lock'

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
    if (value && typeof value === 'object' && typeof value.pid === 'number') return value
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
  if (!isProcessAlive(lock.pid)) return false
  const stat = await readProcStat(lock.pid)
  if (!stat) return false
  if (typeof lock.starttime === 'string' && lock.starttime.length > 0 && lock.starttime !== stat.starttime) return false
  if (typeof lock.bootId === 'string' && lock.bootId.length > 0 && currentBootId) {
    if (lock.bootId !== currentBootId) return false
  }
  return true
}

/**
 * Try to claim the data directory.
 * @returns {Promise<{ locked: boolean, lock: object, acquired: boolean, warnings: string[] }>}
 */
export async function acquireLock(dataDir) {
  const warnings = []
  await ensureDir(dataDir)
  const lockPath = join(dataDir, LOCK_FILE)
  const selfStat = await readProcStat(process.pid)
  const self = {
    pid: process.pid,
    starttime: selfStat?.starttime ?? null,
    bootId: await readBootId(),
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
    warnings.push(
      existing
        ? `recycled a stale agent-hub lockfile (pid=${existing.pid})`
        : 'recycled a corrupt agent-hub lockfile',
    )
    await unlink(lockPath).catch(() => {})
  }
  throw new Error('agent-hub: unable to acquire data directory lock')
}

/** Release our own lockfile; leaves a lock owned by another process untouched. */
export async function releaseLock(dataDir, self) {
  const lockPath = join(dataDir, LOCK_FILE)
  const text = await readLockText(lockPath)
  if (text === undefined) return
  const existing = parseLock(text)
  if (!existing) return
  if (existing.pid !== self.pid) return
  if (typeof existing.starttime === 'string' && typeof self.starttime === 'string' && existing.starttime !== self.starttime) return
  await unlink(lockPath).catch(() => {})
}
