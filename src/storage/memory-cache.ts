import type { Document } from '../types'
import { getNestedValue } from '../query'

function isIndexableValue(value: unknown): boolean {
  const type = typeof value
  return type === 'string' || type === 'boolean' || (type === 'number' && !Number.isNaN(value))
}

export interface MemoryCacheOptions {
  /** Equality-indexed fields per collection (dot paths allowed, e.g. `'lot.id'`). */
  indexes?: Record<string, string[]>
  /** Equality-indexed fields applied to every collection. */
  defaultIndexes?: string[]
}

/**
 * Equality hash index over one field of a collection: value -> ids.
 * Only primitive, non-null values are indexed. The value each id was indexed
 * under is remembered, so removal never depends on the current document state.
 */
class FieldIndex {
  private readonly idsByValue = new Map<unknown, Set<string>>()
  private readonly valueById = new Map<string, unknown>()

  constructor(private readonly field: string) {}

  add(id: string, doc: Document): void {
    const value = getNestedValue(doc, this.field)
    const hasPrevious = this.valueById.has(id)
    const previous = this.valueById.get(id)
    if (hasPrevious && previous === value) return
    if (hasPrevious) this.remove(id)
    if (!isIndexableValue(value)) return
    let ids = this.idsByValue.get(value)
    if (!ids) {
      ids = new Set()
      this.idsByValue.set(value, ids)
    }
    ids.add(id)
    this.valueById.set(id, value)
  }

  remove(id: string): void {
    if (!this.valueById.has(id)) return
    const value = this.valueById.get(id)
    this.valueById.delete(id)
    const ids = this.idsByValue.get(value)
    if (!ids) return
    ids.delete(id)
    if (ids.size === 0) this.idsByValue.delete(value)
  }

  lookup(value: unknown): ReadonlySet<string> | undefined {
    return this.idsByValue.get(value)
  }
}

/**
 * In-memory document cache. All reads after initial load are served from here.
 * Tracks which collections have been fully loaded from disk to avoid redundant reads.
 *
 * Optional equality indexes (`indexes` per collection, `defaultIndexes` for every
 * collection) are kept in sync on every `set` / `delete`, which also covers
 * transaction rollback since it restores the cache through the same methods.
 */
export class MemoryCache {
  private cache = new Map<string, Map<string, Document>>()
  private fullyLoaded = new Set<string>()
  private indexes = new Map<string, Map<string, FieldIndex>>()
  /** Incremented by `clear`, so an in-flight load can tell its snapshot is outdated. */
  generation = 0
  private readonly indexedFields: Record<string, string[]>
  private readonly defaultIndexedFields: string[]

  constructor(options?: MemoryCacheOptions) {
    this.indexedFields = options?.indexes ?? {}
    this.defaultIndexedFields = options?.defaultIndexes ?? []
  }

  get(collection: string, id: string): Document | undefined {
    return this.cache.get(collection)?.get(id)
  }

  getAll(collection: string): Map<string, Document> | undefined {
    return this.cache.get(collection)
  }

  isFullyLoaded(collection: string): boolean {
    return this.fullyLoaded.has(collection)
  }

  set(collection: string, id: string, doc: Document): void {
    if (!this.cache.has(collection)) {
      this.cache.set(collection, new Map())
    }
    this.cache.get(collection)!.set(id, doc)
    for (const index of this.getIndexes(collection).values()) {
      index.add(id, doc)
    }
  }

  markFullyLoaded(collection: string): void {
    this.fullyLoaded.add(collection)
  }

  delete(collection: string, id: string): void {
    this.cache.get(collection)?.delete(id)
    const indexes = this.indexes.get(collection)
    if (!indexes) return
    for (const index of indexes.values()) {
      index.remove(id)
    }
  }

  clear(collection?: string): void {
    this.generation += 1
    if (collection) {
      this.cache.delete(collection)
      this.fullyLoaded.delete(collection)
      this.indexes.delete(collection)
    } else {
      this.cache.clear()
      this.fullyLoaded.clear()
      this.indexes.clear()
    }
  }

  /** Returns all document values for a collection (empty array if not loaded). */
  values(collection: string): Document[] {
    const map = this.cache.get(collection)
    return map ? Array.from(map.values()) : []
  }

  /** True when `field` has an equality index on `collection`. */
  hasIndex(collection: string, field: string): boolean {
    return this.getIndexes(collection).has(field)
  }

  /** Ids indexed under `value` for `field`, or `undefined` when the field is not indexed. */
  lookup(collection: string, field: string, value: unknown): ReadonlySet<string> | undefined {
    const index = this.getIndexes(collection).get(field)
    if (!index) return undefined
    return index.lookup(value) ?? EMPTY_IDS
  }

  private getIndexes(collection: string): Map<string, FieldIndex> {
    let indexes = this.indexes.get(collection)
    if (!indexes) {
      indexes = new Map()
      const fields = new Set([...this.defaultIndexedFields, ...(this.indexedFields[collection] ?? [])])
      for (const field of fields) {
        const index = new FieldIndex(field)
        for (const [id, doc] of this.cache.get(collection) ?? []) {
          index.add(id, doc)
        }
        indexes.set(field, index)
      }
      this.indexes.set(collection, indexes)
    }
    return indexes
  }
}

const EMPTY_IDS = new Set<string>()
