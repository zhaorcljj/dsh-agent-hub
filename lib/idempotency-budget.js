/**
 * Shared idempotency memory budget. HTTP response entries are evictable when
 * this budget is full; durable store tombstones are accounted in the same
 * total but are not evicted here.
 */
export const IDEMPOTENCY_GLOBAL_MAX_ENTRIES = 5000
export const IDEMPOTENCY_GLOBAL_MAX_BYTES = 64 * 1024 * 1024

export class IdempotencyBudget {
  constructor({ maxEntries = IDEMPOTENCY_GLOBAL_MAX_ENTRIES, maxBytes = IDEMPOTENCY_GLOBAL_MAX_BYTES } = {}) {
    this.maxEntries = Number.isFinite(maxEntries) && maxEntries >= 0
      ? Math.floor(maxEntries)
      : IDEMPOTENCY_GLOBAL_MAX_ENTRIES
    this.maxBytes = Number.isFinite(maxBytes) && maxBytes >= 0
      ? Math.floor(maxBytes)
      : IDEMPOTENCY_GLOBAL_MAX_BYTES
    this.entries = new Map()
    this.bytes = 0
  }

  /**
   * Add or replace a tracked entry. `onEvict` is invoked only when this method
   * or touch/limit handling removes the entry, never when the caller explicitly
   * replaced it via a new add() call.
   */
  add(key, bytes, { evictable = true, onEvict } = {}) {
    const size = Number.isFinite(bytes) && bytes > 0 ? Math.ceil(bytes) : 0
    this.remove(key)
    const record = {
      bytes: size,
      evictable: evictable !== false,
      onEvict: typeof onEvict === 'function' ? onEvict : null,
    }
    this.entries.set(key, record)
    this.bytes += size
    this.evict()
    return this.entries.get(key) === record
  }

  touch(key) {
    const record = this.entries.get(key)
    if (!record) return false
    this.entries.delete(key)
    this.entries.set(key, record)
    return true
  }

  remove(key) {
    const record = this.entries.get(key)
    if (!record) return false
    this.entries.delete(key)
    this.bytes = Math.max(0, this.bytes - record.bytes)
    return true
  }

  evict() {
    while (this.entries.size > this.maxEntries || this.bytes > this.maxBytes) {
      let victimKey
      for (const [key, record] of this.entries) {
        if (record.evictable) {
          victimKey = key
          break
        }
      }
      if (victimKey === undefined) break
      const victim = this.entries.get(victimKey)
      this.remove(victimKey)
      try {
        victim.onEvict?.()
      } catch {
        // Eviction callbacks only remove cache entries and must not break writes.
      }
    }
  }

  get size() {
    return this.entries.size
  }
}
