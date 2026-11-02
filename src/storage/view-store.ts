import type { Document } from '../types'
import type { FileSystemAdapter } from './fs-adapter'

/**
 * Materialized view store — one JSON file per document.
 * Directory layout: {viewsRoot}/{collectionName}/{documentId}
 */
const LOAD_BATCH_SIZE = 64

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0))
}

export class ViewStore {
  private readonly inFlightLoads = new Map<string, Promise<Record<string, Document>>>()

  constructor(
    private readonly viewsRoot: string,
    private readonly fs: FileSystemAdapter,
  ) {}

  /**
   * Reads every document of a collection. Concurrent calls share one load.
   * Files are read in parallel batches with a yield to the event loop before
   * each batch, so a large collection never holds the JS thread for long.
   * Unreadable or empty files are removed.
   */
  loadAll(collection: string): Promise<Record<string, Document>> {
    const pending = this.inFlightLoads.get(collection)
    if (pending) return pending
    const load = this.loadAllInBatches(collection).finally(() => {
      this.inFlightLoads.delete(collection)
    })
    this.inFlightLoads.set(collection, load)
    return load
  }

  private async loadAllInBatches(collection: string): Promise<Record<string, Document>> {
    const dirPath = `${this.viewsRoot}/${collection}`
    const files = await this.fs.readDir(dirPath)
    const result: Record<string, Document> = {}
    for (let i = 0; i < files.length; i += LOAD_BATCH_SIZE) {
      await yieldToEventLoop()
      const batch = files.slice(i, i + LOAD_BATCH_SIZE)
      const entries = await Promise.all(batch.map(async (file) => {
        const filePath = `${dirPath}/${file}`
        try {
          return { file, filePath, doc: JSON.parse(await this.fs.readFile(filePath)) as Document | null }
        } catch {
          return { file, filePath, doc: null as Document | null }
        }
      }))
      for (const { file, filePath, doc } of entries) {
        if (doc == null) {
          await this.fs.deleteFile(filePath)
          continue
        }
        result[doc.id ?? file] = doc
      }
    }
    return result
  }

  async loadOne(collection: string, id: string): Promise<Document | null> {
    const filePath = `${this.viewsRoot}/${collection}/${id}`
    if (!(await this.fs.exists(filePath))) return null
    const content = await this.fs.readFile(filePath)
    const doc = JSON.parse(content) as Document
    if (doc == null) {
      await this.fs.deleteFile(filePath)
      return null
    }
    return doc
  }

  async write(collection: string, id: string, data: Document): Promise<void> {
    const filePath = `${this.viewsRoot}/${collection}/${id}`
    await this.fs.writeFile(filePath, JSON.stringify(data))
  }

  async delete(collection: string, id: string): Promise<void> {
    const filePath = `${this.viewsRoot}/${collection}/${id}`
    await this.fs.deleteFile(filePath)
  }

  async deleteCollection(collection: string): Promise<void> {
    await this.fs.deleteDir(`${this.viewsRoot}/${collection}`)
  }

  async deleteAll(): Promise<void> {
    await this.fs.deleteDir(this.viewsRoot)
  }
}
