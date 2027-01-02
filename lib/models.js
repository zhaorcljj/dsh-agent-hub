/**
 * Read the live DSH LLM registry into a small JSON-safe model catalog for the
 * Agent Hub member dialog. Mirrors the projection used by DSH's settings
 * model selector so DSH members can choose a provider, model and reasoning
 * effort without Ask/Import workarounds.
 */
import { cleanDisplayText, sanitizeLogLine, truncateChars } from './util.js'

function displayText(value, max = 200) {
  if (typeof value !== 'string') return ''
  return truncateChars(cleanDisplayText(value), max)
}

function providerEntry(value) {
  if (typeof value === 'string') {
    const id = displayText(value, 100)
    return id ? { id, name: id } : null
  }
  if (!value || typeof value !== 'object') return null
  const id = typeof value.id === 'string' ? displayText(value.id, 100) : ''
  if (!id) return null
  const name = displayText(value.name, 200) || id
  return { id, name }
}

function normalizeDefaultSelection(value) {
  if (!value || typeof value !== 'object') return null
  const provider = typeof value.provider === 'string' ? value.provider : ''
  const model = typeof value.model === 'string' ? value.model : ''
  if (!provider || !model) return null
  const selection = { provider, model }
  if (typeof value.reasoningEffort === 'string' && value.reasoningEffort.length > 0) {
    selection.reasoningEffort = value.reasoningEffort
  }
  return selection
}

function normalizeModel(raw, resolved) {
  const base = typeof raw === 'string' ? { id: raw, name: raw } : raw
  if (!base || typeof base !== 'object') return null
  const id = typeof base.id === 'string' ? base.id : typeof base.model === 'string' ? base.model : null
  if (!id || id.length > 200) return null
  const resolvedInfo = resolved && typeof resolved === 'object' ? resolved : {}
  const name = displayText(base.name, 200) || displayText(resolvedInfo.name, 200) || id
  const entry = { id, name }
  const description = displayText(base.description, 500) || displayText(resolvedInfo.description, 500)
  if (description) entry.description = description
  if (typeof base.badge === 'string' && base.badge.length > 0) {
    const badge = displayText(base.badge, 100)
    if (badge) entry.badge = badge
  }
  const rawReasoning = resolvedInfo.reasoning && typeof resolvedInfo.reasoning === 'object'
    ? resolvedInfo.reasoning
    : null
  if (rawReasoning && Array.isArray(rawReasoning.efforts)) {
    const seen = new Set()
    const efforts = []
    for (const effort of rawReasoning.efforts) {
      if (!effort || typeof effort !== 'object' || typeof effort.id !== 'string') continue
      if (effort.id.length === 0 || effort.id.length > 64 || seen.has(effort.id)) continue
      seen.add(effort.id)
      const item = { id: effort.id, name: displayText(effort.name, 100) || effort.id }
      const effortDescription = displayText(effort.description, 300)
      if (effortDescription) item.description = effortDescription
      efforts.push(item)
    }
    if (efforts.length > 0) {
      entry.reasoning = { efforts }
      if (typeof rawReasoning.defaultEffort === 'string' && seen.has(rawReasoning.defaultEffort)) {
        entry.reasoning.defaultEffort = rawReasoning.defaultEffort
      }
    }
  }
  return { entry }
}

async function mapLimit(items, limit, fn) {
  const results = new Array(items.length)
  let index = 0
  const worker = async () => {
    while (index < items.length) {
      const current = index++
      results[current] = await fn(items[current], current)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

/**
 * Build the live DSH model catalog.
 * @param {any} ctx DSH host context
 * @returns {Promise<{default: any, routableProviders: string[], groups: any[], failures: any[]}>}
 */
export async function readDshModelCatalog(ctx) {
  const empty = { default: null, routableProviders: [], groups: [], failures: [] }
  let llm
  let defaultSelection = null
  try {
    llm = ctx?.get?.('llm')
  } catch {
    llm = null
  }
  try {
    defaultSelection = normalizeDefaultSelection(ctx?.get?.('agentDefaultModel')?.currentSelection?.())
  } catch {
    defaultSelection = null
  }
  if (!llm || typeof llm.listProviders !== 'function') return { ...empty, default: defaultSelection }
  let rawProviders
  try {
    rawProviders = await Promise.resolve(llm.listProviders())
  } catch (error) {
    return {
      ...empty,
      default: defaultSelection,
      failures: [{ id: 'dsh', name: 'DSH', message: sanitizeLogLine(error?.message ?? '无法读取模型提供方', '模型提供方不可用', 300) }],
    }
  }
  const providers = (Array.isArray(rawProviders) ? rawProviders : [])
    .map(providerEntry)
    .filter(Boolean)
  const results = await mapLimit(providers, 4, async provider => {
    try {
      const rawModels = typeof llm.listModels === 'function' ? await Promise.resolve(llm.listModels(provider.id)) : []
      const list = Array.isArray(rawModels) ? rawModels : []
      const projectedModels = await mapLimit(list, 4, async raw => {
        const base = typeof raw === 'string' ? { id: raw, name: raw } : raw
        if (!base || typeof base !== 'object') return null
        const modelId = typeof base.id === 'string' ? base.id : typeof base.model === 'string' ? base.model : null
        if (!modelId || modelId.length > 200) return null
        let resolved = null
        if (typeof llm.resolveModelInfo === 'function') {
          try {
            resolved = await llm.resolveModelInfo(provider.id, modelId)
          } catch {
            resolved = null
          }
        }
        const projected = normalizeModel(base, resolved)
        return projected?.entry ?? null
      })
      const models = projectedModels.filter(Boolean)
      return { group: { id: provider.id, name: provider.name, models } }
    } catch (error) {
      return {
        failure: {
          id: provider.id,
          name: provider.name,
          message: sanitizeLogLine(error?.message ?? '无法读取模型列表', '模型列表不可用', 300),
        },
      }
    }
  })
  const groups = results
    .map(item => item.group)
    .filter(group => group && group.models.length > 0)
  const failures = results
    .map(item => item.failure)
    .filter(Boolean)
  return {
    default: defaultSelection,
    routableProviders: groups.map(group => group.id),
    groups,
    failures,
  }
}

/**
 * Validate a member's DSH model selection against the live catalog.
 * Returns a normalized selection (always carrying provider) or a reason.
 * @param {{groups?: any[]}} catalog
 * @param {{id: string, provider?: string, effort?: string}} selection
 */
export function resolveDshModelSelection(catalog, selection) {
  const groups = Array.isArray(catalog?.groups) ? catalog.groups : []
  const matches = []
  for (const group of groups) {
    if (!group || typeof group.id !== 'string' || !Array.isArray(group.models)) continue
    if (selection.provider !== undefined && group.id !== selection.provider) continue
    for (const model of group.models) {
      if (model && model.id === selection.id) matches.push({ provider: group.id, model })
    }
  }
  if (matches.length === 0) return { ok: false, message: 'model is not offered by any configured DSH provider' }
  if (matches.length > 1) {
    return { ok: false, message: 'model is offered by multiple DSH providers; specify model.provider' }
  }
  const match = matches[0]
  if (selection.effort !== undefined) {
    const efforts = match.model.reasoning?.efforts
    if (!Array.isArray(efforts) || !efforts.some(effort => effort?.id === selection.effort)) {
      return { ok: false, message: 'model.effort is not supported by the selected model' }
    }
  }
  const normalized = { id: selection.id, provider: match.provider }
  if (selection.effort !== undefined) normalized.effort = selection.effort
  return { ok: true, model: normalized }
}
