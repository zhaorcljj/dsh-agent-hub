// Normalize modes for everything npm will pack (run via npm prepack):
// regular files 0644, directories 0755. Files in a developer checkout can
// carry 0600 from editors or a restrictive umask; published tarballs must not
// inherit those local modes.
import { chmod, lstat, readdir, readFile } from 'node:fs/promises'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const ignoredNames = new Set(['node_modules', '.git', '.tmp', '.internal'])
const packageJsonPath = join(root, 'package.json')
const packageJson = JSON.parse(await readFile(packageJsonPath, 'utf8'))
const fileEntries = Array.isArray(packageJson.files) ? packageJson.files : []
const files = new Set([packageJsonPath])
const dirs = new Set()

function withinRoot(target) {
  const rel = relative(root, target)
  return rel === '' || (!rel.startsWith('..') && !rel.startsWith(sep))
}

function wildcardRegex(pattern) {
  const escaped = pattern.replace(/[.+?^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[^/]*')
  return new RegExp(`^${escaped}$`)
}

async function addPath(target) {
  if (!withinRoot(target)) throw new Error(`refusing to chmod outside package root: ${target}`)
  const info = await lstat(target).catch(() => null)
  if (!info) return
  if (info.isSymbolicLink()) throw new Error(`refusing to chmod symlink: ${relative(root, target)}`)
  if (info.isDirectory()) {
    const rel = relative(root, target)
    if (ignoredNames.has(rel)) return
    if (rel !== '') dirs.add(target)
    for (const entry of await readdir(target, { withFileTypes: true })) {
      if (ignoredNames.has(entry.name)) continue
      await addPath(join(target, entry.name))
    }
    return
  }
  if (info.isFile()) files.add(target)
}

for (const rawEntry of fileEntries) {
  const entry = String(rawEntry).replace(/^\.\//, '')
  if (!entry) continue
  if (/[*?[]/.test(entry)) {
    const slash = entry.lastIndexOf('/')
    const dirPart = slash < 0 ? '.' : entry.slice(0, slash)
    const pattern = slash < 0 ? entry : entry.slice(slash + 1)
    const dirPath = resolve(root, dirPart)
    const matcher = wildcardRegex(pattern)
    for (const name of await readdir(dirPath).catch(() => [])) {
      if (matcher.test(name)) await addPath(join(dirPath, name))
    }
    continue
  }
  await addPath(resolve(root, entry))
}

for (const path of dirs) await chmod(path, 0o755)
for (const path of files) await chmod(path, 0o644)
console.log(`normalized ${files.size} files (0644) and ${dirs.size} directories (0755) for packaging`)
