# Markdown, plain-text, and directory sources

Use this for comment exports stored as markdown files, plain text, or loose directories of mixed files (static-site comment archives, email exports, flat-file CMS data).

## Markdown / plain text

1. **Require explicit rules before converting**: what delimits one comment (heading, separator line, frontmatter block), how a file maps to a page/thread, where author and timestamp come from (frontmatter, filename, directory name). Write these rules down and get human approval for anything not mechanically determined.
2. **Never infer relationships record-by-record.** Parent/reply structure must come from an explicit mechanism (nesting convention, explicit IDs); if none exists, every comment is a root or the source is not convertible — report it.
3. **Timestamps need a declared format and time zone**; filenames like `2023-01-05-notes.md` without a stated zone are ambiguous — stop and report.
4. Frontmatter fields you do not map are reported as unrecognized; tags, reactions, or custom metadata have no v1 representation and must be counted as unsupported, not dropped.

## Directories

1. **Inventory every file first**: recursive listing in stable relative-path order (sort by UTF-8 path bytes), recording each path and SHA-256.
2. **Report unreadable, duplicate-content, and unrecognized-extension files** explicitly; nothing is silently skipped.
3. Group files into pages/threads by the documented rule (directory = page, filename slug, index file), then verify every file landed in exactly one group; leftovers are an error.
4. Count every input record across all files and reconcile read = emitted + rejected + unsupported in the final report.
5. Binary files (images, attachments) are unsupported in v1: count and list them, do not embed them.
