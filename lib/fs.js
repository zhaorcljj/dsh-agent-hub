/** Durable filesystem primitives: atomic JSON writes, fsync, permissions and JSONL helpers. */
import { open, readFile, rename, unlink, mkdir, chmod, readdir, rm, stat, copyFile } from 'node:fs/promises'
import { dirname, basename, join } from 'node:path'
import { randomBytes } from 'node:crypto'

export async function ensureDir(dir, mode = 0o700) {
  await mkdir(dir, { recursive: true, mode })
  try {
    await chmod(dir, mode)
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EINVAL') throw error
  }
}

export async function fsyncDir(dir) {
  let handle
  try {
    handle = await open(dir, 'r')
    await handle.sync()
  } catch (error) {
    if (error?.code !== 'EINVAL' && error?.code !== 'EPERM' && error?.code !== 'EBADF' && error?.code !== 'EISDIR') {
      throw error
    }
  } finally {
    await handle?.close().catch(() => {})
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
    await chmod(temp, mode).catch(() => {})
    await rename(temp, file)
    await fsyncDir(dir)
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
    handle = await open(file, 'a', mode)
    await handle.writeFile(text, 'utf8')
    await handle.sync()
    await handle.close()
    handle = undefined
    if (!existed) await chmod(file, mode).catch(() => {})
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

export async function readBufferMaybe(file) {
  try {
    return await readFile(file)
  } catch (error) {
    if (error?.code === 'ENOENT') return undefined
    throw error
  }
}

export async function readJsonMaybe(file) {
  const text = await readTextMaybe(file)
  if (text === undefined) return { exists: false }
  return { exists: true, value: JSON.parse(text), text }
}

export async function listDirs(dir) {
  let entries
  try {
    entries = await readdir(dir, { withFileTypes: true })
  } catch (error) {
    if (error?.code === 'ENOENT') return []
    throw error
  }
  return entries.filter(entry => entry.isDirectory()).map(entry => entry.name).sort()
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
  await chmod(target, 0o600).catch(() => {})
  return target
}
