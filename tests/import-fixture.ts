import {
  compareImportComments,
  compareImportThreads,
  computeImportPackageDigest,
  importSha256Hex,
  POMMENT_IMPORT_FORMAT,
  POMMENT_IMPORT_VERSION,
  type PommentImportCommentV1,
  type PommentImportManifestV1,
  type PommentImportThreadV1,
  serializeImportCommentV1,
  serializeImportManifestV1,
} from '../src/core';

const encoder = new TextEncoder();

export function sampleThreads(): PommentImportThreadV1[] {
  return [
    {
      sourceId: 'foreign:page:about',
      slug: 'about',
      url: 'https://blog.example.com/about',
      title: 'About',
      locked: false,
    },
    {
      sourceId: 'foreign:page:hello',
      slug: 'hello-world',
      url: 'https://blog.example.com/hello-world',
      title: 'Hello World',
      locked: true,
    },
  ];
}

export function sampleComments(): PommentImportCommentV1[] {
  return [
    {
      sourceId: 'foreign:comment:10',
      threadSourceId: 'foreign:page:about',
      parentSourceId: null,
      author: { kind: 'commenter', name: 'Alice', email: 'alice@example.com', website: 'https://alice.example.com' },
      content: 'first comment',
      originalContent: null,
      moderation: 'visible',
      createdAt: 1_700_000_000_000,
      updatedAt: null,
    },
    {
      sourceId: 'foreign:comment:11',
      threadSourceId: 'foreign:page:about',
      parentSourceId: 'foreign:comment:10',
      author: { kind: 'commenter', name: 'Bob', email: 'bob@example.com', website: 'ftp://bob.example.com' },
      content: 'reply to first',
      originalContent: 'reply to first (before edit)',
      moderation: 'visible',
      createdAt: 1_700_000_100_000,
      updatedAt: 1_700_000_200_000,
    },
    {
      sourceId: 'foreign:comment:20',
      threadSourceId: 'foreign:page:hello',
      parentSourceId: null,
      author: { kind: 'commenter', name: '匿名用户', email: '', website: null },
      content: 'hidden comment',
      originalContent: null,
      moderation: 'hidden',
      createdAt: 1_700_000_050_000,
      updatedAt: null,
    },
  ];
}

export interface BuiltPackage {
  manifest: PommentImportManifestV1;
  comments: PommentImportCommentV1[];
  manifestBytes: Uint8Array;
  commentsBytes: Uint8Array;
}

export async function buildPackage(options: {
  threads?: PommentImportThreadV1[];
  comments?: PommentImportCommentV1[];
  mutateManifest?: (manifest: PommentImportManifestV1) => void;
}): Promise<BuiltPackage> {
  const threads = [...(options.threads ?? sampleThreads())].sort(compareImportThreads);
  const comments = [...(options.comments ?? sampleComments())].sort(compareImportComments);
  const commentsText = comments.map((comment) => serializeImportCommentV1(comment)).join('\n') + '\n';
  const commentsBytes = encoder.encode(commentsText);

  const manifest: PommentImportManifestV1 = {
    format: POMMENT_IMPORT_FORMAT,
    version: POMMENT_IMPORT_VERSION,
    generator: { name: 'pomment-test', version: '0.0.0' },
    source: { format: 'test-source', commentCount: comments.length },
    counts: { threads: threads.length, comments: comments.length, unsupportedComments: 0, excludedComments: 0 },
    comments: { path: 'comments.jsonl', sha256: await importSha256Hex(commentsBytes) },
    threads,
  };
  options.mutateManifest?.(manifest);

  return {
    manifest,
    comments,
    manifestBytes: encoder.encode(`${serializeImportManifestV1(manifest)}\n`),
    commentsBytes,
  };
}

export async function packageDigestOf(files: {
  manifestBytes: Uint8Array;
  commentsBytes: Uint8Array;
}): Promise<string> {
  return computeImportPackageDigest(files.manifestBytes, files.commentsBytes);
}
