import type { DatabaseEvent, Document, IFileSystem } from '../types'
import { TransactionManager } from '../transaction'
import { EventLog } from './event-log'
import { FileSystemAdapter } from './fs-adapter'
import { MemoryCache } from './memory-cache'
import { ViewStore } from './view-store'
import { WriteQueue } from './write-queue'

const FILL_CHUNK_SIZE = 2000

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

/**
 * Core orchestrator that coordinates cache, event log, view store,
 * write queue, and transactions into a single coherent engine.
 */
export interface StorageEngineOptions {
  viewsBasePath?: string
  eventLogBasePath?: string
  /** When true, skip writing to the internal event log on every mutation. */
  skipEventLog?: boolean
  /**
   * In-memory equality indexes per collection (dot paths allowed).
   * Queries filtering an indexed field by a literal, `$eq` or `$in`
   * (top level or inside `$and`) only scan the matching documents.
   */
  indexes?: Record<string, string[]>
  /** Equality-indexed fields applied to every collection. */
  defaultIndexes?: string[]
}

export class StorageEngine {
  readonly cache: MemoryCache
  readonly eventLog: EventLog
  readonly viewStore: ViewStore
  readonly writeQueue: WriteQueue
  readonly transaction: TransactionManager
  readonly fs: FileSystemAdapter
  readonly skipEventLog: boolean

  private readonly dbRoot: string

  constructor(
    rootPath: string,
    dbName: string,
    fileSystem: IFileSystem,
    batchSize: number = 10,
    options?: StorageEngineOptions,
  ) {
    this.dbRoot = `${rootPath}/expo-filedb/${dbName}`
    this.fs = new FileSystemAdapter(fileSystem)
    this.cache = new MemoryCache({
      indexes: options?.indexes,
      defaultIndexes: options?.defaultIndexes,
    })
    this.eventLog = new EventLog(options?.eventLogBasePath ?? `${this.dbRoot}/event_log`, this.fs)
    this.viewStore = new ViewStore(options?.viewsBasePath ?? `${this.dbRoot}/views`, this.fs)
    this.writeQueue = new WriteQueue(batchSize)
    this.transaction = new TransactionManager()
    this.skipEventLog = options?.skipEventLog ?? false
    this.loadingCollections = new Map()
  }

  /**
   * Ensures a collection is fully loaded into the cache.
   * No-op if already loaded.
   */
  ensureLoaded(collection: string): Promise<void> {
    if (this.cache.isFullyLoaded(collection)) return Promise.resolve()
    let pending = this.loadingCollections.get(collection)
    if (!pending) {
      pending = this.loadIntoCache(collection).finally(() => {
        this.loadingCollections.delete(collection)
      })
      this.loadingCollections.set(collection, pending)
    }
    return pending
  }

  private readonly loadingCollections: Map<string, Promise<void>>

  private async loadIntoCache(collection: string): Promise<void> {
    while (!this.cache.isFullyLoaded(collection)) {
      const generation = this.cache.generation
      const entries = Object.entries(await this.viewStore.loadAll(collection))
      // Filling the cache also feeds the indexes; yield between chunks to keep the JS thread free.
      for (let i = 0; i < entries.length && generation === this.cache.generation; i += FILL_CHUNK_SIZE) {
        if (i > 0) await yieldToEventLoop()
        if (generation !== this.cache.generation) break
        const end = Math.min(i + FILL_CHUNK_SIZE, entries.length)
        for (let j = i; j < end; j++) {
          this.cache.set(collection, entries[j][0], entries[j][1])
        }
      }
      // A cache clear while reading or filling (e.g. purge) makes this snapshot stale: read again.
      if (generation === this.cache.generation) this.cache.markFullyLoaded(collection)
    }
  }

  /**
   * Writes a document: updates cache immediately, persists event + view
   * either directly or via the active transaction.
   */
  async writeDocument(
    eventType: DatabaseEvent['type'],
    collection: string,
    doc: Document,
  ): Promise<void> {
    const previousData = this.cache.get(collection, doc.id)
    this.cache.set(collection, doc.id, doc)

    if (this.transaction.isActive()) {
      if (!this.skipEventLog) {
        this.transaction.bufferEvent({
          id: generateEventId(), type: eventType, collection,
          documentId: doc.id, data: doc, timestamp: new Date().toISOString(),
        })
      }
      this.transaction.bufferView(collection, doc.id, doc, previousData)
      return
    }

    if (!this.skipEventLog) {
      await this.eventLog.append([{
        id: generateEventId(), type: eventType, collection,
        documentId: doc.id, data: doc, timestamp: new Date().toISOString(),
      }])
    }
    this.writeQueue.enqueue(
      `${collection}/${doc.id}`,
      () => this.viewStore.write(collection, doc.id, doc),
    )
  }

  /**
   * Deletes a document from cache and enqueues file deletion.
   */
  async deleteDocument(collection: string, id: string): Promise<Document | undefined> {
    const existing = this.cache.get(collection, id)
    if (!existing) return undefined

    this.cache.delete(collection, id)

    if (this.transaction.isActive()) {
      if (!this.skipEventLog) {
        this.transaction.bufferEvent({
          id: generateEventId(), type: 'delete', collection,
          documentId: id, data: null, timestamp: new Date().toISOString(),
        })
      }
      this.transaction.bufferView(collection, id, null, existing)
      return existing
    }

    if (!this.skipEventLog) {
      await this.eventLog.append([{
        id: generateEventId(), type: 'delete', collection,
        documentId: id, data: null, timestamp: new Date().toISOString(),
      }])
    }
    this.writeQueue.enqueue(
      `${collection}/${id}`,
      () => this.viewStore.delete(collection, id),
    )
    return existing
  }

  async flush(): Promise<void> {
    await this.writeQueue.flush()
  }

  /**
   * Invalidates the in-process directory creation cache.
   * Must be called after any external operation that moves or deletes
   * directories managed by this engine (e.g. backup/restore moves).
   */
  clearFsCache(): void {
    this.fs.clearDirCache()
  }

  async destroy(): Promise<void> {
    this.cache.clear()
    this.writeQueue.enqueue('__destroy__', async () => {
      await this.eventLog.clear()
      await this.viewStore.deleteAll()
      await this.fs.deleteDir(this.dbRoot)
    })
    await this.writeQueue.flush()
    this.fs.clearDirCache()
  }

  async readMeta(): Promise<Record<string, any> | null> {
    const metaPath = `${this.dbRoot}/meta.json`
    if (!(await this.fs.exists(metaPath))) return null
    const content = await this.fs.readFile(metaPath)
    return JSON.parse(content)
  }

  async writeMeta(meta: Record<string, any>): Promise<void> {
    const metaPath = `${this.dbRoot}/meta.json`
    await this.fs.writeFile(metaPath, JSON.stringify(meta))
  }
}

let eventCounter = 0
function generateEventId(): string {
  return `${Date.now()}_${++eventCounter}_${Math.random().toString(36).slice(2, 6)}`
}
