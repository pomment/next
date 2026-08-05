# XML and HTML sources

Use this for WXR/WordPress XML, Disqus XML exports, or scraped HTML pages.

## XML

1. **Use a streaming XML parser** (SAX-style) so multi-GB exports do not load into memory and element order is preserved.
2. **Declare namespaces explicitly.** Match elements by namespace URI plus local name (`{http://wordpress.org/export/1.2/}comment`), never by bare tag prefix; prefixes are not stable across exports.
3. **NEVER use regex on nested XML.** Regex cannot handle nesting, entities, CDATA, or attribute order; a parser handles all of them.
4. **Count every record element** (comments, posts/pages, authors) as the parser encounters it, and reconcile read = emitted + rejected + unsupported.
5. **Report unrecognized elements/attributes** with their paths; anything unmapped is transformed under a documented rule or counted as unsupported.
6. Status fields (e.g. `approved`/`spam`/`trash`) map only to `visible`/`hidden`; spam/trash/pending have no v1 representation — count them as unsupported or excluded under a documented rule.

## HTML

1. **Use a real HTML parser**, not string splitting; HTML in the wild is malformed by spec-compliant rules.
2. **Distinguish text from markup explicitly**: decide and document whether comment bodies are emitted as plain text (markup stripped) or preserved as HTML source in `originalContent`. Attachments and embedded media are binary content and unsupported in v1 — count them.
3. **Preserve source element identifiers** (comment `id` attributes, permalinks, anchors) as the basis for namespaced `sourceId` values.
4. **Page mapping comes from structure** (which page/document the comment node belongs to), not per-record guessing; ambiguous mapping is a stop-and-report error.
5. Inventory every page/file parsed and report unreadable or unrecognized documents.
