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
    results = results.filter(compileWhere(query.where))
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
  const matches = compileWhere(where)
  for (const doc of documents) {
    if (!matches(doc)) continue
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

type DocPredicate = (doc: Record<string, any>) => boolean
type ValuePredicate = (value: any) => boolean

/**
 * Compiles a where clause into a predicate with the semantics of `matchesWhere`. The per-query work
 * (walking entries, detecting operator objects, lower-casing targets, building regexes) is done once
 * instead of once per document, so a scan allocates nothing per document.
 */
export function compileWhere(where: WhereClause): DocPredicate {
  // Not a clause object (e.g. a null entry of $and/$or): matchesWhere throws for it, but only when a document
  // reaches it. Evaluating it per document keeps that timing.
  if (where === null || typeof where !== 'object') return (doc) => matchesWhere(doc, where)
  if (where.$and) {
    if (!Array.isArray(where.$and)) return (doc) => matchesWhere(doc, where)
    const clauses = compileClauses(where.$and)
    return (doc) => {
      for (let i = 0; i < clauses.length; i++) {
        if (!clauses[i](doc)) return false
      }
      return true
    }
  }
  if (where.$or) {
    if (!Array.isArray(where.$or)) return (doc) => matchesWhere(doc, where)
    const clauses = compileClauses(where.$or)
    return (doc) => {
      for (let i = 0; i < clauses.length; i++) {
        if (clauses[i](doc)) return true
      }
      return false
    }
  }

  const checks: DocPredicate[] = []
  for (const [field, condition] of Object.entries(where)) {
    if (field === '$and' || field === '$or') continue
    if (isOperatorObject(condition)) {
      const test = compileOperators(condition as QueryOperators)
      checks.push((doc) => test(getNestedValue(doc, field)))
    } else {
      checks.push((doc) => getNestedValue(doc, field) === condition)
    }
  }
  return (doc) => {
    for (let i = 0; i < checks.length; i++) {
      if (!checks[i](doc)) return false
    }
    return true
  }
}

/** Compiles the entries of `$and` / `$or`. Like `every` / `some` in `matchesWhere`, skips holes of a sparse array. */
function compileClauses(clauses: WhereClause[]): DocPredicate[] {
  const compiled: DocPredicate[] = []
  clauses.forEach((clause) => compiled.push(compileWhere(clause)))
  return compiled
}

/** Lower-cases a string operator's target once, or defers to evaluateOperators when it cannot become a string. */
function compileStringNeedle(op: '$contains' | '$startsWith' | '$endsWith', target: unknown): string | ValuePredicate {
  try {
    return String(target).toLowerCase()
  } catch {
    // Throws when a document is tested, as in evaluateOperators, not when the query is built.
    return (value) => evaluateOperators(value, { [op]: target } as QueryOperators)
  }
}

function compileOperators(operators: QueryOperators): ValuePredicate {
  const tests: ValuePredicate[] = []
  for (const [key, target] of Object.entries(operators)) {
    if (target === undefined) continue
    const op = key as keyof QueryOperators
    switch (op) {
      case '$eq':
        tests.push((value) => value === target)
        break
      case '$ne':
        tests.push((value) => value !== target)
        break
      case '$gt': {
        const bound = comparableValue(target)
        tests.push((value) => comparableValue(value) > bound)
        break
      }
      case '$gte': {
        const bound = comparableValue(target)
        tests.push((value) => comparableValue(value) >= bound)
        break
      }
      case '$lt': {
        const bound = comparableValue(target)
        tests.push((value) => comparableValue(value) < bound)
        break
      }
      case '$lte': {
        const bound = comparableValue(target)
        tests.push((value) => comparableValue(value) <= bound)
        break
      }
      case '$in':
        // A non-array target fails every document, after the operators before it (which may throw) and
        // without evaluating the ones after it, as in evaluateOperators.
        if (!Array.isArray(target)) return allOf([...tests, () => false])
        tests.push((value) => target.includes(value))
        break
      case '$nin':
        if (!Array.isArray(target)) return allOf([...tests, () => false])
        tests.push((value) => !target.includes(value))
        break
      case '$contains': {
        const needle = compileStringNeedle(op, target)
        tests.push(
          typeof needle === 'string' ? (value) => String(value ?? '').toLowerCase().includes(needle) : needle,
        )
        break
      }
      case '$startsWith': {
        const needle = compileStringNeedle(op, target)
        tests.push(
          typeof needle === 'string' ? (value) => String(value ?? '').toLowerCase().startsWith(needle) : needle,
        )
        break
      }
      case '$endsWith': {
        const needle = compileStringNeedle(op, target)
        tests.push(
          typeof needle === 'string' ? (value) => String(value ?? '').toLowerCase().endsWith(needle) : needle,
        )
        break
      }
      case '$exists':
        tests.push((value) => (value !== undefined && value !== null) === target)
        break
      case '$regex': {
        let regex: RegExp
        try {
          regex = new RegExp(target as string)
        } catch {
          // An invalid pattern throws when a document is tested, as in evaluateOperators, not when the query is built.
          tests.push((value) => evaluateOperators(value, { $regex: target } as QueryOperators))
          break
        }
        // A global or sticky regex keeps lastIndex between test() calls: build one per call as before.
        tests.push(
          regex.global || regex.sticky
            ? (value) => new RegExp(target as string).test(String(value ?? ''))
            : (value) => regex.test(String(value ?? '')),
        )
        break
      }
      default: {
        // Mirrors evaluateOperators: an operator added to QueryOperators must be handled in both (compile error).
        // A key outside the type is ignored, as there.
        const unhandled: never = op
        void unhandled
      }
    }
  }
  return allOf(tests)
}

function allOf(tests: ValuePredicate[]): ValuePredicate {
  return (value) => {
    for (let i = 0; i < tests.length; i++) {
      if (!tests[i](value)) return false
    }
    return true
  }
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
  for (const [key, target] of Object.entries(operators)) {
    if (target === undefined) continue
    const op = key as keyof QueryOperators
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
      default: {
        // Mirrors compileOperators: an operator added to QueryOperators must be handled in both (compile error).
        const unhandled: never = op
        void unhandled
      }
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
