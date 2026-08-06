---
name: pomment-import
description: Convert foreign comment exports into a validated Pomment Import Package v1 ZIP, offline. Use when migrating comments from another system into Pomment.
---

# Pomment Import

Convert a foreign comment export (SQLite, JSON/JSONL, XML, HTML, SQL dump, markdown/text, or a directory of files) into a Pomment Import Package v1 ZIP. Everything happens offline on local copies. You produce a validated ZIP and a report; Pomment itself performs the final import later, without you.

## Hard prohibitions

- NEVER access a production database or a live Pomment deployment.
- NEVER run SQL against Pomment's own database (`POMMENT_DB` or any configured path).
- NEVER call undocumented internal Pomment APIs.
- NEVER perform the final import: do not log in to Pomment, do not call any import/apply endpoint or command, do not upload the ZIP anywhere.
- NEVER invent Pomment IDs, email hashes, edit keys, thread aggregates, or relationship decisions (page mapping, parent links, moderation) that the source data does not establish.
- NEVER parse nested XML with regex, regex-parse arbitrary SQL dumps, or execute a foreign dump against Pomment.

## Workflow (all ten steps are mandatory)

1. **Confirm local inputs.** Establish that every input is a local, offline copy. Record each input path and its SHA-256.
2. **Inventory before transforming.** List every source file, table, and field, including unknown extensions and auxiliary metadata. Nothing unrecognized may be silently skipped.
3. **Analyze the source model.** Identify entities, source IDs, page/thread mappings, parent references, moderation states, timestamp units and time zones, content representation (plain text, HTML, Markdown), commenter attribution, and unsupported fields.
4. **Sample, then write a program.** Inspect enough representative records to infer the shape, then perform the complete conversion with code. Never send each record through an LLM.
5. **Convert in a disposable work directory.** Emit `manifest.json` and `comments.jsonl` with stable, canonical ordering. Maintain explicit counters for records read, emitted, rejected, and unsupported.
6. **Derive nothing Pomment owns.** Leave all numeric IDs, hashes, edit keys, and aggregates to Pomment.
7. **Stop on ambiguity.** Ambiguous page mapping, missing parent, duplicate ID, reply cycle, unsupported moderation/content, or timestamp ambiguity is a hard error: stop and report it.
8. **Validate, package, validate again.** Run the validation command on the work directory, then the packaging command, then validate the produced ZIP again (see Commands).
9. **Produce the final report and ZIP checksum** using the template below.
10. **STOP.** Your job ends at a validated ZIP plus report. Do not log in to Pomment or invoke the final import.

## Conversion policies

- **Missing commenter name:** substitute the placeholder 匿名用户 and report the exact substitution count in the final report.
- **Empty email is allowed** (`author.email` may be `''`).
- **V1 is commenter-only:** `author.kind` must be `commenter`. Source admin/moderator roles must either be mapped to ordinary commenters under a documented, human-approved rule, or counted in `unsupportedComments` — which makes the package not importable. Never decide this silently.
- **Unsupported v1 concepts** (accounts/credentials, deleted/spam/pending states, attachments, reactions, votes, tags, IPs, user agents, edit tokens, subscriptions, captcha scores, source-supplied Pomment IDs/hashes) must be transformed under a documented human-approved rule or counted as unsupported/excluded — never dropped silently.
- Normalize strings (trimming, case, encoding) before packaging and report every normalization; the validator rejects non-canonical input rather than fixing it.

## Commands

```sh
bun run skills/pomment-import/tools/validate.ts <working-directory-or-zip>
bun run skills/pomment-import/tools/package.ts <working-directory> --output <package.zip>
bun run skills/pomment-import/tools/validate.ts <package.zip> --report <validation-report.json>
```

`validate.ts` performs package-local validation only, prints machine-readable diagnostics, and exits non-zero on any error, count mismatch, unsupported/excluded comment, or non-canonical input. `package.ts` validates, canonicalizes, recomputes counts/checksums, and writes a deterministic ZIP; it refuses to overwrite an unrelated existing output without an explicit local overwrite flag. Neither tool accepts a Pomment URL or database path, and neither can import.

The skill directory is self-contained: every script and module imports only files inside this directory, so it can be copied anywhere with Bun installed. From a copied directory, run the same commands as `bun run tools/validate.ts …`; from the repository root, use the `skills/pomment-import/tools/…` paths above.

## Source-format guides

Read the guide matching your input before writing the converter:

- `guides/sqlite.md` — SQLite database files
- `guides/json-jsonl.md` — JSON and JSONL exports
- `guides/xml-html.md` — XML and HTML exports
- `guides/sql-dumps.md` — SQL dump files
- `guides/markdown-text-directories.md` — markdown/text files and directories

## Schema and example

- `schema/import-package-v1.ts`, `schema/website.ts`, `tools/zip.ts` — runtime validators, canonical serializers, types, and ZIP I/O. These are vendored copies of the core import-package modules so the skill never imports outside its own directory.
- `schema/manifest-v1.schema.json`, `schema/comment-v1.schema.json` — JSON Schema (draft 2020-12) for editor/tooling aid only.
- `examples/minimal/` — a real conformance fixture (one thread, one root comment, one reply) showing exact canonical shape.

## Required final report template

Your final response must include every item:

- [ ] Source paths/formats and input SHA-256 checksums.
- [ ] Source inventory, listing every unrecognized file/table/field.
- [ ] Transformation script paths and the exact commands run.
- [ ] Source comments read, packaged, unsupported, and excluded.
- [ ] Thread mappings and per-thread counts.
- [ ] Root/reply, visible/hidden, and attribution counts (including 匿名用户 substitutions).
- [ ] All normalization/default counters.
- [ ] Duplicate, missing-parent, missing-thread, cycle, and malformed-timestamp results.
- [ ] Unsupported content/metadata, even when the package cannot be completed.
- [ ] Validation command and its result.
- [ ] ZIP path, byte size, semantic package digest, and file SHA-256.
- [ ] Explicit statement that no Pomment database was accessed and no final import was performed.

A successful report shows zero unsupported and zero excluded comments. Otherwise deliver the diagnostics and intermediate files, but never label the ZIP import-ready.
