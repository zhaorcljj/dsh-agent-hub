#!/usr/bin/env node
/**
 * Checks that locale/en.json, locale/zh.json and locale/zh-CN.json mirror the
 * inline client MESSAGES table (same keys, same values), and that the client's
 * inlined permission tier constants match lib/util.js, so the copies cannot drift.
 * DSH plugin metadata reads locale files by id (`zh`, `en`); `zh-CN.json` is
 * kept as a compatibility mirror of `zh.json`.
 *
 * Run: node scripts/check-locale-consistency.mjs
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const source = readFileSync(join(root, 'client.js'), 'utf8')
const start = source.indexOf('const MESSAGES = {')
if (start < 0) {
  console.error('client.js: const MESSAGES = { not found')
  process.exit(1)
}
const open = source.indexOf('{', start)
let depth = 0
let quote = null
let escape = false
let end = -1
for (let i = open; i < source.length; i += 1) {
  const ch = source[i]
  if (quote) {
    if (escape) { escape = false; continue }
    if (ch === '\\') { escape = true; continue }
    if (ch === quote) quote = null
    continue
  }
  if (ch === '\'' || ch === '"' || ch === '`') { quote = ch; continue }
  if (ch === '/' && source[i + 1] === '/') {
    while (i < source.length && source[i] !== '\n') i += 1
    continue
  }
  if (ch === '/' && source[i + 1] === '*') {
    i += 2
    while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) i += 1
    i += 1
    continue
  }
  if (ch === '{') depth += 1
  else if (ch === '}') {
    depth -= 1
    if (depth === 0) { end = i + 1; break }
  }
}
if (end < 0) {
  console.error('client.js: unterminated MESSAGES table')
  process.exit(1)
}
const messages = new Function('return ' + source.slice(open, end))()

let failures = 0
let compared = 0
for (const [lang, file] of [['zh', 'zh.json'], ['zh', 'zh-CN.json'], ['en', 'en.json']]) {
  const raw = JSON.parse(readFileSync(join(root, 'locale', file), 'utf8'))
  const expected = messages[lang]
  if (!expected || typeof expected !== 'object') {
    console.error(`client.js: MESSAGES.${lang} is missing`)
    failures += 1
    continue
  }
  const locale = { ...raw }
  delete locale.meta
  for (const key of Object.keys(expected)) {
    compared += 1
    if (!Object.prototype.hasOwnProperty.call(locale, key)) {
      console.error(`[${lang}] missing in locale/${file}: ${key}`)
      failures += 1
    } else if (locale[key] !== expected[key]) {
      console.error(`[${lang}] value drift in locale/${file}: ${key}`)
      failures += 1
    }
  }
  for (const key of Object.keys(locale)) {
    if (!Object.prototype.hasOwnProperty.call(expected, key)) {
      console.error(`[${lang}] extra key in locale/${file}: ${key}`)
      failures += 1
    }
  }
}

// client.js inlines PERMISSION_TIERS / DEFAULT_PERMISSION_TIER for the browser
// bundle; keep them aligned with lib/util.js.
const utilSource = readFileSync(join(root, 'lib', 'util.js'), 'utf8')
function parseTierConstants(text, file) {
  const arr = text.match(/PERMISSION_TIERS\s*=\s*(?:Object\.freeze\()?\s*(\[[^\]]*\])/)
  const def = text.match(/DEFAULT_PERMISSION_TIER\s*=\s*['"]([^'"]+)['"]/)
  const defIdx = text.match(/DEFAULT_PERMISSION_TIER\s*=\s*PERMISSION_TIERS\[(\d+)\]/)
  if (!arr || (!def && !defIdx)) {
    console.error(`${file}: permission tier constants not found`)
    failures += 1
    return null
  }
  let tiers
  try {
    tiers = JSON.parse(arr[1].replace(/'/g, '"'))
  } catch {
    console.error(`${file}: cannot parse PERMISSION_TIERS`)
    failures += 1
    return null
  }
  const defaultTier = def ? def[1] : tiers[Number(defIdx[1])]
  return { tiers, defaultTier }
}
const utilTiers = parseTierConstants(utilSource, 'lib/util.js')
const clientTiers = parseTierConstants(source, 'client.js')
if (utilTiers && clientTiers) {
  if (JSON.stringify(utilTiers.tiers) !== JSON.stringify(clientTiers.tiers)) {
    console.error(`permission tiers drift: lib/util.js ${JSON.stringify(utilTiers.tiers)} vs client.js ${JSON.stringify(clientTiers.tiers)}`)
    failures += 1
  }
  if (utilTiers.defaultTier !== clientTiers.defaultTier) {
    console.error(`default permission tier drift: lib/util.js ${utilTiers.defaultTier} vs client.js ${clientTiers.defaultTier}`)
    failures += 1
  }
}

if (failures > 0) {
  console.error(`\nlocale consistency: ${failures} problem(s)`)
  process.exit(1)
}
console.log(`locale consistency: OK (${compared} keys across zh/en)`)
