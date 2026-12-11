import { compileWhere, evaluateQuery, matchesWhere, evaluateOperators } from '../src/query'

describe('evaluateOperators', () => {
  it('$eq matches equal values', () => {
    expect(evaluateOperators(5, { $eq: 5 })).toBe(true)
    expect(evaluateOperators(5, { $eq: 6 })).toBe(false)
  })

  it('$ne matches non-equal values', () => {
    expect(evaluateOperators(5, { $ne: 6 })).toBe(true)
    expect(evaluateOperators(5, { $ne: 5 })).toBe(false)
  })

  it('$gt / $gte / $lt / $lte work with numbers', () => {
    expect(evaluateOperators(10, { $gt: 5 })).toBe(true)
    expect(evaluateOperators(5, { $gt: 5 })).toBe(false)
    expect(evaluateOperators(5, { $gte: 5 })).toBe(true)
    expect(evaluateOperators(3, { $lt: 5 })).toBe(true)
    expect(evaluateOperators(5, { $lte: 5 })).toBe(true)
  })

  it('$in / $nin match array membership', () => {
    expect(evaluateOperators('a', { $in: ['a', 'b', 'c'] })).toBe(true)
    expect(evaluateOperators('d', { $in: ['a', 'b', 'c'] })).toBe(false)
    expect(evaluateOperators('d', { $nin: ['a', 'b', 'c'] })).toBe(true)
    expect(evaluateOperators('a', { $nin: ['a', 'b', 'c'] })).toBe(false)
  })

  it('$contains is case-insensitive', () => {
    expect(evaluateOperators('Hello World', { $contains: 'hello' })).toBe(true)
    expect(evaluateOperators('Hello World', { $contains: 'xyz' })).toBe(false)
  })

  it('$startsWith / $endsWith work', () => {
    expect(evaluateOperators('Hello World', { $startsWith: 'hello' })).toBe(true)
    expect(evaluateOperators('Hello World', { $endsWith: 'world' })).toBe(true)
    expect(evaluateOperators('Hello World', { $startsWith: 'world' })).toBe(false)
  })

  it('$exists checks presence', () => {
    expect(evaluateOperators('something', { $exists: true })).toBe(true)
    expect(evaluateOperators(undefined, { $exists: false })).toBe(true)
    expect(evaluateOperators(undefined, { $exists: true })).toBe(false)
  })

  it('$regex matches patterns', () => {
    expect(evaluateOperators('abc123', { $regex: '^abc\\d+$' })).toBe(true)
    expect(evaluateOperators('xyz', { $regex: '^abc' })).toBe(false)
  })

  it('combines multiple operators with AND semantics', () => {
    expect(evaluateOperators(10, { $gte: 5, $lte: 15 })).toBe(true)
    expect(evaluateOperators(20, { $gte: 5, $lte: 15 })).toBe(false)
  })
})

describe('matchesWhere', () => {
  const doc = { id: '1', name: 'John', age: 30, email: 'john@test.com' }

  it('matches direct equality', () => {
    expect(matchesWhere(doc, { name: 'John' })).toBe(true)
    expect(matchesWhere(doc, { name: 'Jane' })).toBe(false)
  })

  it('matches operator conditions', () => {
    expect(matchesWhere(doc, { age: { $gte: 18 } })).toBe(true)
    expect(matchesWhere(doc, { age: { $lt: 18 } })).toBe(false)
  })

  it('$and requires all clauses', () => {
    expect(matchesWhere(doc, { $and: [{ name: 'John' }, { age: { $gte: 18 } }] })).toBe(true)
    expect(matchesWhere(doc, { $and: [{ name: 'John' }, { age: { $lt: 18 } }] })).toBe(false)
  })

  it('$or requires at least one clause', () => {
    expect(matchesWhere(doc, { $or: [{ name: 'Jane' }, { age: { $gte: 18 } }] })).toBe(true)
    expect(matchesWhere(doc, { $or: [{ name: 'Jane' }, { age: { $lt: 18 } }] })).toBe(false)
  })
})

describe('evaluateQuery', () => {
  const docs = [
    { id: '1', name: 'Alice', age: 25 },
    { id: '2', name: 'Bob', age: 35 },
    { id: '3', name: 'Charlie', age: 20 },
    { id: '4', name: 'Diana', age: 30 },
  ]

  it('filters with where clause', () => {
    const result = evaluateQuery(docs, { where: { age: { $gte: 30 } } })
    expect(result.map((d) => d.name)).toEqual(['Bob', 'Diana'])
  })

  it('sorts with orderBy', () => {
    const result = evaluateQuery(docs, { orderBy: { age: 'asc' } })
    expect(result.map((d) => d.name)).toEqual(['Charlie', 'Alice', 'Diana', 'Bob'])
  })

  it('sorts descending', () => {
    const result = evaluateQuery(docs, { orderBy: { age: 'desc' } })
    expect(result.map((d) => d.name)).toEqual(['Bob', 'Diana', 'Alice', 'Charlie'])
  })

  it('applies limit', () => {
    const result = evaluateQuery(docs, { limit: 2 })
    expect(result).toHaveLength(2)
  })

  it('applies offset', () => {
    const result = evaluateQuery(docs, { offset: 2 })
    expect(result).toHaveLength(2)
  })

  it('combines where + orderBy + limit + offset', () => {
    const result = evaluateQuery(docs, {
      where: { age: { $gte: 20 } },
      orderBy: { age: 'asc' },
      offset: 1,
      limit: 2,
    })
    expect(result.map((d) => d.name)).toEqual(['Alice', 'Diana'])
  })
})

describe('compileWhere', () => {
  const docs: Record<string, any>[] = [
    { id: '1', a: 1, b: 'Hello', c: { d: 'x' }, t: '2026-01-02T00:00:00Z', tags: ['p'], n: null },
    { id: '2', a: 2, b: 'world', c: { d: 'y' }, t: '2026-03-02T00:00:00Z', flag: true },
    { id: '3', a: 3, b: null, c: null },
    { id: '4', a: 0, b: 'HELLO world', c: { d: 'x' }, t: new Date('2026-02-15T00:00:00Z'), flag: false },
    { id: '5' },
  ]

  const wheres: any[] = [
    {},
    { a: 1 },
    { a: { $eq: 2 } },
    { a: { $ne: 2 } },
    { a: { $gt: 1, $lte: 3 } },
    { a: { $gte: 0, $lt: 2 } },
    { a: { $in: [1, 3] } },
    { a: { $nin: [1, 3] } },
    { a: { $in: 'not-an-array' } },
    { a: { $nin: 'not-an-array' } },
    { b: { $contains: 'ELL' } },
    { b: { $startsWith: 'he' } },
    { b: { $endsWith: 'LD' } },
    { b: { $startsWith: 'he', $endsWith: 'lo' } },
    { b: { $exists: true } },
    { b: { $exists: false } },
    { b: { $regex: '^w' } },
    { b: { $regex: /o/g } },
    { 'c.d': 'x' },
    { 'c.d': { $ne: 'y' } },
    { t: { $gt: '2026-02-01T00:00:00Z' } },
    { t: { $lt: new Date('2026-02-20T00:00:00Z') } },
    { flag: true },
    { flag: { $eq: undefined } },
    { n: null },
    { a: 1, b: 'Hello' },
    { $or: [{ a: 2 }, { 'c.d': 'x' }] },
    { $and: [{ a: { $gte: 2 } }, { b: { $exists: true } }] },
    { $and: [{ $or: [{ a: 1 }, { a: 4 }] }, { 'c.d': 'x' }] },
    { $or: [] },
    { $and: [] },
  ]

  it.each(wheres.map((where) => [JSON.stringify(where, (_, v) => (v instanceof RegExp ? String(v) : v)), where]))(
    'matches matchesWhere for %s',
    (_, where) => {
      const predicate = compileWhere(where)
      for (const doc of docs) {
        expect(predicate(doc)).toBe(matchesWhere(doc, where))
      }
    },
  )

  it('gives the same results as matchesWhere through evaluateQuery, with and without limit', () => {
    for (const where of wheres) {
      const expected = docs.filter((doc) => matchesWhere(doc, where))
      expect(evaluateQuery(docs, { where })).toEqual(expected)
      expect(evaluateQuery(docs, { where, limit: 2 })).toEqual(expected.slice(0, 2))
      expect(evaluateQuery(docs, { where, offset: 1, limit: 1 })).toEqual(expected.slice(1, 2))
    }
  })

  it('keeps a global regex stateless across documents', () => {
    const many = Array.from({ length: 6 }, (_, i) => ({ id: String(i), b: 'foo' }))
    expect(evaluateQuery(many, { where: { b: { $regex: /foo/g } } })).toHaveLength(6)
  })
})

describe('compileWhere error timing', () => {
  it('does not throw for an invalid $regex that no document reaches', () => {
    expect(() => evaluateQuery([{ a: 1 }], { where: { $or: [{ a: 1 }, { b: { $regex: '(' } }] } })).not.toThrow()
    expect(() => evaluateQuery([], { where: { b: { $regex: '(' } } })).not.toThrow()
  })

  it('throws like matchesWhere once a document reaches an invalid $regex', () => {
    const where = { $or: [{ a: 1 }, { b: { $regex: '(' } }] }
    expect(() => matchesWhere({ a: 2, b: 'x' }, where)).toThrow(SyntaxError)
    expect(() => evaluateQuery([{ a: 2, b: 'x' }], { where })).toThrow(SyntaxError)
  })

  it('treats a null clause like matchesWhere: an error only when a document reaches it', () => {
    const where = { $or: [{ a: 1 }, null as any] }
    expect(evaluateQuery([{ a: 1 }], { where })).toEqual([{ a: 1 }])
    expect(() => matchesWhere({ a: 2 }, where)).toThrow(TypeError)
    expect(() => evaluateQuery([{ a: 2 }], { where })).toThrow(TypeError)
  })

  it('keeps empty $and and $or results', () => {
    expect(compileWhere({ $and: [] })({ a: 1 })).toBe(matchesWhere({ a: 1 }, { $and: [] }))
    expect(compileWhere({ $or: [] })({ a: 1 })).toBe(matchesWhere({ a: 1 }, { $or: [] }))
  })
})
