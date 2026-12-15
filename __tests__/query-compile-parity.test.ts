import { createFileDB } from '../src'
import { evaluateQuery, matchesWhere } from '../src/query'
import type { QueryOptions, WhereClause } from '../src/types'
import { MockFileSystem } from './mock-fs'

// Parity of 0.3.1's compiled where clauses (compileWhere) with 0.3.0's per-document matchesWhere.
// Cases marked `it.failing` are regressions found in the 0.3.1 review: flip them to `it` with the fix.

const ids = (docs: Array<{ id: string }>) => docs.map((d) => d.id)

/** An array with holes, as built by `clauses[i] = ...` under conditions. */
function sparse(at: number, clause: WhereClause): WhereClause[] {
  const clauses: WhereClause[] = []
  clauses[at] = clause
  return clauses
}

describe('sparse $and / $or arrays: holes are skipped, as every / some did', () => {
  const docs = [
    { id: '1', n: 1 },
    { id: '2', n: 2 },
  ]

  it('matchesWhere skips holes', () => {
    expect(matchesWhere(docs[1], { $or: sparse(1, { n: 2 }) })).toBe(true)
    expect(matchesWhere(docs[1], { $and: sparse(1, { n: 2 }) })).toBe(true)
  })

  it.failing('evaluateQuery skips holes in $or', () => {
    expect(ids(evaluateQuery(docs, { where: { $or: sparse(1, { n: 2 }) } }))).toEqual(['2'])
  })

  it.failing('evaluateQuery skips holes in $or on the limit path', () => {
    expect(ids(evaluateQuery(docs, { where: { $or: sparse(1, { n: 2 }) }, limit: 1 }))).toEqual(['2'])
  })

  it.failing('evaluateQuery skips holes in $and', () => {
    expect(ids(evaluateQuery(docs, { where: { $and: sparse(1, { n: 2 }) } }))).toEqual(['2'])
  })

  it.failing('evaluateQuery skips holes in a $and nested in $or', () => {
    expect(ids(evaluateQuery(docs, { where: { $or: [{ $and: sparse(1, { n: 1 }) }] } }))).toEqual(['1'])
  })

  it.failing('Collection.find / count / observe skip holes in $or', async () => {
    const db = await createFileDB({ name: 'sparse', collections: { c: { schema: {} } } }, new MockFileSystem(), '/root', {
      skipEventLog: true,
    })
    const c = db.collection('c')
    await c.insertMany(docs)
    const query = { where: { $or: sparse(1, { n: 2 }) } }
    expect(ids(await c.find(query))).toEqual(['2'])
    expect(await c.count(query)).toBe(1)
    const emissions: string[][] = []
    const sub = c.observe(query).subscribe((results) => emissions.push(ids(results)))
    await new Promise((resolve) => setTimeout(resolve, 0))
    sub.unsubscribe()
    expect(emissions).toEqual([['2']])
  })
})

describe('error timing', () => {
  const docs = [
    { id: 'a', f: 'x', n: 1 },
    { id: 'b', f: 'y', n: 2 },
  ]
  const throwingToString = {
    toString() {
      throw new Error('boom')
    },
  }

  it.failing.each([
    ['$in', { f: { $regex: '(', $in: 'x' } }],
    ['$nin', { f: { $regex: '(', $nin: 5 } }],
  ])('an invalid $regex before a non-array %s still throws when a document reaches it', (_op, where) => {
    expect(() => matchesWhere(docs[0], where as any)).toThrow(SyntaxError)
    expect(() => evaluateQuery(docs, { where: where as any })).toThrow(SyntaxError)
    expect(() => evaluateQuery(docs, { where: where as any, limit: 1 })).toThrow(SyntaxError)
  })

  it('a non-array $in before an invalid $regex returns no match without throwing', () => {
    const where = { f: { $in: 'x', $regex: '(' } } as any
    expect(matchesWhere(docs[0], where)).toBe(false)
    expect(evaluateQuery(docs, { where })).toEqual([])
    expect(evaluateQuery([], { where: { f: { $regex: '(', $in: 'x' } } as any })).toEqual([])
  })

  it('a non-array $in stops before later operators, as matchesWhere does', () => {
    expect(evaluateQuery(docs, { where: { f: { $in: 'x', $contains: throwingToString } } as any })).toEqual([])
  })

  it.failing('a $contains target that cannot become a string does not throw on an empty collection', () => {
    expect(evaluateQuery([], { where: { f: { $contains: throwingToString as any } } })).toEqual([])
  })

  it.failing('a $startsWith target that cannot become a string does not throw in an unreached $or branch', () => {
    const where: WhereClause = { $or: [{ n: { $gte: 0 } }, { f: { $startsWith: Object.create(null) } }] }
    expect(ids(evaluateQuery(docs, { where }))).toEqual(['a', 'b'])
  })

  it.failing('an $endsWith target that cannot become a string does not throw after a field that rules every document out', () => {
    expect(evaluateQuery(docs, { where: { n: 99, f: { $endsWith: throwingToString as any } } })).toEqual([])
  })

  it('such a target still throws when a document reaches it', () => {
    expect(() => evaluateQuery(docs, { where: { f: { $contains: throwingToString as any } } })).toThrow('boom')
  })

  it('error messages are unchanged for invalid clauses', () => {
    expect(() => evaluateQuery(docs, { where: { f: { $regex: '[' } } })).toThrow(/Invalid regular expression/)
    expect(() => evaluateQuery(docs, { where: { $and: [{ f: 'x' }, null as any] } })).toThrow(/reading '\$and'/)
    expect(() => evaluateQuery(docs, { where: { $or: [{ f: 'zz' }, null as any] } })).toThrow(/reading '\$and'/)
    expect(() => evaluateQuery(docs, { where: { $and: 'abc' as any } })).toThrow('where.$and.every is not a function')
    expect(() => evaluateQuery(docs, { where: { $or: { f: 'x' } as any } })).toThrow('where.$or.some is not a function')
    expect(evaluateQuery([], { where: { $or: [null as any] } })).toEqual([])
  })
})

describe('compiled $regex and string operators match matchesWhere', () => {
  const values = ['abc', 'ABC', 'xabcx', 'b', 'bb', 'abab', 'foo\nbar', 'İstanbul', 'straße', 'STRASSE', '', 0, 12, null, undefined, ['a', 'b'], new Date(0)]
  const docs = values.map((v, i) => ({ id: String(i), v }))

  function expectParity(where: WhereClause) {
    const expected = docs.filter((doc) => matchesWhere(doc, where))
    expect(evaluateQuery(docs, { where })).toEqual(expected)
    expect(evaluateQuery(docs, { where })).toEqual(expected) // the same query object reused
    expect(evaluateQuery(docs, { where, limit: 2, offset: 1 })).toEqual(expected.slice(1, 3))
  }

  const sticky = /b/y
  const presetGlobal = /b/g
  presetGlobal.lastIndex = 5
  it.each<[string, unknown]>([
    ['a sticky RegExp', sticky],
    ['a global RegExp with a preset lastIndex', presetGlobal],
    ['a case-insensitive RegExp', /abc/i],
    ['a multiline RegExp', /^bar$/m],
    ['a backreference', '(a)b\\1'],
    ['a lookbehind', '(?<=a)b'],
    ['a non-string target', 12],
  ])('$regex with %s', (_name, target) => {
    expectParity({ v: { $regex: target } })
    expect(sticky.lastIndex).toBe(0)
    expect(presetGlobal.lastIndex).toBe(5)
  })

  it.each(['$contains', '$startsWith', '$endsWith'])('%s folds case as before', (op) => {
    for (const target of ['ABC', 'b', 'i̇', 'ß', 'SS', '', 12, null, ['a', 'b']]) {
      expectParity({ v: { [op]: target } })
    }
  })
})

describe('query objects are compiled on every call and never mutated', () => {
  const docs = Array.from({ length: 10 }, (_, i) => ({ id: `d${i}`, n: i, name: `item${i}`, tag: i % 2 ? 'odd' : 'even' }))
  const run = (q: QueryOptions) => ids(evaluateQuery(docs, q))

  it.each([undefined, 3])('a reused query sees its mutations (limit %p)', (limit) => {
    const q: QueryOptions = { where: { n: { $in: [1, 2] } }, limit }
    expect(run(q)).toEqual(['d1', 'd2'].slice(0, limit))
    q.where!.n.$in.push(3)
    expect(run(q)).toEqual(['d1', 'd2', 'd3'].slice(0, limit))
    q.where = { name: { $regex: 'item[89]' } }
    expect(run(q)).toEqual(['d8', 'd9'])
    q.where = { $and: [{ tag: 'odd' }, { n: { $lt: 4 } }] }
    expect(run(q)).toEqual(['d1', 'd3'])
    q.where.$and![1] = { n: { $gt: 6 } }
    expect(run(q)).toEqual(['d7', 'd9'].slice(0, limit))
  })

  it('accepts a deep-frozen query and leaves a plain one unchanged', () => {
    const deepFreeze = <T>(o: T): T => {
      Object.freeze(o)
      for (const v of Object.values(o as object)) if (v && typeof v === 'object') deepFreeze(v)
      return o
    }
    const frozen = deepFreeze<QueryOptions>({
      where: { $or: [{ n: { $in: [1, 2], $regex: '^\\d$' } }, { name: { $contains: 'ITEM9' } }] },
      orderBy: { n: 'desc' },
    })
    expect(run(frozen)).toEqual(['d9', 'd2', 'd1'])
    const where = { n: { $gt: 1 }, $and: [{ tag: 'odd' }] }
    const before = JSON.stringify(where)
    run({ where, limit: 2 })
    expect(JSON.stringify(where)).toBe(before)
  })
})
