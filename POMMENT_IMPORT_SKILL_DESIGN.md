# Pomment Import Skill: Phase 1 Design

Status: proposed design; no importer, Agent runtime, sandbox, or UI is implemented by this document.

## Scope and boundary

Phase 1 establishes one narrow interchange boundary:

```text
arbitrary source data
-> coding agent plus offline local tools
-> Pomment Import Package (.zip)
-> Pomment-owned validator, preview planner, and importer
```

The coding agent may inspect local copies of SQLite, JSON, JSONL, XML, HTML, SQL dumps, Markdown, text, and directory trees. It may write and run local transformation programs. It must not receive live Pomment database credentials, open a production Pomment database, call internal storage methods, or perform the final import.

The recommended Phase 1 target is an empty Pomment site and one successfully applied package. Reapplying the exact same package is an idempotent no-op. Merging into an existing site is deliberately left as an open product decision.

## 1. Current-state findings

### 1.1 Runtime and persistence boundary

Pomment has one SQLite database per deployment. There is no `sites` table or site domain object. A "site" in the backup importer means the deployment/database as a whole; the empty-target check counts rows in `threads` and `posts` (`src/runtime-bun/backup/import-service.ts:125-132`).

The persisted domain contains only commented pages (`threads`) and comments (`posts`), plus operational backup-import tables:

- `threads`: `src/runtime-bun/sqlite/schema.ts:4-13`
- `posts`: `src/runtime-bun/sqlite/schema.ts:15-34`
- backup-import sessions and batches: `src/runtime-bun/sqlite/schema.ts:39-64`

`StoragePort` exposes transactions and CRUD for threads and posts; there is no user, site, attachment, or generic metadata port (`src/core/ports/storage.ts:4-18`). The Bun adapter allocates both thread and post IDs through SQLite `AUTOINCREMENT` by omitting IDs from inserts (`src/runtime-bun/sqlite/storage.ts:64-80`, `src/runtime-bun/sqlite/storage.ts:122-151`).

### 1.2 Commented pages (`Thread`)

A `Thread` is Pomment's record for one page that owns comments (`src/core/domain/thread.ts:1-10`):

| Field | Meaning and current behavior |
| --- | --- |
| `id` | Pomment SQLite-generated integer primary key. |
| `slug` | Required persisted string; database-wide unique. |
| `url` | Page URL. New and edited threads require HTTP(S); the database itself accepts any string. |
| `title` | Required persisted string. |
| `locked` | Prevents new public comments. Stored as an integer boolean without a `CHECK`. |
| `amount` | Derived count of non-hidden comments. |
| `firstPostAt` | Derived minimum comment `createdAt`, or `0` when empty. |
| `latestPostAt` | Derived maximum comment `createdAt`, or `0` when empty. |

The aggregate rule is implemented in `refreshThreadMetaWithStorage`: all comments contribute to first/latest time, but only non-hidden comments contribute to `amount` (`src/core/PommentCore.ts:287-304`). These three fields must not be authored by a generic import package.

### 1.3 Comments (`Post`)

The complete private model is `Post` (`src/core/domain/post.ts:3-20`):

| Field | Meaning and current behavior |
| --- | --- |
| `id` | Pomment SQLite-generated integer primary key. IDs are global across threads. |
| `name` | Commenter display name, embedded on every comment. |
| `email` | Private raw email, embedded on every comment. |
| `emailHashed` | Public avatar hash, derived from email for ordinary new comments. MD5 is the default; SHA-256 is configurable (`src/core/domain/config.ts:1-17`, `src/core/support/email-hash.ts:1-9`). |
| `website` | Commenter URL. Ordinary writes trim it and clear it unless it begins with `http://` or `https://` (`src/core/support/website.ts:1-12`). |
| `parent` | Numeric Pomment post ID; `0` means a root comment. |
| `content` | Current comment content, stored as an opaque string. |
| `hidden` | Moderation visibility flag. |
| `byAdmin` | Whether the comment is represented as administrator-authored. |
| `receiveEmail` | Stored notification preference. Email delivery is currently deferred. |
| `editKey` | Private editing capability. Ordinary public creation generates 32 random base-62 characters (`src/core/support/edit-key.ts:1-11`). |
| `createdAt` | Integer epoch milliseconds in current application behavior. |
| `updatedAt` | Integer epoch milliseconds in current application behavior. |
| `origContent` | Original content retained separately from edited `content`. |
| `avatar` | Optional persisted avatar string; ordinary creation sets it to `''`. |
| `rating` | Numeric score; ordinary creation starts at `0`, and captcha may update it. |

Public projection deliberately excludes `email`, `receiveEmail`, `editKey`, `origContent`, and `rating` (`src/core/support/public-post.ts:3-16`). A ZIP contains private data and must therefore be handled like an unencrypted backup.

### 1.4 Commenter identity

There is no users/commenters table and no persistent user ID. Public commenters are unauthenticated records whose name, email, website, and notification preference are copied into each comment. Public creation requires non-empty slug, URL, title, name, email, and content (`src/core/PommentCore.ts:414-421`).

There is also no persistent authenticated-commenter model. Administrator authentication is a deployment-wide password and opaque runtime session. An administrator-authored comment is stored only as `byAdmin: true`; admin creation still embeds a name and email, clears website, disables notification, and uses an empty edit key (`src/core/PommentCore.ts:180-212`). A source system's registered users therefore cannot be represented as accounts in Phase 1. They can only be mapped, with explicit reporting, to ordinary commenter attribution or administrator attribution.

### 1.5 Replies

A reply stores its parent's numeric post ID in `posts.parent`. The only database index is `(thread_id, parent)` (`src/runtime-bun/sqlite/schema.ts:36-37`). There is no foreign key from `parent` to `posts.id`, no same-thread constraint, and no cycle constraint. Current public/admin creation accepts any numeric parent without checking existence (`src/core/PommentCore.ts:121-138`, `src/core/PommentCore.ts:190-207`).

The legacy importer has the useful two-pass shape: insert all posts with parent `0`, build a source-string-to-Pomment-ID map, then update mapped replies (`src/core/PommentCore.ts:321-357`). However, an unknown parent is silently left as `0`, duplicate source IDs overwrite the map, and cycles are not rejected. The new package validator must close all three gaps before any write.

### 1.6 Moderation and timestamps

The persisted moderation model is only `hidden: boolean`; there are no pending, spam, deleted, trashed, or review-reason states. New public posts use `moderationInitiallyHidden`, while admin posts are visible (`src/core/PommentCore.ts:120-138`, `src/core/PommentCore.ts:189-207`). Generic import must preserve an explicit visible/hidden state rather than apply the new-comment default.

The database requires integer-looking values only by SQLite affinity and `NOT NULL`; it has no timestamp `CHECK` constraints (`src/runtime-bun/sqlite/schema.ts:28-29`). Application writes use `Date.now()`. Backup validation requires non-negative safe integers (`src/core/backup/v1.ts:98-102`, `src/core/backup/v1.ts:158-159`) but does not validate JavaScript date range or `updatedAt >= createdAt`.

### 1.7 Database invariants and gaps

The schema enforces:

- thread and post primary keys;
- unique thread slug;
- non-null persisted fields;
- `posts.thread_id -> threads.id` with `ON DELETE CASCADE`;
- backup batch/session keys and batch-to-session foreign key;
- write-blocking triggers while a backup upload is active (`src/runtime-bun/sqlite/schema.ts:66-106`).

It does not enforce:

- boolean values being only `0` or `1`;
- a parent existing, being in the same thread, or being acyclic;
- non-empty names, emails, slugs, titles, or content;
- HTTP(S) URL shape;
- hash shape or correspondence between `email` and `emailHashed`;
- timestamp range or ordering;
- aggregate thread metadata.

`BunSqliteStorage.transaction` uses `BEGIN IMMEDIATE` and rolls back thrown failures (`src/runtime-bun/sqlite/storage.ts:32-51`). The adapter accepts schema versions through 1 and rejects a newer database; bootstrap ends with `PRAGMA user_version = 1` (`src/runtime-bun/sqlite/storage.ts:17-25`, `src/runtime-bun/sqlite/schema.ts:108`). There is no general migration runner yet.

### 1.8 API and runtime validation

HTTP `readJson<T>` parses JSON and then performs only a TypeScript assertion (`src/entry-bun/body.ts:3-8`). The `ImportThreadInput` interface is not a runtime schema. `PommentCore.importThread` checks only non-empty thread slug/title, an array, and non-empty post source ID/hash/content (`src/core/PommentCore.ts:387-398`).

Backup v1 demonstrates that this repository can enforce exact-key runtime schemas, canonical JSON, version checks, safe integers, and bounded records (`src/core/backup/v1.ts:4-6`, `src/core/backup/v1.ts:79-123`, `src/core/backup/v1.ts:126-178`, `src/core/backup/v1.ts:181-209`). These are evidence for the import requirements, not an implementation dependency.

### 1.9 Existing transfer mechanisms

#### Legacy thread importer

`POST /api/admin/thread/import` accepts one `ImportThreadInput` (`src/entry-bun/routes.ts:202-208`). The input contains one full `Thread` plus `LegacyPostInput[]` with string source IDs (`src/core/domain/post.ts:78-105`). Existing threads are found by slug, their posts are deleted, and replacement data is written transactionally (`src/core/PommentCore.ts:307-364`).

`scripts/import-legacy.ts` reads a legacy `index.json`, per-thread `*.meta.json`, and per-thread `*.json`, derives the slug from the page URL, then calls that live admin API once per thread (`scripts/import-legacy.ts:44-95`, `scripts/import-legacy.ts:144-188`). It is a source adapter, not a safe generic package format: it directly performs the final import, imports threads independently, trusts derived/security fields, and can partially succeed.

This legacy path has only one known consumer, so Phase 1 should make a clean cutover rather than preserve it. Replace `LegacyPostInput`, `ImportThreadInput`, `ImportThreadResult`, `PommentCore.importThread`, `/api/admin/thread/import`, `scripts/import-legacy.ts`, and their legacy-contract tests as one migration. Do not leave an alias, compatibility route, or adapter that can bypass package validation. The useful two-pass ID remapping algorithm may remain after its inputs and validation are replaced.

#### Backup/restore v1

Backup v1 is canonical JSONL compressed with gzip. Its manifest, thread, post, and trailer records preserve every database field, including Pomment IDs, numeric parent IDs, high-water marks, hashes, edit keys, and aggregates (`src/core/backup/v1.ts:8-36`, `src/core/backup/v1.ts:45-76`). Export reads one consistent transaction, emits ID-sorted records, limits each record to 1 MiB, and hashes canonical uncompressed lines (`src/runtime-bun/backup/exporter.ts:40-125`).

The scanner enforces record order, ascending IDs, unique slugs, thread existence, counts, high-water marks, UTF-8/LF rules, and checksum; aggregate mismatches are warnings (`src/runtime-bun/backup/scanner.ts:40-121`, `src/runtime-bun/backup/scanner.ts:126-181`). It does not validate parent existence or cycles.

Restore requires an empty target, supports resumable checksum-addressed batches, and recognizes an already completed exact backup (`src/runtime-bun/backup/import-service.ts:84-160`, `src/runtime-bun/backup/import-service.ts:163-298`). It inserts supplied IDs directly and restores SQLite sequences (`src/runtime-bun/backup/import-service.ts:436-483`). The CLI verifies locally before login, then uploads only thread/post records and completes the import (`src/entry-bun/backup.ts:42-115`).

#### Seeds, fixtures, and bulk insertion

There is no production seed command, fixture format, generic bulk-insert port, or application migration runner. Tests seed SQLite with direct SQL, but that is test setup rather than a supported import contract. Backup restore is the only implemented streaming/batched bulk path, and it remains outside the generic import module.

### 1.10 Import/backup separation and clean-cutover decision

Backup and generic import serve different contracts and should remain separate:

| Concern | Backup/restore | Generic import |
| --- | --- | --- |
| Purpose | Exact recovery of Pomment-owned data. | Conversion of foreign comment data. |
| Identifiers | Preserves Pomment IDs and sequence high-water marks. | Accepts opaque source IDs and asks Pomment to generate IDs. |
| Field ownership | Restores every persisted field, including private capabilities. | Rejects Pomment-owned IDs, hashes, capabilities, scores, and aggregates. |
| Compatibility | Must continue restoring supported Pomment backups exactly. | May replace the single-user legacy importer without compatibility shims. |
| Storage policy | Current resumable empty-site restore. | Package validation, preview, then one deterministic import plan. |

Keep backup types, ports, routes, session tables, scanner, exporter, importer, CLI, and tests unchanged. The new import implementation must not depend on `BackupManifestV1`, `BackupImportPort`, backup session state, backup routes, or backup tables. It should own import-specific types, diagnostics, receipt state, and entry points.

The two systems may independently use established primitives such as JSON, JSONL, SHA-256, strict schemas, byte limits, and transactions. That is convergence on standard techniques, not shared format or module coupling. A small amount of duplicated orchestration is preferable to a shared abstraction that conflates exact restore with foreign-data normalization.

The in-place asset is the existing import path: source-string IDs, two-pass generated-ID remapping, and a storage transaction (`src/core/PommentCore.ts:307-364`). Retain that algorithmic core, replace its contract and validation completely, and delete the legacy direct-import surface.

## 2. Proposed Pomment Import Package v1

### 2.1 ZIP layout

```text
pomment-import.zip
|-- manifest.json
`-- comments.jsonl
```

No directories, separate users file, page/posts file, attachments, scripts, or executable content are allowed in v1.

#### `manifest.json`

A canonical JSON object followed by LF. It contains:

- the exact package format/version;
- generator and source-format identification;
- declared source/import counts;
- the checksum and fixed path of `comments.jsonl`;
- the complete list of thread/page mappings.

Threads stay in the manifest because they are small mapping/configuration records needed before any comment can be validated. This avoids a third data file while preserving the actual thread/comment split.

#### `comments.jsonl`

Canonical JSON Lines, UTF-8 without BOM, one comment per non-empty LF-terminated line. JSONL is preferable to one JSON array because arbitrary exports may be large, the validator can stream it, errors have stable line numbers, and standard line-oriented hashing is deterministic. Each record embeds commenter attribution, so no users file is required.

### 2.2 Deterministic archive rules

The packaging command, not the coding agent, owns archive construction:

1. Parse and validate both logical files.
2. Serialize manifest keys and comment keys in schema order.
3. Sort `manifest.threads` by UTF-8 bytes of `sourceId`.
4. Sort comments by UTF-8 `threadSourceId`, numeric `createdAt`, then UTF-8 `sourceId`.
5. End both files with exactly one LF.
6. Recompute `comments.jsonl` SHA-256 and counts; do not trust caller-supplied values.
7. Add entries in lexical path order with fixed ZIP timestamps, fixed permissions, and a fixed compression method/level.
8. Reject duplicate entries, extra entries, absolute paths, `..`, backslashes, symlinks, encryption, ZIP64 unless explicitly supported, and decompression beyond configured limits.

The package identity is not an agent-supplied UUID. Pomment computes:

```text
SHA-256("pomment-import-v1\n" || canonical manifest.json bytes || comments.jsonl bytes)
```

This semantic digest ignores irrelevant outer ZIP metadata and is the idempotency key.

### 2.3 Field ownership

| Data | Package supplies | Pomment derives/generates |
| --- | --- | --- |
| Site | Nothing; v1 targets the configured deployment. | Target site/database context. |
| Thread | Source ID, slug, URL, title, locked. | Numeric ID, amount, first/latest timestamps. |
| Comment relationship | Comment source ID, thread source ID, optional parent source ID. | Numeric comment ID, numeric thread ID, numeric parent ID. |
| Attribution | Kind, name, raw email, optional website. | `emailHashed`; normalized/cleared website. |
| Content | Current content and optional original content. | `origContent = content` when absent. |
| Moderation | `visible` or `hidden`. | Stored `hidden` boolean. |
| Time | Created time and optional updated time, as epoch milliseconds. | `updatedAt = createdAt` when absent. |
| Security/operations | Nothing. | Edit-key policy, notification policy, avatar, and rating defaults. |

The package must reject unknown fields. This prevents an agent from smuggling `id`, `emailHashed`, `editKey`, `rating`, `receiveEmail`, or aggregate values into the final write.

The conservative proposed v1 defaults are `receiveEmail = false`, `avatar = ''`, `rating = 0`, and no reusable imported edit capability. The exact `editKey` representation (`''` versus a newly generated inaccessible key) requires a human decision before implementation; see Open Questions.

## 3. Proposed schema

These interfaces describe the logical files. Runtime validation must be implemented from one authoritative schema definition; TypeScript interfaces alone are not sufficient.

```ts
export const POMMENT_IMPORT_FORMAT = 'pomment-import' as const;
export const POMMENT_IMPORT_VERSION = 1 as const;

export interface PommentImportManifestV1 {
  format: 'pomment-import';
  version: 1;
  generator: {
    name: string;
    version: string;
  };
  source: {
    format: string;
    commentCount: number;
  };
  counts: {
    threads: number;
    comments: number;
    unsupportedComments: 0;
    excludedComments: 0;
  };
  comments: {
    path: 'comments.jsonl';
    sha256: string;
  };
  threads: PommentImportThreadV1[];
}

export interface PommentImportThreadV1 {
  sourceId: string;
  slug: string;
  url: string;
  title: string;
  locked: boolean;
}

export type PommentImportAuthorKindV1 = 'commenter' | 'administrator';
export type PommentImportModerationV1 = 'visible' | 'hidden';

export interface PommentImportCommentV1 {
  sourceId: string;
  threadSourceId: string;
  parentSourceId: string | null;
  author: {
    kind: PommentImportAuthorKindV1;
    name: string;
    email: string;
    website: string | null;
  };
  content: string;
  originalContent: string | null;
  moderation: PommentImportModerationV1;
  createdAt: number;
  updatedAt: number | null;
}
```

### 3.1 Identifier semantics

- `thread.sourceId`, `comment.sourceId`, `threadSourceId`, and `parentSourceId` are opaque source identifiers used only for package validation and relationship mapping.
- Thread source IDs are unique within the package.
- Comment source IDs are unique across the entire package, not merely within a thread. A converter must namespace source-local IDs when necessary, for example `wordpress:site-1:comment:42`.
- Source IDs are never written into `threads.id`, `posts.id`, or `posts.parent`, and v1 does not persist them in domain tables.
- SQLite allocates Pomment thread and comment IDs during the import transaction.
- `parentSourceId: null` means a root. A non-null parent must resolve to a comment in the same thread.

### 3.2 Required, optional, and derived values

The schema uses explicit `null` rather than omitted keys so canonical records have one exact shape.

Required source values:

- thread source ID, slug, URL (which may be `''`), title, and lock state;
- comment source/thread IDs and explicit parent null/reference;
- author kind, name, and email;
- current content, moderation state, and creation time.

Optional source values represented as nullable:

- commenter website;
- original content;
- updated time.

Derived or Pomment-owned values:

- every numeric database ID and parent/thread numeric foreign key;
- thread aggregates;
- email hash using target Pomment configuration;
- website normalization;
- default original/updated values;
- persisted moderation boolean;
- notification, edit capability, avatar, and rating policy.

### 3.3 Unsupported v1 concepts

V1 has no representation for:

- registered source accounts, roles other than ordinary commenter/administrator, or account credentials;
- deleted/trashed/spam/pending moderation states or moderation reasons;
- attachments or binary content;
- reactions, votes, tags, IP addresses, user agents, geo-data, or arbitrary custom metadata;
- source edit tokens/passwords;
- notification subscriptions;
- source captcha/risk scores;
- source-supplied Pomment IDs or hashes.

A converter must not drop these silently. It must either transform them under a documented human-approved rule or leave `unsupportedComments`/`excludedComments` non-zero, which makes the package not importable, and enumerate them in the required final report.

## 4. Validation rules

Validation has two levels: offline package validation with no Pomment access, then Pomment-owned target validation/preview. Apply accepts only the immutable digest validated by the second level.

### 4.1 ZIP and byte-level checks

- The archive has exactly `manifest.json` and `comments.jsonl` as regular files.
- Entry names and ZIP metadata satisfy the deterministic archive rules above.
- Both files are valid UTF-8 without BOM and end with LF.
- `manifest.json` is one canonical JSON object with exact keys.
- Every `comments.jsonl` line is non-empty canonical JSON with exact keys.
- Import v1 independently defines at most 1 MiB per uncompressed JSON record. This deliberately matches a proven operational size but does not share a backup constant or validator.
- Enforce configurable compressed and uncompressed package limits before allocation to prevent ZIP bombs. The product limit remains an open question.
- The actual `comments.jsonl` SHA-256 equals the manifest declaration.

### 4.2 Version and count checks

- `format` equals `pomment-import` and `version` equals exactly `1`. Unknown major versions fail closed; no best-effort parsing.
- `comments.path` equals exactly `comments.jsonl`.
- All count values are non-negative safe integers.
- `counts.threads === manifest.threads.length`.
- `counts.comments` equals the actual non-empty JSONL record count.
- `source.commentCount === counts.comments + counts.unsupportedComments + counts.excludedComments`.
- A ready-to-import v1 package requires both unsupported/excluded counts to be zero.

### 4.3 Scalar and field checks

- Exact object keys at every level; unknown fields fail.
- All source IDs are non-empty strings within a documented byte limit.
- Slug, title, author name, author email, and content are non-empty strings. No trimming happens silently; the skill should normalize before packaging and report it.
- Thread URL is `''` or an absolute `http:`/`https:` URL.
- Website may be null or a string. Pomment computes its trimmed HTTP(S)-only value; a cleared value is a preview warning, not a silent change.
- `moderation` is exactly `visible` or `hidden`.
- `author.kind` is exactly `commenter` or `administrator`.
- `createdAt` and non-null `updatedAt` are safe integers in JavaScript's valid date range, `0..8_640_000_000_000_000`.
- The proposed v1 rule is `updatedAt >= createdAt`; sources that cannot satisfy it require a human policy rather than silent swapping.
- Each canonical JSONL record, including content, remains within 1 MiB. Content is opaque UTF-8 text; the importer does not execute or reinterpret HTML/Markdown.
- Binary attachments, non-text payloads, or structured content that cannot be represented losslessly as the text fields are unsupported.

### 4.4 Uniqueness and relationship checks

- Reject duplicate thread source IDs.
- Reject duplicate comment source IDs, even when the duplicate objects are identical.
- Reject duplicate thread slugs.
- Every comment's `threadSourceId` must resolve to one manifest thread. This is the required post/page mapping check.
- Every non-null `parentSourceId` must resolve to one comment.
- Parent and child must have the same `threadSourceId`.
- A comment cannot parent itself.
- Run a tri-color depth-first traversal or equivalent topological check over all parent edges; reject every cycle and report the involved source IDs.
- A parent may occur later in JSONL because package order is canonical rather than topological.

### 4.5 Target-aware checks

The Pomment validator/preview service additionally checks:

- no different import is active;
- package digest has not completed already;
- for the recommended v1 policy, target `threads` and `posts` are empty unless this is an exact replay;
- target schema version and import-package version are supported;
- target slug rules and current normalization/configuration are unchanged between preview and apply;
- all derived records satisfy the current domain and storage invariants.

Validation returns all independent errors where practical, with stable code, file, line, JSON path, and source IDs. It never repairs parents, chooses a fallback thread, changes moderation, or drops records.

### 4.6 Preview contract

A valid preview is a pure plan summary bound to the package digest and target configuration fingerprint. It includes at least:

- package digest and format version;
- thread/comment totals;
- root/reply, visible/hidden, commenter/administrator totals;
- earliest/latest timestamps;
- per-thread source ID, slug, title, and counts;
- every normalization/default count, including cleared websites and defaulted `updatedAt`/`originalContent`;
- unsupported/excluded counts (both zero for apply);
- target conflicts and whether the digest is already complete;
- a statement that Pomment IDs will be generated and are not preview inputs.

Preview does not allocate final database IDs or expose private emails in its default summary.

## 5. Deterministic validation and import algorithm

### 5.1 Validate and plan

1. Read the ZIP defensively and enforce exact entries and resource limits.
2. Parse the manifest with the v1 runtime schema and verify canonical bytes.
3. Stream `comments.jsonl`; validate exact shapes and canonical bytes, compute SHA-256/counts, and build source-ID indexes plus per-thread aggregates.
4. Resolve every thread and parent source reference. Run the cycle check.
5. Sort/confirm canonical order and compute the package digest.
6. Build immutable normalized records using Pomment-owned rules:
   - map moderation to `hidden`;
   - normalize website;
   - derive missing original/updated values;
   - derive target-configured email hashes;
   - apply the approved notification/edit/avatar/rating policy;
   - compute thread aggregates from normalized comments.
7. Produce the preview and a validation handle bound to package digest, normalized-plan digest, target configuration fingerprint, and expiry. The handle is Pomment-owned; it is not generated by the coding agent.

All choices are complete before the database write. Any policy ambiguity is a validation error, not an Agent callback.

### 5.2 Apply transactionally

1. Begin one `BEGIN IMMEDIATE` storage transaction.
2. Recheck the package/plan digest, validation-handle expiry, target configuration fingerprint, schema version, active-import state, and empty-target rule.
3. Query an import receipt by package digest. If a completed receipt exists, return its result without writing. If a different package has already populated the Phase 1 target, reject.
4. Insert threads in canonical manifest order without IDs; capture each generated ID in a temporary in-memory `threadSourceId -> threadId` map.
5. Insert comments in canonical JSONL order with `parent = 0`; capture `commentSourceId -> postId`. No public-post creation jobs, captcha checks, or email side effects run for historical imports.
6. In a second pass, set each non-root numeric parent from the validated source map. This pass cannot encounter a missing or cross-thread parent because validation already proved those invariants.
7. Recompute and persist each thread's `amount`, `firstPostAt`, and `latestPostAt` from inserted comments; do not copy manifest aggregates.
8. Insert a completed import receipt keyed by package digest, with version, normalized-plan digest, counts, and completion time. Source IDs need not enter domain tables.
9. Commit. On any failure, roll back threads, comments, parent updates, aggregates, and receipt together.

A small `pomment_import_receipts` table is sufficient for Phase 1 idempotency. There is no persistent `uploading` state in the live domain transaction: interrupted applies roll back; exact completed replays return the receipt. If package sizes later make one transaction impractical, a Pomment-owned staging design can be added without changing the package format.

### 5.3 Idempotency definition

- Same semantic package digest on the same target: return the existing successful receipt, create no rows, and emit no side effects.
- Same source IDs in a different digest: not treated as the same import in v1; reject because the target is non-empty.
- Failed transaction: no receipt or domain rows remain; retry applies normally.
- Repackaged but semantically byte-identical logical files: same digest despite outer ZIP metadata.

This is package-level idempotency. V1 does not define per-thread merge/upsert semantics.

## 6. `pomment-import` skill design

### 6.1 Proposed directory structure

```text
skills/pomment-import/
|-- SKILL.md
|-- schema/
|   |-- import-package-v1.ts
|   |-- manifest-v1.schema.json
|   `-- comment-v1.schema.json
|-- examples/
|   `-- minimal/
|       |-- manifest.json
|       `-- comments.jsonl
|-- tools/
|   |-- validate.ts
|   `-- package.ts
`-- guides/
    |-- sqlite.md
    |-- json-jsonl.md
    |-- xml-html.md
    |-- sql-dumps.md
    `-- markdown-text-directories.md
```

The schema source of truth should be singular. If checked-in JSON Schemas are generated from `import-package-v1.ts`, CI must verify they are current rather than maintain two hand-written definitions.

### 6.2 `SKILL.md` responsibilities

`SKILL.md` should instruct the agent to:

1. Establish that all inputs are local/offline copies and record their paths and SHA-256 values.
2. Inventory source files before transformation, including unknown extensions and auxiliary metadata.
3. Identify source entities, IDs, page/thread mappings, parent references, moderation states, timestamp units/time zones, content representation, commenter attribution, and unsupported fields.
4. Sample enough records to infer shape, then use a program for the complete conversion. Never send each record through an LLM.
5. Write transformations in a disposable work directory, with stable ordering and explicit counters for read, emitted, rejected, and unsupported records.
6. Never invent Pomment IDs, hashes, edit keys, aggregates, or missing relationship decisions.
7. Stop with a reported error on ambiguous page mapping, missing parent, duplicate ID, cycle, unsupported moderation/content, or timestamp ambiguity.
8. Run the local validation command, then the deterministic packaging command, then validate the produced ZIP again.
9. Produce the required final report and ZIP checksum.
10. Stop. Do not log in to Pomment or invoke the final import endpoint/command.

The skill must explicitly prohibit production database access, undocumented internal APIs, direct SQL against Pomment, and direct final import.

### 6.3 Schema and examples

- `schema/import-package-v1.ts`: runtime validators, canonical serializers, exported TypeScript types, graph validation, and stable diagnostic codes. It must remain runtime-agnostic if placed under core; ZIP/filesystem concerns stay in the skill tool.
- Generated JSON Schemas: editor/tool interoperability only.
- `examples/minimal`: one thread, one root comment, and one reply. Example source IDs must visibly differ from Pomment numeric IDs and include both a null and non-null parent.

Examples are conformance fixtures, not templates whose hashes/counts may be hand-edited.

### 6.4 Commands

Proposed offline commands:

```sh
bun run skills/pomment-import/tools/validate.ts <working-directory-or-zip>
bun run skills/pomment-import/tools/package.ts <working-directory> --output <package.zip>
bun run skills/pomment-import/tools/validate.ts <package.zip> --report <validation-report.json>
```

`validate.ts` performs package-local validation only. It never accepts a Pomment URL or database path. It prints machine-readable diagnostics and exits non-zero on any error, count mismatch, unsupported/excluded comment, or non-canonical input.

`package.ts` validates, canonicalizes, recomputes counts/checksum, writes deterministic ZIP metadata, and refuses to overwrite an unrelated existing output unless an explicit local overwrite flag is provided. It cannot import.

### 6.5 Common source-format guidance

- **SQLite:** operate on a copied local file opened read-only; inspect table/index/foreign-key metadata; query in pages with a stable key; never point tools at `POMMENT_DB` or a production path.
- **JSON:** validate root shape and count arrays with a program. Stream large arrays where practical.
- **JSONL:** stream line-by-line, retain line numbers, reject malformed lines, and count every input line.
- **XML:** use a streaming XML parser and explicit namespaces. Do not use regex for nested XML.
- **HTML:** use an HTML parser, preserve source element identifiers, and distinguish text from markup/attachments explicitly.
- **SQL dumps:** restore into a disposable local database of the matching engine/version, then query it; do not regex-parse arbitrary SQL or execute it against Pomment.
- **Markdown/text:** require an explicit rule for comment boundaries, page mapping, authors, and timestamps. Do not infer missing relationships record-by-record.
- **Directories:** inventory and hash files in stable relative-path order; report unreadable, duplicate, and unrecognized files.

For all formats, the agent may use an LLM to understand a representative schema or write a converter. Bulk extraction, normalization, joins, count reconciliation, graph checks, and JSONL emission must run as code over all records.

### 6.6 Required final report

The skill's final response must include:

- source paths/formats and input checksums;
- source inventory and every unrecognized file/table/field;
- transformation script paths and exact commands run;
- source comments read, packaged, unsupported, and excluded;
- thread mappings and counts;
- root/reply, visible/hidden, and attribution counts;
- all normalization/default counters;
- duplicate, missing-parent, missing-thread, cycle, and malformed-timestamp results;
- unsupported content/metadata, even when the package cannot be completed;
- validation command/result;
- ZIP path, byte size, semantic package digest, and file SHA-256;
- an explicit statement that no Pomment database was accessed and no final import was performed.

A successful package report must show zero unsupported and excluded comments. If not, the agent delivers diagnostics and transformed intermediate files but must not label a ZIP import-ready.

## 7. Open questions requiring human judgment

These are not established by the current repository and must not be silently decided during implementation:

1. **Empty target versus merge.** Recommended Phase 1: require no threads/posts except exact receipt replay. Later merge needs explicit slug collision, replacement, and rollback semantics.
2. **One package ever versus multiple append-only packages.** The goal says one Phase 1 package; subsequent-package policy is undefined.
3. **Missing commenter email/name.** Current public/admin creation requires both, while many exports allow anonymous or deleted-user comments. Decide whether v1 rejects them or defines a visible placeholder and empty private email.
4. **Registered source users.** Decide how authenticated non-admin source users are represented without a Pomment user model. The skill must not imply account migration.
5. **Administrator attribution.** Decide whether a package may mark a comment `administrator`, whether preview requires explicit approval, and how source moderator roles map.
6. **Imported edit ownership.** Decide whether imported ordinary comments receive `editKey = ''`, fresh inaccessible random keys, or a future ownership-claim mechanism. Source edit secrets must never be accepted.
7. **Notification consent.** Recommended Phase 1: force `receiveEmail = false`. Preserving subscriptions requires legal/product consent semantics and working email infrastructure.
8. **Avatar and rating.** Recommended Phase 1: derive `avatar = ''` and `rating = 0`. Decide whether a future version may preserve validated avatar URLs; source captcha/risk scores should not automatically become Pomment trust scores.
9. **Timestamp policy.** Confirm epoch-millisecond range, whether pre-1970 dates are valid, and whether `updatedAt < createdAt` rejects or preserves source corruption with a warning.
10. **Content policy.** Define whether raw HTML is opaque text or renderable markup in all clients, plus per-comment/package size limits and future attachment handling.
11. **Slug and URL collision policy.** Empty-target v1 only needs package-local uniqueness. Merge requires canonical slug generation and target conflict resolution.
12. **PII handling.** The ZIP contains raw emails and is checksummed but unencrypted. Decide retention, upload size, encryption-at-rest, and validation-handle expiry requirements.
13. **Source audit strength.** The validator cannot prove that an arbitrary source converter did not omit data. Decide whether human sign-off on the skill report is sufficient or whether source-specific adapters need stronger reconciliation artifacts.
14. **Import side effects.** Recommended Phase 1 suppresses new-comment jobs, captcha, and notifications. Confirm whether any audit event must still be emitted after commit.
15. **Resource limits.** Set maximum ZIP bytes, uncompressed bytes, thread count, comment count, source-ID bytes, and validation-handle lifetime.

## Recommended implementation sequence

Each change should be independently reviewable and preserve the architecture boundary.

1. **Freeze the backup boundary.** Treat `src/core/backup`, `src/core/ports/backup-import.ts`, `src/runtime-bun/backup`, backup routes/CLI, and backup tests as out of scope. No generic-import types or branches enter them.
2. **Clean-cutover the legacy import contract.** Replace `LegacyPostInput`, `ImportThreadInput`, and `ImportThreadResult`; remove the direct `/api/admin/thread/import` contract and `scripts/import-legacy.ts`; delete legacy compatibility tests. Preserve no aliases or bypass route.
3. **Package contract and conformance fixtures.** Add import-owned pure v1 types, runtime validators, canonical serializers, stable diagnostics, and minimal valid/invalid fixtures. No ZIP or database code.
4. **Graph and semantic validator.** Move the existing two-pass source-ID idea behind duplicate, mapping, parent, same-thread, cycle, timestamp, moderation, count, and aggregate-plan checks.
5. **Offline ZIP tooling.** Add deterministic `validate.ts` and `package.ts`, archive hardening, checksum/count recomputation, and byte-for-byte deterministic packaging tests.
6. **Import plan/preview service.** Add Pomment-owned normalization and derivation with a target-configuration fingerprint and a preview result. No writes yet.
7. **Import receipt migration.** Add an import-specific completed-package receipt table and schema-version migration tests. Do not reuse backup session/batch tables.
8. **Transactional apply adapter.** Generate IDs, perform two-pass parent mapping, recompute aggregates, suppress creation side effects, insert the receipt, and prove rollback plus exact-digest replay in integration tests.
9. **Documented admin API/CLI boundary.** Add import-specific authenticated validate/preview/apply operations that consume the same uploaded digest. Keep backup endpoints unchanged and keep the coding-agent skill unable to call apply.
10. **Skill instructions and source guides.** Add `SKILL.md`, generated schemas, minimal examples, format-specific inspection guidance, and the mandatory reconciliation report contract.
11. **End-to-end smoke scenario.** Convert the former one-user legacy fixture through the skill path, validate/package it, obtain a preview, apply to an empty temporary database, verify replies/moderation/aggregates/private-field handling, and replay the same digest with no new rows.

Explicitly excluded from this sequence: changes to backup/restore, chat UI, visual review/relationship editing, Agent framework/runtime, Podman, Cloudflare Sandbox, background jobs, automatic deployment, and direct Agent-to-database access.
