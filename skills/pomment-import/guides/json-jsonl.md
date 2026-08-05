# JSON and JSONL sources

Use this for exports that are one JSON document (arrays or nested objects) or newline-delimited JSON.

## JSON documents

1. **Validate the root shape with a program first**: object vs array, which key holds the comment list, which key holds pages/posts. Do not assume from a glance at the first records.
2. **Count programmatically.** Count the top-level comment array length (and any nested reply arrays) with code before converting; reconcile read = emitted + rejected + unsupported at the end.
3. **Stream large arrays** where practical (a streaming JSON parser) instead of loading a multi-hundred-MB file into memory.
4. **Report unrecognized fields** on every record shape you encounter; a field you did not map is either transformed under a documented rule or counted as unsupported.

## JSONL files

1. **Stream line by line.** Never split the whole file in memory; process one line at a time.
2. **Retain line numbers** so every diagnostic can point at the exact offending line.
3. **Reject malformed lines individually** — log line number and error, count as rejected, and stop if the malformed rate indicates you misidentified the format.
4. **Count every input line**, including blank ones; blank lines are anomalies to report, not to skip silently.

## Both

- Namespace source IDs that could collide (e.g. `wordpress:site-1:comment:42`); comment source IDs must be unique across the whole package.
- Verify the actual record count against any count declared inside the export; a mismatch is a stop-and-report error.
- Sample enough records (different pages, depths, moderation states) to infer the shape, then convert all records with the same code path — never record-by-record judgment.
