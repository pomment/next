// Vendored from src/core/import/v1.ts so the skill runs standalone; keep this file in sync.
import { isHttpUrl } from './website';

export const POMMENT_IMPORT_FORMAT = 'pomment-import' as const;
export const POMMENT_IMPORT_VERSION = 1 as const;
export const POMMENT_IMPORT_COMMENTS_PATH = 'comments.jsonl' as const;
export const POMMENT_IMPORT_MANIFEST_PATH = 'manifest.json' as const;

export const IMPORT_MAX_RECORD_BYTES = 1024 * 1024;
export const IMPORT_MAX_MANIFEST_BYTES = 64 * 1024 * 1024;
export const IMPORT_MAX_SOURCE_ID_BYTES = 512;
export const IMPORT_MAX_THREADS = 100_000;
export const IMPORT_MAX_COMMENTS = 1_000_000;
export const IMPORT_MAX_TIMESTAMP = 8_640_000_000_000_000;

const PACKAGE_DIGEST_PREFIX = 'pomment-import-v1\n';

export interface PommentImportManifestV1 {
  format: typeof POMMENT_IMPORT_FORMAT;
  version: typeof POMMENT_IMPORT_VERSION;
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
    unsupportedComments: number;
    excludedComments: number;
  };
  comments: {
    path: typeof POMMENT_IMPORT_COMMENTS_PATH;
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

export type PommentImportAuthorKindV1 = 'commenter';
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

export type ImportDiagnosticFile =
  | 'archive'
  | typeof POMMENT_IMPORT_MANIFEST_PATH
  | typeof POMMENT_IMPORT_COMMENTS_PATH;

export interface ImportDiagnostic {
  code: string;
  file: ImportDiagnosticFile;
  line?: number;
  path?: string;
  sourceIds?: string[];
  message: string;
}

export class ImportValidationError extends Error {
  constructor(public readonly diagnostics: ImportDiagnostic[]) {
    super(diagnostics.map((diagnostic) => formatImportDiagnostic(diagnostic)).join('\n'));
    this.name = 'ImportValidationError';
  }
}

export function formatImportDiagnostic(diagnostic: ImportDiagnostic): string {
  const location = [diagnostic.file, diagnostic.line, diagnostic.path].filter((part) => part !== undefined).join(':');
  return `[${diagnostic.code}] ${location} ${diagnostic.message}`;
}

export interface ValidatedImportPackage {
  manifest: PommentImportManifestV1;
  comments: PommentImportCommentV1[];
  manifestBytes: Uint8Array;
  commentsBytes: Uint8Array;
  packageDigest: string;
}

const textEncoder = new TextEncoder();

export function compareUtf8(a: string, b: string): number {
  const aBytes = textEncoder.encode(a);
  const bBytes = textEncoder.encode(b);
  const shared = Math.min(aBytes.length, bBytes.length);
  for (let index = 0; index < shared; index++) {
    if (aBytes[index] !== bBytes[index]) {
      return aBytes[index] - bBytes[index];
    }
  }
  return aBytes.length - bBytes.length;
}

export function compareImportThreads(a: PommentImportThreadV1, b: PommentImportThreadV1): number {
  return compareUtf8(a.sourceId, b.sourceId);
}

export function compareImportComments(a: PommentImportCommentV1, b: PommentImportCommentV1): number {
  const byThread = compareUtf8(a.threadSourceId, b.threadSourceId);
  if (byThread !== 0) {
    return byThread;
  }
  if (a.createdAt !== b.createdAt) {
    return a.createdAt - b.createdAt;
  }
  return compareUtf8(a.sourceId, b.sourceId);
}

export function serializeImportManifestV1(manifest: PommentImportManifestV1): string {
  return JSON.stringify({
    format: manifest.format,
    version: manifest.version,
    generator: { name: manifest.generator.name, version: manifest.generator.version },
    source: { format: manifest.source.format, commentCount: manifest.source.commentCount },
    counts: {
      threads: manifest.counts.threads,
      comments: manifest.counts.comments,
      unsupportedComments: manifest.counts.unsupportedComments,
      excludedComments: manifest.counts.excludedComments,
    },
    comments: { path: manifest.comments.path, sha256: manifest.comments.sha256 },
    threads: manifest.threads.map((thread) => ({
      sourceId: thread.sourceId,
      slug: thread.slug,
      url: thread.url,
      title: thread.title,
      locked: thread.locked,
    })),
  });
}

export function serializeImportCommentV1(comment: PommentImportCommentV1): string {
  return JSON.stringify({
    sourceId: comment.sourceId,
    threadSourceId: comment.threadSourceId,
    parentSourceId: comment.parentSourceId,
    author: {
      kind: comment.author.kind,
      name: comment.author.name,
      email: comment.author.email,
      website: comment.author.website,
    },
    content: comment.content,
    originalContent: comment.originalContent,
    moderation: comment.moderation,
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt,
  });
}

export async function importSha256Hex(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes.slice());
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export async function computeImportPackageDigest(
  manifestBytes: Uint8Array,
  commentsBytes: Uint8Array,
): Promise<string> {
  const prefix = textEncoder.encode(PACKAGE_DIGEST_PREFIX);
  const payload = new Uint8Array(prefix.length + manifestBytes.length + commentsBytes.length);
  payload.set(prefix, 0);
  payload.set(manifestBytes, prefix.length);
  payload.set(commentsBytes, prefix.length + manifestBytes.length);
  return importSha256Hex(payload);
}

class DiagnosticSink {
  readonly diagnostics: ImportDiagnostic[] = [];

  add(
    code: string,
    file: ImportDiagnosticFile,
    message: string,
    extra: { line?: number; path?: string; sourceIds?: string[] } = {},
  ): void {
    this.diagnostics.push({ code, file, message, ...extra });
  }

  throwIfAny(): void {
    if (this.diagnostics.length > 0) {
      throw new ImportValidationError(this.diagnostics);
    }
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function exactKeys(
  value: unknown,
  keys: readonly string[],
  sink: DiagnosticSink,
  file: ImportDiagnosticFile,
  path: string,
  line?: number,
): Record<string, unknown> | null {
  if (!isPlainObject(value)) {
    sink.add('schema.type', file, `${path} must be an object`, { path, line });
    return null;
  }
  const missing = keys.filter((key) => !(key in value));
  const extra = Object.keys(value).filter((key) => !keys.includes(key));
  if (missing.length > 0 || extra.length > 0) {
    const parts: string[] = [];
    if (missing.length > 0) {
      parts.push(`missing keys: ${missing.join(', ')}`);
    }
    if (extra.length > 0) {
      parts.push(`unknown keys: ${extra.join(', ')}`);
    }
    sink.add('schema.keys', file, `${path} has ${parts.join('; ')}`, { path, line });
    return null;
  }
  return value;
}

function stringField(
  object: Record<string, unknown>,
  key: string,
  sink: DiagnosticSink,
  file: ImportDiagnosticFile,
  path: string,
  line?: number,
): string | null {
  const value = object[key];
  if (typeof value !== 'string') {
    sink.add('schema.type', file, `${path}.${key} must be a string`, { path: `${path}.${key}`, line });
    return null;
  }
  return value;
}

function nonEmptyStringField(
  object: Record<string, unknown>,
  key: string,
  sink: DiagnosticSink,
  file: ImportDiagnosticFile,
  path: string,
  line?: number,
): string | null {
  const value = stringField(object, key, sink, file, path, line);
  if (value !== null && value.length === 0) {
    sink.add('schema.empty-string', file, `${path}.${key} must not be empty`, { path: `${path}.${key}`, line });
    return null;
  }
  return value;
}

function sourceIdField(
  object: Record<string, unknown>,
  key: string,
  sink: DiagnosticSink,
  file: ImportDiagnosticFile,
  path: string,
  line?: number,
): string | null {
  const value = nonEmptyStringField(object, key, sink, file, path, line);
  if (value !== null && textEncoder.encode(value).length > IMPORT_MAX_SOURCE_ID_BYTES) {
    sink.add('schema.source-id', file, `${path}.${key} exceeds ${IMPORT_MAX_SOURCE_ID_BYTES} bytes`, {
      path: `${path}.${key}`,
      line,
    });
    return null;
  }
  return value;
}

function countField(
  object: Record<string, unknown>,
  key: string,
  sink: DiagnosticSink,
  file: ImportDiagnosticFile,
  path: string,
): number | null {
  const value = object[key];
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    sink.add('schema.count', file, `${path}.${key} must be a non-negative safe integer`, { path: `${path}.${key}` });
    return null;
  }
  return value;
}

function timestampField(
  value: unknown,
  sink: DiagnosticSink,
  file: ImportDiagnosticFile,
  path: string,
  line?: number,
): number | null {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0 || value > IMPORT_MAX_TIMESTAMP) {
    sink.add('schema.timestamp', file, `${path} must be an integer in 0..${IMPORT_MAX_TIMESTAMP}`, { path, line });
    return null;
  }
  return value;
}

const generatorKeys = ['name', 'version'] as const;
const sourceKeys = ['format', 'commentCount'] as const;
const countsKeys = ['threads', 'comments', 'unsupportedComments', 'excludedComments'] as const;
const commentsFileKeys = ['path', 'sha256'] as const;
const manifestKeys = ['format', 'version', 'generator', 'source', 'counts', 'comments', 'threads'] as const;
const threadKeys = ['sourceId', 'slug', 'url', 'title', 'locked'] as const;
const authorKeys = ['kind', 'name', 'email', 'website'] as const;
const commentKeys = [
  'sourceId',
  'threadSourceId',
  'parentSourceId',
  'author',
  'content',
  'originalContent',
  'moderation',
  'createdAt',
  'updatedAt',
] as const;

const SHA256_HEX_PATTERN = /^[0-9a-f]{64}$/;

function validateManifestValue(
  value: unknown,
  sink: DiagnosticSink,
  file: ImportDiagnosticFile,
): PommentImportManifestV1 | null {
  const manifest = exactKeys(value, manifestKeys, sink, file, 'manifest');
  if (!manifest) {
    return null;
  }

  let ok = true;
  if (manifest.format !== POMMENT_IMPORT_FORMAT) {
    sink.add('schema.format', file, `format must be exactly "${POMMENT_IMPORT_FORMAT}"`, { path: 'format' });
    ok = false;
  }
  if (manifest.version !== POMMENT_IMPORT_VERSION) {
    sink.add('schema.version', file, `version must be exactly ${POMMENT_IMPORT_VERSION}`, { path: 'version' });
    ok = false;
  }

  const generator = exactKeys(manifest.generator, generatorKeys, sink, file, 'generator');
  const generatorName = generator && nonEmptyStringField(generator, 'name', sink, file, 'generator');
  const generatorVersion = generator && nonEmptyStringField(generator, 'version', sink, file, 'generator');
  if (!generator || generatorName === null || generatorVersion === null) {
    ok = false;
  }

  const source = exactKeys(manifest.source, sourceKeys, sink, file, 'source');
  const sourceFormat = source && nonEmptyStringField(source, 'format', sink, file, 'source');
  const sourceCommentCount = source && countField(source, 'commentCount', sink, file, 'source');
  if (!source || sourceFormat === null || sourceCommentCount === null) {
    ok = false;
  }

  const counts = exactKeys(manifest.counts, countsKeys, sink, file, 'counts');
  const countThreads = counts && countField(counts, 'threads', sink, file, 'counts');
  const countComments = counts && countField(counts, 'comments', sink, file, 'counts');
  const countUnsupported = counts && countField(counts, 'unsupportedComments', sink, file, 'counts');
  const countExcluded = counts && countField(counts, 'excludedComments', sink, file, 'counts');
  if (
    !counts ||
    countThreads === null ||
    countComments === null ||
    countUnsupported === null ||
    countExcluded === null
  ) {
    ok = false;
  }

  const commentsFile = exactKeys(manifest.comments, commentsFileKeys, sink, file, 'comments');
  let commentsPath: typeof POMMENT_IMPORT_COMMENTS_PATH | null = null;
  let commentsSha256: string | null = null;
  if (commentsFile) {
    if (commentsFile.path !== POMMENT_IMPORT_COMMENTS_PATH) {
      sink.add('schema.format', file, `comments.path must be exactly "${POMMENT_IMPORT_COMMENTS_PATH}"`, {
        path: 'comments.path',
      });
      ok = false;
    } else {
      commentsPath = POMMENT_IMPORT_COMMENTS_PATH;
    }
    const sha256 = commentsFile.sha256;
    if (typeof sha256 !== 'string' || !SHA256_HEX_PATTERN.test(sha256)) {
      sink.add('schema.sha256', file, 'comments.sha256 must be 64 lowercase hex characters', {
        path: 'comments.sha256',
      });
      ok = false;
    } else {
      commentsSha256 = sha256;
    }
  } else {
    ok = false;
  }

  if (!Array.isArray(manifest.threads)) {
    sink.add('schema.type', file, 'threads must be an array', { path: 'threads' });
    ok = false;
  }

  if (!ok) {
    return null;
  }

  const threads: PommentImportThreadV1[] = [];
  let threadsOk = true;
  for (const [index, threadValue] of (manifest.threads as unknown[]).entries()) {
    const path = `threads[${index}]`;
    const thread = exactKeys(threadValue, threadKeys, sink, file, path);
    if (!thread) {
      threadsOk = false;
      continue;
    }
    const sourceId = sourceIdField(thread, 'sourceId', sink, file, path);
    const slug = nonEmptyStringField(thread, 'slug', sink, file, path);
    const url = stringField(thread, 'url', sink, file, path);
    const title = nonEmptyStringField(thread, 'title', sink, file, path);
    if (sourceId === null || slug === null || url === null || title === null) {
      threadsOk = false;
      continue;
    }
    if (url !== '' && !isHttpUrl(url)) {
      sink.add('schema.url', file, `${path}.url must be empty or an absolute http(s) URL`, { path: `${path}.url` });
      threadsOk = false;
      continue;
    }
    if (typeof thread.locked !== 'boolean') {
      sink.add('schema.type', file, `${path}.locked must be a boolean`, { path: `${path}.locked` });
      threadsOk = false;
      continue;
    }
    threads.push({ sourceId, slug, url, title, locked: thread.locked });
  }
  if (!threadsOk) {
    return null;
  }

  return {
    format: POMMENT_IMPORT_FORMAT,
    version: POMMENT_IMPORT_VERSION,
    generator: { name: generatorName as string, version: generatorVersion as string },
    source: { format: sourceFormat as string, commentCount: sourceCommentCount as number },
    counts: {
      threads: countThreads as number,
      comments: countComments as number,
      unsupportedComments: countUnsupported as number,
      excludedComments: countExcluded as number,
    },
    comments: { path: commentsPath as typeof POMMENT_IMPORT_COMMENTS_PATH, sha256: commentsSha256 as string },
    threads,
  };
}

function validateCommentValue(
  value: unknown,
  sink: DiagnosticSink,
  file: ImportDiagnosticFile,
  line?: number,
): PommentImportCommentV1 | null {
  const comment = exactKeys(value, commentKeys, sink, file, 'record', line);
  if (!comment) {
    return null;
  }

  const sourceId = sourceIdField(comment, 'sourceId', sink, file, 'record', line);
  const threadSourceId = sourceIdField(comment, 'threadSourceId', sink, file, 'record', line);
  let parentSourceId: string | null = null;
  let parentOk = true;
  if (comment.parentSourceId !== null) {
    parentSourceId = sourceIdField(comment, 'parentSourceId', sink, file, 'record', line);
    parentOk = parentSourceId !== null;
  }

  const author = exactKeys(comment.author, authorKeys, sink, file, 'author', line);
  let authorName: string | null = null;
  let authorEmail: string | null = null;
  let authorWebsite: string | null = null;
  let authorOk = author !== null;
  if (author) {
    if (author.kind !== 'commenter') {
      sink.add('schema.author-kind', file, 'author.kind must be exactly "commenter"', { path: 'author.kind', line });
      authorOk = false;
    }
    authorName = nonEmptyStringField(author, 'name', sink, file, 'author', line);
    authorEmail = stringField(author, 'email', sink, file, 'author', line);
    if (author.website !== null) {
      authorWebsite = stringField(author, 'website', sink, file, 'author', line);
      if (authorWebsite === null) {
        authorOk = false;
      }
    }
    if (authorName === null || authorEmail === null) {
      authorOk = false;
    }
  }

  const content = nonEmptyStringField(comment, 'content', sink, file, 'record', line);
  let originalContent: string | null = null;
  let originalOk = true;
  if (comment.originalContent !== null) {
    originalContent = stringField(comment, 'originalContent', sink, file, 'record', line);
    originalOk = originalContent !== null;
  }

  let moderation: PommentImportModerationV1 | null = null;
  if (comment.moderation === 'visible' || comment.moderation === 'hidden') {
    moderation = comment.moderation;
  } else {
    sink.add('schema.moderation', file, 'moderation must be exactly "visible" or "hidden"', {
      path: 'moderation',
      line,
    });
  }

  const createdAt = timestampField(comment.createdAt, sink, file, 'createdAt', line);
  let updatedAt: number | null = null;
  let updatedOk = true;
  if (comment.updatedAt !== null) {
    updatedAt = timestampField(comment.updatedAt, sink, file, 'updatedAt', line);
    updatedOk = updatedAt !== null;
    if (updatedOk && createdAt !== null && (updatedAt as number) < createdAt) {
      sink.add('schema.timestamp-order', file, 'updatedAt must be greater than or equal to createdAt', {
        path: 'updatedAt',
        line,
      });
      updatedOk = false;
    }
  }

  if (
    sourceId === null ||
    threadSourceId === null ||
    !parentOk ||
    !authorOk ||
    content === null ||
    !originalOk ||
    moderation === null ||
    createdAt === null ||
    !updatedOk
  ) {
    return null;
  }

  return {
    sourceId,
    threadSourceId,
    parentSourceId,
    author: {
      kind: 'commenter',
      name: authorName as string,
      email: authorEmail as string,
      website: authorWebsite,
    },
    content,
    originalContent,
    moderation,
    createdAt,
    updatedAt,
  };
}

export function validateImportManifestV1(value: unknown): PommentImportManifestV1 {
  const sink = new DiagnosticSink();
  const manifest = validateManifestValue(value, sink, POMMENT_IMPORT_MANIFEST_PATH);
  sink.throwIfAny();
  return manifest as PommentImportManifestV1;
}

export function validateImportCommentV1(value: unknown): PommentImportCommentV1 {
  const sink = new DiagnosticSink();
  const comment = validateCommentValue(value, sink, POMMENT_IMPORT_COMMENTS_PATH);
  sink.throwIfAny();
  return comment as PommentImportCommentV1;
}

function decodeLogicalFile(
  bytes: Uint8Array,
  file: ImportDiagnosticFile,
  maxBytes: number,
  sink: DiagnosticSink,
): string | null {
  if (bytes.length > maxBytes) {
    sink.add('file.too-large', file, `${file} exceeds ${maxBytes} bytes`);
    return null;
  }
  if (bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    sink.add('file.bom', file, `${file} must be UTF-8 without a BOM`);
    return null;
  }
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    sink.add('file.utf8', file, `${file} must be valid UTF-8`);
    return null;
  }
  if (!text.endsWith('\n')) {
    sink.add('file.final-lf', file, `${file} must end with exactly one LF`);
    return null;
  }
  return text;
}

interface ParsedCommentLine {
  comment: PommentImportCommentV1;
  line: number;
  raw: string;
}

export async function validateImportPackageV1(files: {
  manifestBytes: Uint8Array;
  commentsBytes: Uint8Array;
}): Promise<ValidatedImportPackage> {
  const { manifestBytes, commentsBytes } = files;
  const sink = new DiagnosticSink();

  const manifestText = decodeLogicalFile(manifestBytes, POMMENT_IMPORT_MANIFEST_PATH, IMPORT_MAX_MANIFEST_BYTES, sink);
  sink.throwIfAny();

  let manifestValue: unknown = null;
  try {
    manifestValue = JSON.parse((manifestText as string).slice(0, -1));
  } catch {
    sink.add('json.parse', POMMENT_IMPORT_MANIFEST_PATH, 'manifest.json is not valid JSON');
  }
  sink.throwIfAny();

  const manifest = validateManifestValue(manifestValue, sink, POMMENT_IMPORT_MANIFEST_PATH);
  sink.throwIfAny();
  const validManifest = manifest as PommentImportManifestV1;

  const commentsText = decodeLogicalFile(commentsBytes, POMMENT_IMPORT_COMMENTS_PATH, Number.MAX_SAFE_INTEGER, sink);
  const parsed: ParsedCommentLine[] = [];
  if (commentsText !== null) {
    const body = commentsText.slice(0, -1);
    const rawLines = body === '' ? [] : body.split('\n');
    for (const [index, raw] of rawLines.entries()) {
      const line = index + 1;
      if (raw.length === 0) {
        sink.add('json.parse', POMMENT_IMPORT_COMMENTS_PATH, 'empty lines are not allowed', { line });
        continue;
      }
      if (textEncoder.encode(raw).length > IMPORT_MAX_RECORD_BYTES) {
        sink.add('limit.record', POMMENT_IMPORT_COMMENTS_PATH, `record exceeds ${IMPORT_MAX_RECORD_BYTES} bytes`, {
          line,
        });
        continue;
      }
      let value: unknown;
      try {
        value = JSON.parse(raw);
      } catch {
        sink.add('json.parse', POMMENT_IMPORT_COMMENTS_PATH, 'line is not valid JSON', { line });
        continue;
      }
      const comment = validateCommentValue(value, sink, POMMENT_IMPORT_COMMENTS_PATH, line);
      if (comment) {
        parsed.push({ comment, line, raw });
      }
    }
    if (rawLines.length > IMPORT_MAX_COMMENTS) {
      sink.add('limit.comments', POMMENT_IMPORT_COMMENTS_PATH, `comment count exceeds ${IMPORT_MAX_COMMENTS}`);
    }
  }
  sink.throwIfAny();

  validateRelationships(validManifest, parsed, sink);
  await validateCountsAndChecksum(validManifest, commentsBytes, parsed.length, sink);
  validateCanonicalForm(validManifest, parsed, (manifestText as string).slice(0, -1), sink);
  sink.throwIfAny();

  const packageDigest = await computeImportPackageDigest(manifestBytes, commentsBytes);
  return {
    manifest: validManifest,
    comments: parsed.map((entry) => entry.comment),
    manifestBytes,
    commentsBytes,
    packageDigest,
  };
}

async function validateCountsAndChecksum(
  manifest: PommentImportManifestV1,
  commentsBytes: Uint8Array,
  actualComments: number,
  sink: DiagnosticSink,
): Promise<void> {
  const file = POMMENT_IMPORT_MANIFEST_PATH;
  if (manifest.counts.threads !== manifest.threads.length) {
    sink.add(
      'counts.threads',
      file,
      `counts.threads is ${manifest.counts.threads} but threads has ${manifest.threads.length} entries`,
      { path: 'counts.threads' },
    );
  }
  if (manifest.counts.comments !== actualComments) {
    sink.add(
      'counts.comments',
      file,
      `counts.comments is ${manifest.counts.comments} but comments.jsonl has ${actualComments} records`,
      { path: 'counts.comments' },
    );
  }
  if (manifest.counts.unsupportedComments !== 0) {
    sink.add('counts.unsupported', file, 'unsupportedComments must be zero for an importable package', {
      path: 'counts.unsupportedComments',
    });
  }
  if (manifest.counts.excludedComments !== 0) {
    sink.add('counts.excluded', file, 'excludedComments must be zero for an importable package', {
      path: 'counts.excludedComments',
    });
  }
  const expectedSource =
    manifest.counts.comments + manifest.counts.unsupportedComments + manifest.counts.excludedComments;
  if (manifest.source.commentCount !== expectedSource) {
    sink.add(
      'counts.source-total',
      file,
      `source.commentCount is ${manifest.source.commentCount} but must equal comments + unsupported + excluded (${expectedSource})`,
      { path: 'source.commentCount' },
    );
  }
  const actualSha256 = await importSha256Hex(commentsBytes);
  if (actualSha256 !== manifest.comments.sha256) {
    sink.add('counts.sha256', file, 'comments.sha256 does not match the actual comments.jsonl SHA-256', {
      path: 'comments.sha256',
    });
  }
}

function validateRelationships(
  manifest: PommentImportManifestV1,
  parsed: ParsedCommentLine[],
  sink: DiagnosticSink,
): void {
  if (manifest.threads.length > IMPORT_MAX_THREADS) {
    sink.add('limit.threads', POMMENT_IMPORT_MANIFEST_PATH, `thread count exceeds ${IMPORT_MAX_THREADS}`);
  }

  const threadIds = new Set<string>();
  const slugs = new Set<string>();
  for (const thread of manifest.threads) {
    if (threadIds.has(thread.sourceId)) {
      sink.add(
        'graph.duplicate-thread-source-id',
        POMMENT_IMPORT_MANIFEST_PATH,
        `duplicate thread sourceId "${thread.sourceId}"`,
        { sourceIds: [thread.sourceId] },
      );
    } else {
      threadIds.add(thread.sourceId);
    }
    if (slugs.has(thread.slug)) {
      sink.add('graph.duplicate-slug', POMMENT_IMPORT_MANIFEST_PATH, `duplicate thread slug "${thread.slug}"`, {
        sourceIds: [thread.sourceId],
      });
    } else {
      slugs.add(thread.slug);
    }
  }

  const commentById = new Map<string, ParsedCommentLine>();
  for (const entry of parsed) {
    if (commentById.has(entry.comment.sourceId)) {
      sink.add(
        'graph.duplicate-comment-source-id',
        POMMENT_IMPORT_COMMENTS_PATH,
        `duplicate comment sourceId "${entry.comment.sourceId}"`,
        { line: entry.line, sourceIds: [entry.comment.sourceId] },
      );
      continue;
    }
    commentById.set(entry.comment.sourceId, entry);
  }

  for (const entry of parsed) {
    const { comment, line } = entry;
    if (!threadIds.has(comment.threadSourceId)) {
      sink.add(
        'graph.unknown-thread',
        POMMENT_IMPORT_COMMENTS_PATH,
        `threadSourceId "${comment.threadSourceId}" does not match any manifest thread`,
        { line, sourceIds: [comment.sourceId, comment.threadSourceId] },
      );
    }
    if (comment.parentSourceId === null) {
      continue;
    }
    if (comment.parentSourceId === comment.sourceId) {
      sink.add('graph.self-parent', POMMENT_IMPORT_COMMENTS_PATH, 'a comment cannot parent itself', {
        line,
        sourceIds: [comment.sourceId],
      });
      continue;
    }
    const parent = commentById.get(comment.parentSourceId);
    if (!parent) {
      sink.add(
        'graph.unknown-parent',
        POMMENT_IMPORT_COMMENTS_PATH,
        `parentSourceId "${comment.parentSourceId}" does not match any comment`,
        { line, sourceIds: [comment.sourceId, comment.parentSourceId] },
      );
      continue;
    }
    if (parent.comment.threadSourceId !== comment.threadSourceId) {
      sink.add(
        'graph.cross-thread-parent',
        POMMENT_IMPORT_COMMENTS_PATH,
        'parent and child must belong to the same thread',
        { line, sourceIds: [comment.sourceId, comment.parentSourceId] },
      );
    }
  }

  detectParentCycles(parsed, commentById, sink);
}

function detectParentCycles(
  parsed: ParsedCommentLine[],
  commentById: Map<string, ParsedCommentLine>,
  sink: DiagnosticSink,
): void {
  const state = new Map<string, 1 | 2>();
  for (const start of parsed) {
    if (start.comment.parentSourceId === null || state.has(start.comment.sourceId)) {
      continue;
    }
    const path: ParsedCommentLine[] = [];
    let current: ParsedCommentLine | undefined = start;
    while (current) {
      const { comment } = current;
      if (comment.parentSourceId === null || comment.parentSourceId === comment.sourceId) {
        break;
      }
      const marker = state.get(comment.sourceId);
      if (marker === 2) {
        break;
      }
      if (marker === 1) {
        const cycleStart = path.findIndex((entry) => entry.comment.sourceId === comment.sourceId);
        const cycleIds = path.slice(cycleStart).map((entry) => entry.comment.sourceId);
        cycleIds.push(comment.sourceId);
        sink.add('graph.cycle', POMMENT_IMPORT_COMMENTS_PATH, `parent cycle detected: ${cycleIds.join(' -> ')}`, {
          line: current.line,
          sourceIds: cycleIds,
        });
        break;
      }
      state.set(comment.sourceId, 1);
      path.push(current);
      current = commentById.get(comment.parentSourceId);
    }
    for (const entry of path) {
      state.set(entry.comment.sourceId, 2);
    }
  }
}

function validateCanonicalForm(
  manifest: PommentImportManifestV1,
  parsed: ParsedCommentLine[],
  manifestBody: string,
  sink: DiagnosticSink,
): void {
  if (serializeImportManifestV1(manifest) !== manifestBody) {
    sink.add('canonical.manifest', POMMENT_IMPORT_MANIFEST_PATH, 'manifest.json is not in canonical form');
  }
  for (let index = 1; index < manifest.threads.length; index++) {
    if (compareImportThreads(manifest.threads[index - 1], manifest.threads[index]) >= 0) {
      sink.add(
        'canonical.thread-order',
        POMMENT_IMPORT_MANIFEST_PATH,
        'threads must be sorted by UTF-8 bytes of sourceId',
        { path: `threads[${index}]` },
      );
      break;
    }
  }

  for (const [index, entry] of parsed.entries()) {
    if (entry.raw !== serializeImportCommentV1(entry.comment)) {
      sink.add('canonical.comment-line', POMMENT_IMPORT_COMMENTS_PATH, 'record is not in canonical form', {
        line: entry.line,
        sourceIds: [entry.comment.sourceId],
      });
    }
    if (index > 0 && compareImportComments(parsed[index - 1].comment, entry.comment) >= 0) {
      sink.add(
        'canonical.comment-order',
        POMMENT_IMPORT_COMMENTS_PATH,
        'comments must be sorted by threadSourceId, createdAt, then sourceId',
        { line: entry.line, sourceIds: [entry.comment.sourceId] },
      );
    }
  }
}
