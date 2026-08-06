# SQL dump sources

Use this when the export is a `.sql` dump (MySQL/MariaDB, PostgreSQL, SQLite dump, etc.).

## Threat model

Treat every SQL dump as attacker-controlled program text. A disposable database protects the target dataset, not the workstation: database engines can expose filesystem, extension/plugin, process, network, or privileged administrative features. Never restore or execute the dump, including inside a local container or temporary database.

## Required extraction model

1. **The parser is the extractor, not a firewall.** Tokenize and parse the dump into a deliberately narrow data AST, then build source rows only from that AST. Never pass the original text or reconstructed statements to a database engine.
2. **Remain dependency-free.** Parser and converter code may use only ECMAScript/Web APIs, Bun or `node:` built-ins, and relative modules within this skill directory. Do not add an npm package to obtain broader SQL support.
3. **Parse lexically, never with regex.** The lexer must distinguish identifiers, quoted identifiers, strings and dialect escapes, numbers, punctuation, line/block comments, and statement boundaries. It must track byte offsets and line/column locations for diagnostics.
4. **Consume the complete input.** Every non-whitespace byte must belong to a recognized token and statement. Unknown tokens, trailing fragments, unsupported encodings, invalid escapes, excessive nesting, oversized tokens/files, or premature EOF are hard errors.
5. **Use a statement allowlist.** A dialect-specific parser may recognize schema metadata and dump scaffolding such as `CREATE TABLE`, exact session settings, transactions, locks, or `DROP TABLE IF EXISTS` without applying them. Data may come only from explicitly supported literal forms such as `INSERT INTO … VALUES (…)` or a fully implemented PostgreSQL `COPY … FROM STDIN` block.
6. **Allow literal value nodes only.** Accepted row values must be null, boolean, finite numeric, string, or an explicitly supported byte literal. Reject expressions, function calls, variables, subqueries, default expressions, and computed values.
7. **Treat executable comments as code.** MySQL/MariaDB `/*! … */` and optimizer/version directives are not ordinary comments. Parse their bodies and allow only specifically modeled inert session metadata; otherwise reject them.
8. **Reject executable or ambiguous statement classes.** This includes `DELETE`, `UPDATE`, `REPLACE`, `TRUNCATE`, `MERGE`, `LOAD DATA`, file/program forms of `COPY`, `SELECT … INTO/OUTFILE`, `ATTACH`, procedures, functions, triggers, events, plugins, UDFs, dynamic SQL, and client shell/meta commands.
9. **Inventory from the AST.** Report every statement kind, table, declared column, insert column list, row count, ignored scaffolding node, and rejection. Reconcile `read = emitted + rejected + unsupported + excluded`.
10. **Do not hand-parse opaque field values.** A SQL string containing PHP serialization, JSON, XML, or another embedded format remains an opaque string until a separate trusted, dependency-free decoder handles that format. Optional uncertain fields must remain empty and be reported.
11. **Fail closed when the subset is insufficient.** Do not broaden the grammar during a live conversion merely to make one dump pass. Stop and request a JSON/CSV export, a read-only database copy prepared outside this skill, or a separately reviewed dialect extension with adversarial fixtures.

An AST approach is intentionally not a full SQL implementation. Its safety property comes from never executing SQL and rejecting syntax outside the reviewed data-only subset, not from recognizing every valid statement a database engine accepts.
