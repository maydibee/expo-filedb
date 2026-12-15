# Changelog

## 0.3.2

### Fixed

- **Sparse `$and` / `$or` arrays.** A clause array with holes (for example built with `clauses[i] = ...` under conditions) threw `clauses[i] is not a function` in 0.3.1 through `find`, `count`, `findOne`, `deleteMany` and `evaluateQuery`, and `observe` stopped emitting. Holes are skipped again, as in 0.3.0. Through `find`, a sparse top-level `$and` still throws, as in 0.3.0.
- **Error timing of compiled clauses**, two cases where 0.3.1 differed from 0.3.0:
  - an invalid `$regex` followed by a non-array `$in` / `$nin` in the same operator object returned no match instead of throwing;
  - a `$contains` / `$startsWith` / `$endsWith` target that cannot be converted to a string (such as `Object.create(null)`) threw when the query was built, even on an empty collection or in an `$or` branch no document reaches. It throws again only when a document reaches it.

### Notes

- Since 0.3.1, values in a `where` clause are read once per query instead of once per document. A getter or `Proxy` in a query object is therefore read fewer times, and a getter that throws now throws even when no document is tested (for example on an empty collection).

### Docs

- README operator table: `$startsWith` and `$endsWith` are case-insensitive, `$exists` treats `null` as missing, and `$regex` takes a pattern string without flags. The query section notes that `where` is compiled once per query.

## 0.3.1

### Changed

- **`where` is compiled once per query.** `evaluateQuery` (and the `limit` early-exit path) turns the clause into a predicate before scanning, so entries, operator detection, lower-cased targets and regexes are built once instead of once per document. Results are unchanged (`compileWhere` mirrors `matchesWhere`, including `$and` / `$or`, non-array `$in` / `$nin` and stateful `g` / `y` regexes). On a 29k-document collection a scan went from ~100 MB to ~13 MB allocated, and in a React Native app on Hermes a `find` over 29k documents went from ~480 ms to ~70 ms (about 7x faster).
  - Errors keep their timing: an invalid `$regex` or a `null` clause inside `$and` / `$or` throws when a document reaches it, as before, not when the query is built. `$and` / `$or` allocate nothing per document.
- **Operator evaluators stay in step.** `compileWhere`'s operator compiler and the public `evaluateOperators` both end with an exhaustiveness check, so an operator added to `QueryOperators` fails the build until both handle it. No runtime change.

## 0.3.0

### Added

- **In-memory equality indexes.** `engineOptions.indexes` (per collection) and `engineOptions.defaultIndexes` (every collection) keep a value → ids hash for string, boolean, and non-NaN number fields, including dot paths. `find` narrows to the smallest index hit for a literal, `$eq`, or `$in` constraint at the top level or inside `$and`, plus an `id` fast path. `$or` and range operators are not narrowed. The full `where` is still evaluated, so results match a full scan. Indexes live only in memory, are rebuilt on load, and stay in sync on `set` / `delete` / `clear`, including transaction rollback.
- **Early exit.** `evaluateQuery` with `where` and `limit` and no `orderBy` stops after `offset + limit` matches.
- **Faster loads.** `ensureLoaded` dedupes concurrent loads per collection and fills the cache in chunks of 2000, yielding between chunks. A `clear` during load (for example `purge`) discards the stale snapshot and reads again. `ViewStore.loadAll` dedupes in-flight loads and reads files in parallel batches of 64.
- **Write queue.** Pending writes are stored in a `Map`, so dedupe of the same key is O(1) and the latest write moves to the end.
- **Query helpers.** `collectEqualityConstraints` and `isIndexableValue` are exported. Sort keys are computed once per document, and `getNestedValue` caches split paths.

### Changed

- **`ViewStore.loadAll`.** An unreadable or invalid-JSON view file is deleted and skipped. Previously only files containing `null` were removed; any other read or parse error aborted the load.
- **`orderBy` sorting is stable.** Documents that compare equal keep their original order.

## 0.2.1

### Fixed

- **Transaction commit deletion bug** — deleting a document inside a transaction no longer writes `"null"` to the view file on disk. The commit path now correctly calls `viewStore.delete()` when buffered data is `null`, matching the non-transactional delete behavior.
- **Corrupted null file self-healing** — `ViewStore.loadAll()` and `ViewStore.loadOne()` now detect and delete view files containing `"null"` left by the previous bug, preventing `TypeError` crashes on cold start.
- **Transaction rollback ordering** — `TransactionManager.rollback()` now reverts buffered views in reverse order, correctly restoring the pre-transaction cache state when the same document is modified multiple times within a single transaction.
- **Type safety** — `BufferedView.data` and `bufferView()` parameter typed as `Document | null` instead of using `null as any` cast.

## 0.2.0

### Added

- **`upsertMany(items)`** — bulk insert-or-update on `Collection`. For each document, if `doc.id` exists in the collection it is updated (merged); otherwise it is inserted with schema defaults applied. Wrapped in a transaction for atomicity; participates in an external transaction when one is active.

### Fixed

- **`insertMany` nested transaction safety** — `insertMany` no longer unconditionally commits/rollbacks the transaction. When called inside a parent transaction (e.g. `store.beginTransaction()` or `store.transaction()`), it now participates in the parent instead of resetting it.
- **`deleteMany` nested transaction safety** — same fix applied to `deleteMany`.

## 0.1.1

- Initial public release.
