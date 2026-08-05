# SQL dump sources

Use this when the export is a `.sql` dump (MySQL/MariaDB, PostgreSQL, SQLite dump, etc.).

## Rules

1. **Never regex-parse the dump.** Arbitrary SQL (quoting, escapes, multi-row inserts, stored procedures, encodings) defeats text processing.
2. **Never execute the dump against Pomment** or any non-disposable database. It is a foreign artifact of unknown provenance.
3. **Restore into a disposable local database of the matching engine and version** (MySQL dump -> local throwaway MySQL/MariaDB container; PostgreSQL dump -> throwaway PostgreSQL; SQLite dump -> `sqlite3 copy.db < dump.sql`). Record the engine, version, and how the disposable instance was created.
4. **Then treat it as a database source**: inspect schemas/tables/foreign keys, query in pages with a stable key, and follow the same counting and reconciliation rules as the SQLite guide (read = emitted + rejected + unsupported).
5. **Handle partial dumps.** If the dump lacks schema (`CREATE TABLE`) or some tables, reconstruct only what is documented and stop-and-report on anything you cannot establish.
6. **Encoding matters.** Detect the dump's charset (often declared in the header) and confirm round-trips on sampled non-ASCII rows before bulk conversion; mojibake in the package is a validation failure you caused.
7. Count rows per restored table with SQL, and report every table/column you did not map.
8. Drop the disposable database when done; the final report lists the dump's SHA-256, not any live connection.
