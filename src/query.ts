import type { QueryOperators, QueryOptions, WhereClause } from './types'

export interface EqualityConstraint {
  field: string
  values: unknown[]
}

export function evaluateQuery<T extends Record<string, any>>(documents: T[], query: QueryOptions): T[] {
  let results = documents
  if (query.where && !query.orderBy && query.limit !== undefined) {
    return takeMatches(documents, query.where, query.offset ?? 0, query.limit)
  }
  if (query.where) {
    results = results.filter((doc) => matchesWhere(doc, query.where!))
  }

  if (query.orderBy) {
    results = sortDocuments(results, query.orderBy)
  }

  if (query.offset) {
    results = results.slice(query.offset)
  }

  if (query.limit !== undefined) {
    results = results.slice(0, query.limit)
  }

  return results
}

/** Stops scanning as soon as `offset + limit` matches are found. */
function takeMatches<T extends Record<string, any>>(
  documents: T[],
  where: WhereClause,
  offset: number,
  limit: number,
): T[] {
  const results: T[] = []
  if (limit <= 0) return results
  let skipped = 0
  for (const doc of documents) {
    if (!matchesWhere(doc, where)) continue
    if (skipped < offset) {
      skipped++
      continue
    }
    results.push(doc)
    if (results.length >= limit) break
  }
  return results
}

function isIndexableValue(value: unknown): boolean {
  const type = typeof value
  return type === 'string' || type === 'boolean' || (type === 'number' && !Number.isNaN(value))
}

/**
 * Lists the equality constraints every matching document must satisfy:
 * `{ field: literal }`, `{ field: { $eq } }` and `{ field: { $in } }`, at the top level
 * or nested in `$and`. Mirrors `matchesWhere`, which only evaluates `$and` (or `$or`)
 * when present. `$or` branches are not narrowed.
 */
function collectEqualityConstraints(where: WhereClause, out: EqualityConstraint[] = []): EqualityConstraint[] {
  if (where.$and) {
    if (Array.isArray(where.$and)) {
      for (const clause of where.$and) collectEqualityConstraints(clause, out)
    }
    return out
  }
  if (where.$or) return out
  for (const [field, condition] of Object.entries(where)) {
    if (field.startsWith('$')) continue
    if (isOperatorObject(condition)) {
      if (isIndexableValue(condition.$eq)) {
        out.push({ field, values: [condition.$eq] })
      } else if (Array.isArray(condition.$in) && condition.$in.every(isIndexableValue)) {
        out.push({ field, values: Array.from(new Set(condition.$in)) })
      }
    } else if (isIndexableValue(condition)) {
      out.push({ field, values: [condition] })
    }
  }
  return out
}

export function matchesWhere(doc: Record<string, any>, where: WhereClause): boolean {
  if (where.$and) {
    return where.$and.every((clause) => matchesWhere(doc, clause))
  }
  if (where.$or) {
    return where.$or.some((clause) => matchesWhere(doc, clause))
  }

  return Object.entries(where).every(([field, condition]) => {
    if (field === '$and' || field === '$or') return true
    const value = getNestedValue(doc, field)

    if (isOperatorObject(condition)) {
      return evaluateOperators(value, condition as QueryOperators)
    }
    return value === condition
  })
}

function isOperatorObject(condition: any): condition is QueryOperators {
  if (condition === null || condition === undefined || typeof condition !== 'object' || Array.isArray(condition)) {
    return false
  }
  return Object.keys(condition).some((k) => k.startsWith('$'))
}

export function evaluateOperators(value: any, operators: QueryOperators): boolean {
  for (const [op, target] of Object.entries(operators)) {
    if (target === undefined) continue
    switch (op) {
      case '$eq':
        if (value !== target) return false
        break
      case '$ne':
        if (value === target) return false
        break
      case '$gt':
        if (!(comparableValue(value) > comparableValue(target))) return false
        break
      case '$gte':
        if (!(comparableValue(value) >= comparableValue(target))) return false
        break
      case '$lt':
        if (!(comparableValue(value) < comparableValue(target))) return false
        break
      case '$lte':
        if (!(comparableValue(value) <= comparableValue(target))) return false
        break
      case '$in':
        if (!Array.isArray(target) || !target.includes(value)) return false
        break
      case '$nin':
        if (!Array.isArray(target) || target.includes(value)) return false
        break
      case '$contains':
        if (!String(value ?? '').toLowerCase().includes(String(target).toLowerCase())) return false
        break
      case '$startsWith':
        if (!String(value ?? '').toLowerCase().startsWith(String(target).toLowerCase())) return false
        break
      case '$endsWith':
        if (!String(value ?? '').toLowerCase().endsWith(String(target).toLowerCase())) return false
        break
      case '$exists':
        if ((value !== undefined && value !== null) !== target) return false
        break
      case '$regex':
        if (!new RegExp(target as string).test(String(value ?? ''))) return false
        break
    }
  }
  return true
}

function comparableValue(v: any): any {
  if (v instanceof Date) return v.getTime()
  if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v)) return new Date(v).getTime()
  return v
}

/** Sort keys are computed once per document instead of on every comparison. */
function sortDocuments<T extends Record<string, any>>(
  docs: T[],
  orderBy: Record<string, 'asc' | 'desc'>,
): T[] {
  const entries = Object.entries(orderBy)
  const decorated = docs.map((doc, position) => ({
    doc,
    position,
    keys: entries.map(([field]) => comparableValue(getNestedValue(doc, field))),
  }))
  decorated.sort((a, b) => {
    for (let i = 0; i < entries.length; i++) {
      const direction = entries[i][1]
      const aVal = a.keys[i]
      const bVal = b.keys[i]
      if (aVal < bVal) return direction === 'asc' ? -1 : 1
      if (aVal > bVal) return direction === 'asc' ? 1 : -1
    }
    return a.position - b.position
  })
  return decorated.map((entry) => entry.doc)
}

const pathSegmentsCache = new Map<string, string[]>()

export function getNestedValue(obj: Record<string, any>, path: string): any {
  let segments = pathSegmentsCache.get(path)
  if (!segments) {
    segments = path.split('.')
    pathSegmentsCache.set(path, segments)
  }
  let current = obj
  for (let i = 0; i < segments.length; i++) {
    if (current === null || current === undefined) return undefined
    current = current[segments[i]]
  }
  return current
}

export { collectEqualityConstraints, isIndexableValue }
