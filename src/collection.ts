import type {
  CollectionConfig,
  CollectionSchema,
  Document,
  Identifier,
  Observable,
  QueryOptions,
  RelationshipDef,
  WhereClause,
} from './types'
import { CollectionObservable } from './observable'
import { collectEqualityConstraints, evaluateQuery } from './query'
import { applyDefaults, validateDocument } from './schema'
import type { StorageEngine } from './storage/storage-engine'

/**
 * Typed collection providing CRUD, querying, and reactive subscriptions.
 *
 * All reads are served from the in-memory cache after first load.
 * Writes update the cache synchronously and persist to disk in the background.
 */
export class Collection<T extends Document = Document> {
  readonly name: string
  private readonly schema: CollectionSchema
  private readonly relationships: Record<string, RelationshipDef>
  private readonly engine: StorageEngine
  private readonly observable: CollectionObservable<T>
  private readonly generateId: () => string
  private allCollections: () => Record<string, Collection<any>>
  private skipValidation = false

  constructor(
    name: string,
    config: CollectionConfig,
    engine: StorageEngine,
    generateId: () => string,
    allCollections: () => Record<string, Collection<any>>,
  ) {
    this.name = name
    this.schema = config.schema
    this.relationships = config.relationships ?? {}
    this.engine = engine
    this.generateId = generateId
    this.allCollections = allCollections
    this.observable = new CollectionObservable<T>(
      (q) => this.find(q),
      (id) => this.findById(id),
    )
  }

  /**
   * Insert a new document. An `id` is auto-generated if not provided.
   * Schema defaults are applied and the document is validated before insertion.
   */
  async insert(data: Omit<T, 'id'> & { id?: Identifier }): Promise<T> {
    await this.engine.ensureLoaded(this.name)
    const doc = applyDefaults({ id: data.id ?? this.generateId(), ...data }, this.schema) as T
    if (!this.skipValidation) this.validate(doc)
    await this.engine.writeDocument('insert', this.name, doc)
    this.observable.notifyChange()
    return doc
  }

  /**
   * Insert multiple documents in a single operation.
   * Wrapped in a transaction for atomicity when no external transaction
   * is active. Participates in the parent transaction otherwise.
   */
  async insertMany(items: Array<Omit<T, 'id'> & { id?: Identifier }>): Promise<T[]> {
    await this.engine.ensureLoaded(this.name)
    const docs: T[] = []

    const shouldManageTransaction = !this.engine.transaction.isActive()
    if (shouldManageTransaction) {
      this.engine.transaction.begin()
    }

    try {
      for (const data of items) {
        const doc = applyDefaults({ id: data.id ?? this.generateId(), ...data }, this.schema) as T
        if (!this.skipValidation) this.validate(doc)
        await this.engine.writeDocument('insert', this.name, doc)
        docs.push(doc)
      }
      if (shouldManageTransaction) {
        await this.engine.transaction.commit(this.engine.eventLog, this.engine.writeQueue, this.engine.viewStore)
      }
    } catch (e) {
      if (shouldManageTransaction) {
        this.engine.transaction.rollback(this.engine.cache)
      }
      throw e
    }

    this.observable.notifyChange()
    return docs
  }

  /**
   * Update an existing document by id. Only the provided fields are changed;
   * all other fields are preserved.
   * @throws if the document does not exist.
   */
  async update(id: Identifier, changes: Partial<T>): Promise<T> {
    await this.engine.ensureLoaded(this.name)
    const existing = this.engine.cache.get(this.name, id) as T | undefined
    if (!existing) throw new Error(`[expo-filedb] Document "${id}" not found in "${this.name}"`)

    const updated = { ...existing, ...changes, id } as T
    if (!this.skipValidation) this.validate(updated)
    await this.engine.writeDocument('update', this.name, updated)
    this.observable.notifyChange()
    return updated
  }

  /**
   * Replace an existing document entirely. Unlike `update`, this does NOT
   * merge with the existing document — the new data replaces it completely.
   * Useful for migrations that rename or remove fields.
   * @throws if the document does not exist.
   */
  async replace(id: Identifier, data: T): Promise<T> {
    await this.engine.ensureLoaded(this.name)
    const existing = this.engine.cache.get(this.name, id) as T | undefined
    if (!existing) throw new Error(`[expo-filedb] Document "${id}" not found in "${this.name}"`)

    const doc = { ...data, id } as T
    if (!this.skipValidation) this.validate(doc)
    await this.engine.writeDocument('update', this.name, doc)
    this.observable.notifyChange()
    return doc
  }

  /**
   * Insert if the document doesn't exist, update if it does.
   * When `doc.id` is provided and exists in the collection, it's an update.
   */
  async upsert(data: Partial<T> & { id?: Identifier }): Promise<T> {
    await this.engine.ensureLoaded(this.name)
    const id = data.id ?? this.generateId()
    const existing = this.engine.cache.get(this.name, id) as T | undefined

    if (existing) {
      return this.update(id, data as Partial<T>)
    }
    return this.insert({ ...data, id } as any)
  }

  /**
   * Insert or update multiple documents in a single operation.
   * For each document:
   *   - If `doc.id` exists in the collection → update (merge fields)
   *   - If `doc.id` does not exist → insert with schema defaults
   *
   * Wrapped in a transaction for atomicity when no external transaction
   * is active. Participates in the parent transaction otherwise.
   */
  async upsertMany(items: Array<Partial<T> & { id?: Identifier }>): Promise<T[]> {
    await this.engine.ensureLoaded(this.name)
    const docs: T[] = []

    const shouldManageTransaction = !this.engine.transaction.isActive()
    if (shouldManageTransaction) {
      this.engine.transaction.begin()
    }

    try {
      for (const data of items) {
        const id = data.id ?? this.generateId()
        const existing = this.engine.cache.get(this.name, id) as T | undefined

        let doc: T
        if (existing) {
          doc = { ...existing, ...data, id } as T
          if (!this.skipValidation) this.validate(doc)
          await this.engine.writeDocument('update', this.name, doc)
        } else {
          doc = applyDefaults({ ...data, id }, this.schema) as T
          if (!this.skipValidation) this.validate(doc)
          await this.engine.writeDocument('insert', this.name, doc)
        }

        docs.push(doc)
      }

      if (shouldManageTransaction) {
        await this.engine.transaction.commit(this.engine.eventLog, this.engine.writeQueue, this.engine.viewStore)
      }
    } catch (e) {
      if (shouldManageTransaction) {
        this.engine.transaction.rollback(this.engine.cache)
      }
      throw e
    }

    this.observable.notifyChange()
    return docs
  }

  /**
   * Delete a document by id.
   * @returns `true` if the document was found and deleted, `false` otherwise.
   */
  async delete(id: Identifier): Promise<boolean> {
    await this.engine.ensureLoaded(this.name)
    const deleted = await this.engine.deleteDocument(this.name, id)
    if (deleted) this.observable.notifyChange()
    return !!deleted
  }

  /**
   * Delete all documents matching a query.
   * Wrapped in a transaction for atomicity when no external transaction
   * is active. Participates in the parent transaction otherwise.
   * @returns the number of deleted documents.
   */
  async deleteMany(query: QueryOptions): Promise<number> {
    const docs = await this.find(query)
    if (docs.length === 0) return 0

    const shouldManageTransaction = !this.engine.transaction.isActive()
    if (shouldManageTransaction) {
      this.engine.transaction.begin()
    }

    try {
      for (const doc of docs) {
        await this.engine.deleteDocument(this.name, doc.id)
      }
      if (shouldManageTransaction) {
        await this.engine.transaction.commit(this.engine.eventLog, this.engine.writeQueue, this.engine.viewStore)
      }
    } catch (e) {
      if (shouldManageTransaction) {
        this.engine.transaction.rollback(this.engine.cache)
      }
      throw e
    }

    this.observable.notifyChange()
    return docs.length
  }

  /** Find a single document by its id. Returns `null` if not found. */
  async findById(id: Identifier): Promise<T | null> {
    await this.engine.ensureLoaded(this.name)
    return (this.engine.cache.get(this.name, id) as T) ?? null
  }

  /**
   * Find documents matching a query. Supports filtering, sorting,
   * pagination, and eager-loading of relationships via `include`.
   */
  async find(query: QueryOptions = {}): Promise<T[]> {
    await this.engine.ensureLoaded(this.name)
    const source = (query.where && this.indexedCandidates(query.where)) ?? (this.engine.cache.values(this.name) as T[])
    let results = evaluateQuery(source, query)

    if (query.include && query.include.length > 0) {
      results = await this.resolveIncludes(results, query.include)
    }
    return results
  }

  /** Find the first document matching a query, or `null`. */
  async findOne(query: QueryOptions = {}): Promise<T | null> {
    const results = await this.find({ ...query, limit: 1 })
    return results[0] ?? null
  }

  /** Count documents matching a query. */
  async count(query: QueryOptions = {}): Promise<number> {
    const results = await this.find({ ...query, limit: undefined, offset: undefined })
    return results.length
  }

  /**
   * Subscribe to live query results. The callback fires immediately
   * with current data and again after every mutation in this collection.
   */
  observe(query: QueryOptions = {}): Observable<T[]> {
    return this.observable.observe(query)
  }

  /** Subscribe to a single document. Fires on every change. */
  observeOne(id: Identifier): Observable<T | null> {
    return this.observable.observeOne(id)
  }

  /**
   * Narrows a query to the documents of the smallest matching equality index.
   * The full `where` is still evaluated on them, so results are unchanged;
   * returns `null` when no constraint is backed by an index.
   */
  private indexedCandidates(where: WhereClause): T[] | null {
    const cache = this.engine.cache
    let best: { idSets: Array<ReadonlySet<string> | readonly unknown[]>; size: number } | null = null
    for (const { field, values } of collectEqualityConstraints(where)) {
      let idSets: Array<ReadonlySet<string> | readonly unknown[]>
      if (field === 'id') {
        idSets = values.map((value) => [value])
      } else if (cache.hasIndex(this.name, field)) {
        idSets = values.map((value) => cache.lookup(this.name, field, value)!)
      } else {
        continue
      }
      const size = idSets.reduce((total, ids) => total + (Array.isArray(ids) ? ids.length : (ids as ReadonlySet<string>).size), 0)
      if (!best || size < best.size) best = { idSets, size }
      if (size === 0) break
    }
    if (!best) return null
    const docs: T[] = []
    for (const ids of best.idSets) {
      for (const id of ids) {
        const doc = cache.get(this.name, id as string) as T | undefined
        if (doc) docs.push(doc)
      }
    }
    return docs
  }

  /** @internal Used by the migration runner to temporarily disable schema validation. */
  setSkipValidation(skip: boolean): void {
    this.skipValidation = skip
  }

  private validate(doc: Document): void {
    const errors = validateDocument(doc, this.schema)
    if (errors.length > 0) {
      throw new Error(`[expo-filedb] Validation failed for "${this.name}": ${errors.join(', ')}`)
    }
  }

  private async resolveIncludes(docs: T[], includes: string[]): Promise<T[]> {
    const collections = this.allCollections()
    return Promise.all(
      docs.map(async (doc) => {
        const enriched = { ...doc }
        for (const relName of includes) {
          const rel = this.relationships[relName]
          if (!rel) continue
          const targetCollection = collections[rel.collection]
          if (!targetCollection) continue

          if (rel.type === 'has-many' && rel.foreignKey) {
            enriched[relName as keyof T] = (await targetCollection.find({
              where: { [rel.foreignKey]: doc.id },
            })) as any
          } else if (rel.type === 'belongs-to' && rel.localKey) {
            enriched[relName as keyof T] = (await targetCollection.findById(doc[rel.localKey])) as any
          }
        }
        return enriched
      }),
    )
  }
}
