#!/usr/bin/env node
/**
 * Checks that locale/en.json and locale/zh-CN.json mirror the inline client
 * MESSAGES table (same keys, same values), so the two copies cannot drift.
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
for (const [lang, file] of [['zh', 'zh-CN.json'], ['en', 'en.json']]) {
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

if (failures > 0) {
  console.error(`\nlocale consistency: ${failures} problem(s)`)
  process.exit(1)
}
console.log(`locale consistency: OK (${compared} keys across zh/en)`)
