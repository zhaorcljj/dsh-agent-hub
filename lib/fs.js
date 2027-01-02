/** Durable filesystem primitives: atomic JSON writes, fsync, permissions and JSONL helpers. */
import { open, readFile, rename, unlink, mkdir, chmod, readdir, rm, stat, copyFile, lstat } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'
import { constants as fsConstants } from 'node:fs'

let warnSink = null

/** Register a process-local sink for non-fatal durability/permission warnings. */
export function setFsWarnSink(handler) {
  warnSink = typeof handler === 'function' ? handler : null
}

/** Report a non-fatal durability/permission warning through the registered sink. */
export function warnFs(message) {
  try {
    warnSink?.(message)
  } catch {
    // never let warning delivery break a filesystem operation
  }
}

export async function ensureDir(dir, mode = 0o700, { strict = false } = {}) {
  await mkdir(dir, { recursive: true, mode })
  try {
    await chmod(dir, mode)
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EINVAL') throw error
    if (strict) throw error
    warnFs(`could not enforce mode ${mode.toString(8)} on directory: ${error?.code ?? 'error'}`)
  }
}

export async function fsyncDir(dir) {
  if (process.platform === 'win32') return
  let handle
  try {
    handle = await open(dir, 'r')
    await handle.sync()
  } catch (error) {
    if (error?.code !== 'EINVAL' && error?.code !== 'EPERM' && error?.code !== 'EBADF' && error?.code !== 'EISDIR') {
      throw error
    }
    warnFs(`directory fsync failed: ${error?.code ?? 'error'}`)
  } finally {
    await handle?.close().catch(() => {})
  }
}

async function renameForReplace(temp, file) {
  const attempts = process.platform === 'win32' ? 5 : 1
  for (let attempt = 1; ; attempt++) {
    try {
      await rename(temp, file)
      return
    } catch (error) {
      if (attempt >= attempts || !['EPERM', 'EBUSY', 'EACCES'].includes(error?.code)) throw error
      await new Promise(resolve => setTimeout(resolve, 20 * attempt))
    }
  }
}

/**
 * Atomically replace `file` with `content`: write a sibling temp file, fsync it,
 * rename over the target, then fsync the directory. The previous file survives any
 * failure before the rename.
 */
export async function writeFileAtomic(file, content, mode = 0o600) {
  const dir = dirname(file)
  await ensureDir(dir)
  const temp = join(dir, `.${basename(file)}.tmp-${process.pid}-${randomBytes(6).toString('hex')}`)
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
      if (process.platform !== 'win32') throw error
      warnFs(`could not enforce mode ${mode.toString(8)} on temp file: ${error?.code ?? 'error'}`)
    }
    await renameForReplace(temp, file)
    try {
      await fsyncDir(dir)
    } catch (error) {
      warnFs(`directory fsync failed after rename: ${error?.code ?? 'error'}`)
    }
  } catch (error) {
    await handle?.close().catch(() => {})
    await unlink(temp).catch(() => {})
    throw error
  }
}

export async function writeJsonAtomic(file, value, mode = 0o600) {
  await writeFileAtomic(file, `${JSON.stringify(value, null, 2)}\n`, mode)
}

/** Append text and fsync; mode 0600 applies when the file is created. */
export async function appendFileSynced(file, text, mode = 0o600) {
  const dir = dirname(file)
  await ensureDir(dir)
  const existed = await pathExists(file)
  let handle
  try {
    // O_NOFOLLOW prevents appending through a symlink planted in the data tree.
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_APPEND | (fsConstants.O_NOFOLLOW ?? 0)
    handle = await open(file, flags, mode)
    const info = await handle.stat()
    if (!info.isFile()) {
      const error = new Error('not a regular file')
      error.code = 'EINVAL'
      throw error
    }
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    try {
      await chmod(file, mode)
    } catch (error) {
      if (!existed && process.platform !== 'win32') throw error
      warnFs(`could not enforce mode ${mode.toString(8)} on existing file: ${error?.code ?? 'error'}`)
    }
  } catch (error) {
    await handle?.close().catch(() => {})
    throw error
  }
}

export async function pathExists(file) {
  try {
    await stat(file)
    return true
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return false
    throw error
  }
}

export async function readTextMaybe(file) {
  try {
    return await readFile(file, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

/**
 * Read a file into a Buffer only when its size stays within `maxBytes`.
 * Oversized files raise an error with code `EFBIG` without loading their contents.
 */
export async function readBufferLimitedMaybe(file, maxBytes) {
  let handle
  try {
    handle = await open(file, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0))
    const info = await handle.stat()
    if (!info.isFile()) {
      const error = new Error('not a regular file')
      error.code = 'EINVAL'
      throw error
    }
    if (Number.isFinite(info.size) && info.size > maxBytes) {
      const error = new Error(`file exceeds ${maxBytes} byte limit`)
      error.code = 'EFBIG'
      throw error
    }
    // Read at most maxBytes + 1 bytes so a file that grows after stat() can
    // never be loaded past the limit.
    const chunks = []
    let total = 0
    const chunkSize = Math.min(Math.max(maxBytes + 1, 1), 64 * 1024)
    for (;;) {
      const remaining = maxBytes - total + 1
      const chunk = Buffer.allocUnsafe(Math.min(remaining, chunkSize))
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null)
      if (bytesRead === 0) break
      total += bytesRead
      if (total > maxBytes) {
        const error = new Error(`file exceeds ${maxBytes} byte limit`)
        error.code = 'EFBIG'
        throw error
      }
      chunks.push(chunk.subarray(0, bytesRead))
    }
    return Buffer.concat(chunks, total)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  } finally {
    await handle?.close().catch(() => {})
  }
}

/** Read a UTF-8 file only when its size stays within `maxBytes`. */
export async function readTextLimitedMaybe(file, maxBytes) {
  const buffer = await readBufferLimitedMaybe(file, maxBytes)
  if (buffer === undefined) return undefined
  return buffer.toString('utf8')
}

export async function readJsonMaybe(file, maxBytes = 64 * 1024) {
  const buffer = await readBufferLimitedMaybe(file, maxBytes)
  if (buffer === undefined) return { exists: false }
  const text = buffer.toString('utf8')
  return { exists: true, value: JSON.parse(text), text }
}

export async function removeTree(target) {
  await rm(target, { recursive: true, force: true })
}

/** Rename a damaged data file to `<name>.corrupt-<timestamp>` and keep it in place. */
export async function quarantineFile(file, tag = 'corrupt') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = `${file}.${tag}-${stamp}`
  await rename(file, target)
  return target
}

export async function copyBackup(file, tag = 'incomplete') {
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const target = `${file}.${tag}-${stamp}`
  await copyFile(file, target)
  try {
    await chmod(target, 0o600)
  } catch (error) {
    warnFs(`could not enforce mode 600 on backup file: ${error?.code ?? 'error'}`)
  }
  return target
}

/**
 * Best-effort recursive permission tightening (directories 0700, files 0600).
 * Symlinks are skipped and failures are reported through the warning sink.
 */
export async function hardenTree(root) {
  let info
  try {
    info = await lstat(root)
  } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (info.isSymbolicLink()) return
  if (info.isDirectory()) {
    try {
      await chmod(root, 0o700)
    } catch (error) {
      warnFs(`could not enforce mode 700 on directory: ${error?.code ?? 'error'}`)
      return
    }
    let entries
    try {
      entries = await readdir(root, { withFileTypes: true })
    } catch (error) {
      if (error?.code === 'ENOENT') return
      throw error
    }
    for (const entry of entries) {
      await hardenTree(join(root, entry.name))
    }
    return
  }
  if (info.isFile()) {
    try {
      await chmod(root, 0o600)
    } catch (error) {
      warnFs(`could not enforce mode 600 on file: ${error?.code ?? 'error'}`)
    }
  }
}
