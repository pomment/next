# SQLite sources

Use this when the source export is a SQLite database file (WordPress, Ghost, Commento, Isso, and many others store comments in SQLite).

## Rules

1. **Copy first.** Work on a copied local file, never the original. Record the copy path and SHA-256 of both original and copy.
2. **Open read-only.** Open the copy with a read-only/immutable connection (e.g. `mode=ro&immutable=1` URI flags) so an accidental write is impossible.
3. **Inspect metadata before querying.** List tables, indexes, and foreign keys (`sqlite_master`, `PRAGMA table_info`, `PRAGMA foreign_key_list`). Map which tables hold pages/posts, comments, and commenters. Report every table or column you do not use.
4. **Query in pages with a stable key.** Iterate with `WHERE id > ? ORDER BY id LIMIT ?` (or the table's stable primary key), not `OFFSET`, so rows cannot be skipped or duplicated if data shifts.
5. **Count everything.** Count rows per table with a program and reconcile against the records you emit: read = emitted + rejected + unsupported. Report the counters.
6. **Check timestamps explicitly.** Determine whether values are Unix seconds, milliseconds, or ISO strings, and the time zone, from sample rows — then convert programmatically to epoch milliseconds. Ambiguity is a stop-and-report error.
7. **Never point any tool at `POMMENT_DB`** or any production path. The Pomment database is not a source and not a target for you.
8. Parent links, moderation flags, and page mappings must come from actual columns/foreign keys. If a parent ID references a missing row, stop and report rather than guessing.
