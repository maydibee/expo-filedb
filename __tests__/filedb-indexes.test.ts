import { createStore, evaluateQuery, WriteQueue } from '../src'
import type { IFileSystem, QueryOptions } from '../src'

function createMemoryFileSystem(): IFileSystem {
  const files = new Map<string, string>()
  return {
    readAsStringAsync: async (path) => {
      const content = files.get(path)
      if (content === undefined) throw new Error(`missing ${path}`)
      return content
    },
    writeAsStringAsync: async (path, content) => {
      files.set(path, content)
    },
    deleteAsync: async (path) => {
      for (const key of Array.from(files.keys())) {
        if (key === path || key.startsWith(`${path}/`)) files.delete(key)
      }
    },
    getInfoAsync: async (path) => ({
      exists: files.has(path) || Array.from(files.keys()).some((key) => key.startsWith(`${path}/`)),
    }),
    makeDirectoryAsync: async () => {},
    readDirectoryAsync: async (path) =>
      Array.from(files.keys())
        .filter((key) => key.startsWith(`${path}/`) && !key.slice(path.length + 1).includes('/'))
        .map((key) => key.slice(path.length + 1)),
  }
}

type Snag = { id: string; programId: string; phase: { id: string }; status: number; uniqueNumber: number }

function buildSnags(count: number): Snag[] {
  return Array.from({ length: count }, (_, index) => ({
    id: `snag-${index}`,
    programId: `program-${index % 3}`,
    phase: { id: `phase-${index % 7}` },
    status: index % 4,
    uniqueNumber: count - index,
  }))
}

async function createIndexedStore() {
  return createStore({
    name: 'test',
    models: {},
    rootPath: '/root',
    fileSystem: createMemoryFileSystem(),
    engineOptions: { skipEventLog: true, defaultIndexes: ['programId'], indexes: { snags: ['phase.id'] } },
  })
}

const sortIds = (docs: { id: string }[]) => docs.map((doc) => doc.id).sort()

const QUERIES: QueryOptions[] = [
  { where: { programId: 'program-1' } },
  { where: { programId: { $eq: 'program-2' }, status: 1 } },
  { where: { 'phase.id': { $in: ['phase-1', 'phase-3', 'phase-1'] } } },
  { where: { $and: [{ programId: { $eq: 'program-0' } }, { $or: [{ status: 0 }, { status: 3 }] }] } },
  { where: { $or: [{ programId: 'program-0' }, { status: 2 }] } },
  { where: { programId: 'missing' } },
  { where: { 'phase.id': { $in: [] } } },
  { where: { id: { $in: ['snag-1', 'snag-5', 'missing'] } } },
  { where: { $and: [{ id: 'snag-7' }, { programId: 'program-1' }] } },
  { where: { programId: 'program-1' }, orderBy: { uniqueNumber: 'asc' }, offset: 3, limit: 5 },
]

describe('expo-filedb equality indexes', () => {
  it('returns the same documents as a full scan', async () => {
    const store = await createIndexedStore()
    const snags = buildSnags(200)
    await store.collection('snags').insertMany(snags)

    for (const query of QUERIES) {
      const indexed = await store.collection('snags').find(query)
      const scanned = evaluateQuery(snags, query)
      if (query.orderBy) {
        expect(indexed.map((doc) => doc.id)).toEqual(scanned.map((doc) => doc.id))
      } else {
        expect(sortIds(indexed)).toEqual(sortIds(scanned))
      }
    }
  })

  it('keeps indexes in sync on update, delete and rollback', async () => {
    const store = await createIndexedStore()
    const snags = store.collection('snags')
    await snags.insertMany(buildSnags(10))

    await snags.update('snag-0', { programId: 'program-9' })
    expect(sortIds(await snags.find({ where: { programId: 'program-9' } }))).toEqual(['snag-0'])
    expect(sortIds(await snags.find({ where: { programId: 'program-0' } }))).not.toContain('snag-0')

    await snags.delete('snag-0')
    expect(await snags.find({ where: { programId: 'program-9' } })).toEqual([])

    store.beginTransaction()
    await snags.update('snag-1', { programId: 'program-9' })
    store.rollbackTransaction()
    expect(await snags.find({ where: { programId: 'program-9' } })).toEqual([])
    expect(sortIds(await snags.find({ where: { programId: 'program-1' } }))).toContain('snag-1')
  })

  it('indexes documents loaded from disk', async () => {
    const fileSystem = createMemoryFileSystem()
    const options = {
      name: 'test',
      models: {},
      rootPath: '/root',
      fileSystem,
      engineOptions: { skipEventLog: true, defaultIndexes: ['programId'] },
    }
    const writer = await createStore(options)
    await writer.collection('lots').insertMany([
      { id: 'a', programId: 'p1' },
      { id: 'b', programId: 'p2' },
    ])
    await writer.flush()

    const reader = await createStore(options)
    expect(sortIds(await reader.collection('lots').find({ where: { programId: 'p2' } }))).toEqual(['b'])
  })
})

describe('expo-filedb loading', () => {
  it('loads large collections in chunks and shares one load between callers', async () => {
    const options = {
      name: 'test',
      models: {},
      rootPath: '/root',
      fileSystem: createMemoryFileSystem(),
      engineOptions: { skipEventLog: true, defaultIndexes: ['programId'], indexes: { snags: ['phase.id'] } },
    }
    const snags = buildSnags(4500)
    const writer = await createStore(options)
    await writer.collection('snags').insertMany(snags)
    await writer.flush()

    const reader = await createStore(options)
    const [byProgram, byPhase, total] = await Promise.all([
      reader.collection('snags').find({ where: { programId: 'program-2' } }),
      reader.collection('snags').find({ where: { 'phase.id': 'phase-4' } }),
      reader.collection('snags').count(),
    ])
    expect(total).toBe(4500)
    expect(sortIds(byProgram)).toEqual(sortIds(snags.filter((snag) => snag.programId === 'program-2')))
    expect(sortIds(byPhase)).toEqual(sortIds(snags.filter((snag) => snag.phase.id === 'phase-4')))
  })

  it('does not restore a snapshot read before a purge', async () => {
    const fileSystem = createMemoryFileSystem()
    const options = { name: 'test', models: {}, rootPath: '/root', fileSystem, engineOptions: { skipEventLog: true } }
    const writer = await createStore(options)
    await writer.collection('lots').insertMany([{ id: 'old', programId: 'p1' }])
    await writer.flush()

    let releaseRead: () => void = () => {}
    const readGate = new Promise<void>((resolve) => {
      releaseRead = resolve
    })
    const readFile = fileSystem.readAsStringAsync
    let gatedReads = 0
    fileSystem.readAsStringAsync = async (path) => {
      const content = await readFile(path)
      if (path.endsWith('/lots/old') && gatedReads++ === 0) await readGate
      return content
    }

    const store = await createStore(options)
    const warmUp = store.collection('lots').find({ limit: 1 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    await store.purge()
    releaseRead()
    await warmUp
    await store.collection('lots').insert({ id: 'new', programId: 'p1' })

    expect(sortIds(await store.collection('lots').find({ where: { programId: 'p1' } }))).toEqual(['new'])
  })
})

describe('expo-filedb query evaluation', () => {
  it('stops at the limit without orderBy and keeps offset semantics', () => {
    const docs = buildSnags(50)
    const query: QueryOptions = { where: { status: 1 }, offset: 2, limit: 3 }
    const expected = docs.filter((doc) => doc.status === 1).slice(2, 5)
    expect(evaluateQuery(docs, query)).toEqual(expected)
  })

  it('sorts dates and keeps ties in their original order', () => {
    const docs = [
      { id: '1', date: '2026-01-02T00:00:00Z', rank: 1 },
      { id: '2', date: '2026-01-01T00:00:00Z', rank: 1 },
      { id: '3', date: '2026-01-01T00:00:00Z', rank: 2 },
    ]
    expect(evaluateQuery(docs, { orderBy: { date: 'asc' } }).map((doc) => doc.id)).toEqual(['2', '3', '1'])
    expect(evaluateQuery(docs, { orderBy: { rank: 'desc', date: 'asc' } }).map((doc) => doc.id)).toEqual([
      '3',
      '2',
      '1',
    ])
  })
})

describe('expo-filedb write queue', () => {
  it('keeps only the latest write per key', async () => {
    const queue = new WriteQueue(2)
    const written: string[] = []
    queue.enqueue('a', async () => void written.push('a1'))
    queue.enqueue('b', async () => void written.push('b1'))
    queue.enqueue('a', async () => void written.push('a2'))
    await queue.flush()
    expect(written).toEqual(['b1', 'a2'])
  })
})
