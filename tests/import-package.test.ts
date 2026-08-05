import { describe, expect, test } from 'bun:test';
import {
  ImportValidationError,
  importSha256Hex,
  serializeImportCommentV1,
  serializeImportManifestV1,
  validateImportPackageV1,
  type PommentImportCommentV1,
} from '../src/core';
import { buildPackage, sampleComments, sampleThreads } from './import-fixture';

const encoder = new TextEncoder();

async function diagnosticsOf(files: { manifestBytes: Uint8Array; commentsBytes: Uint8Array }): Promise<string[]> {
  try {
    await validateImportPackageV1(files);
  } catch (error) {
    expect(error).toBeInstanceOf(ImportValidationError);
    return (error as ImportValidationError).diagnostics.map((diagnostic) => diagnostic.code);
  }
  throw new Error('expected validation to fail');
}

async function expectDiagnostic(
  files: { manifestBytes: Uint8Array; commentsBytes: Uint8Array },
  code: string,
): Promise<void> {
  const codes = await diagnosticsOf(files);
  expect(codes).toContain(code);
}

describe('validateImportPackageV1', () => {
  test('accepts a valid canonical package', async () => {
    const pkg = await buildPackage({});
    const validated = await validateImportPackageV1(pkg);
    expect(validated.packageDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(validated.comments).toHaveLength(3);
    expect(validated.manifest.threads).toHaveLength(2);
  });

  test('digest is stable and content-sensitive', async () => {
    const first = await validateImportPackageV1(await buildPackage({}));
    const second = await validateImportPackageV1(await buildPackage({}));
    expect(second.packageDigest).toBe(first.packageDigest);

    const changed = await buildPackage({
      comments: sampleComments().map((comment) =>
        comment.sourceId === 'foreign:comment:10' ? { ...comment, content: 'edited' } : comment,
      ),
    });
    const third = await validateImportPackageV1(changed);
    expect(third.packageDigest).not.toBe(first.packageDigest);
  });

  test('rejects unknown manifest keys', async () => {
    const pkg = await buildPackage({});
    const raw = JSON.parse(new TextDecoder().decode(pkg.manifestBytes)) as Record<string, unknown>;
    raw.smuggled = true;
    await expectDiagnostic(
      { manifestBytes: encoder.encode(`${JSON.stringify(raw)}\n`), commentsBytes: pkg.commentsBytes },
      'schema.keys',
    );
  });

  test('rejects smuggled comment fields such as id and editKey', async () => {
    const pkg = await buildPackage({});
    const lines = new TextDecoder().decode(pkg.commentsBytes).split('\n');
    const record = JSON.parse(lines[0]) as Record<string, unknown>;
    record.id = 42;
    record.editKey = 'stolen';
    lines[0] = JSON.stringify(record);
    await expectDiagnostic(
      { manifestBytes: pkg.manifestBytes, commentsBytes: encoder.encode(lines.join('\n')) },
      'schema.keys',
    );
  });

  test('rejects wrong format and version', async () => {
    const badFormat = await buildPackage({
      mutateManifest: (m) => {
        // mutateManifest intentionally writes invalid literal values to test rejection
        const mutable: { format: string; version: number } = m;
        mutable.format = 'other';
      },
    });
    await expectDiagnostic(badFormat, 'schema.format');

    const badVersion = await buildPackage({
      mutateManifest: (m) => {
        const mutable: { format: string; version: number } = m;
        mutable.version = 2;
      },
    });
    await expectDiagnostic(badVersion, 'schema.version');
  });

  test('rejects duplicate thread source IDs and slugs', async () => {
    const threads = sampleThreads();
    const dupId = await buildPackage({ threads: [threads[0], threads[0]] });
    await expectDiagnostic(dupId, 'graph.duplicate-thread-source-id');

    const dupSlug = await buildPackage({ threads: [threads[0], { ...threads[1], slug: threads[0].slug }] });
    await expectDiagnostic(dupSlug, 'graph.duplicate-slug');
  });

  test('rejects duplicate comment source IDs', async () => {
    const comments = sampleComments();
    const pkg = await buildPackage({ comments: [comments[0], comments[0]] });
    await expectDiagnostic(pkg, 'graph.duplicate-comment-source-id');
  });

  test('rejects unknown thread and parent references', async () => {
    const comments = sampleComments();
    const unknownThread = await buildPackage({
      comments: comments.map((c) => (c.sourceId === 'foreign:comment:10' ? { ...c, threadSourceId: 'nope' } : c)),
    });
    await expectDiagnostic(unknownThread, 'graph.unknown-thread');

    const unknownParent = await buildPackage({
      comments: comments.map((c) => (c.sourceId === 'foreign:comment:11' ? { ...c, parentSourceId: 'ghost' } : c)),
    });
    await expectDiagnostic(unknownParent, 'graph.unknown-parent');
  });

  test('rejects self-parents and cross-thread parents', async () => {
    const comments = sampleComments();
    const selfParent = await buildPackage({
      comments: comments.map((c) => (c.sourceId === 'foreign:comment:10' ? { ...c, parentSourceId: c.sourceId } : c)),
    });
    await expectDiagnostic(selfParent, 'graph.self-parent');

    const crossThread = await buildPackage({
      comments: comments.map((c) =>
        c.sourceId === 'foreign:comment:20' ? { ...c, parentSourceId: 'foreign:comment:10' } : c,
      ),
    });
    await expectDiagnostic(crossThread, 'graph.cross-thread-parent');
  });

  test('rejects parent cycles and reports the involved source IDs', async () => {
    const comments = sampleComments().map((c) => {
      if (c.sourceId === 'foreign:comment:10') {
        return { ...c, parentSourceId: 'foreign:comment:11' };
      }
      return c;
    });
    const pkg = await buildPackage({ comments });
    try {
      await validateImportPackageV1(pkg);
      throw new Error('expected failure');
    } catch (error) {
      expect(error).toBeInstanceOf(ImportValidationError);
      const cycle = (error as ImportValidationError).diagnostics.find((d) => d.code === 'graph.cycle');
      expect(cycle).toBeDefined();
      expect(cycle!.sourceIds).toContain('foreign:comment:10');
      expect(cycle!.sourceIds).toContain('foreign:comment:11');
    }
  });

  test('enforces declared counts and checksum', async () => {
    const badThreads = await buildPackage({ mutateManifest: (m) => void (m.counts.threads = 99) });
    await expectDiagnostic(badThreads, 'counts.threads');

    const badComments = await buildPackage({ mutateManifest: (m) => void (m.counts.comments = 99) });
    await expectDiagnostic(badComments, 'counts.comments');

    const badSource = await buildPackage({ mutateManifest: (m) => void (m.source.commentCount = 99) });
    await expectDiagnostic(badSource, 'counts.source-total');

    const badSha = await buildPackage({
      mutateManifest: (m) => void (m.comments.sha256 = '0'.repeat(64)),
    });
    await expectDiagnostic(badSha, 'counts.sha256');
  });

  test('rejects non-zero unsupported or excluded counts', async () => {
    const unsupported = await buildPackage({
      mutateManifest: (m) => {
        // deliberate invalid values to prove the ready-to-import gate
        const counts: { unsupportedComments: number; excludedComments: number } = m.counts;
        counts.unsupportedComments = 1;
        m.source.commentCount = m.counts.comments + 1;
      },
    });
    await expectDiagnostic(unsupported, 'counts.unsupported');

    const excluded = await buildPackage({
      mutateManifest: (m) => {
        const counts: { unsupportedComments: number; excludedComments: number } = m.counts;
        counts.excludedComments = 2;
        m.source.commentCount = m.counts.comments + 2;
      },
    });
    await expectDiagnostic(excluded, 'counts.excluded');
  });

  test('rejects non-canonical manifest bytes', async () => {
    const pkg = await buildPackage({});
    const pretty = `${JSON.stringify(JSON.parse(serializeImportManifestV1(pkg.manifest)), null, 2)}\n`;
    await expectDiagnostic(
      { manifestBytes: encoder.encode(pretty), commentsBytes: pkg.commentsBytes },
      'canonical.manifest',
    );
  });

  test('rejects non-canonical comment lines', async () => {
    const pkg = await buildPackage({});
    const comment = pkg.comments[0];
    const reordered = JSON.stringify({
      threadSourceId: comment.threadSourceId,
      sourceId: comment.sourceId,
      parentSourceId: comment.parentSourceId,
      author: comment.author,
      content: comment.content,
      originalContent: comment.originalContent,
      moderation: comment.moderation,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
    });
    const lines = pkg.comments.map((c) => serializeImportCommentV1(c));
    lines[0] = reordered;
    await expectDiagnostic(
      { manifestBytes: pkg.manifestBytes, commentsBytes: encoder.encode(`${lines.join('\n')}\n`) },
      'canonical.comment-line',
    );
  });

  test('rejects unsorted threads and comments', async () => {
    const threads = [...sampleThreads()].reverse();
    const unsortedThreads = await buildPackage({ mutateManifest: (m) => void (m.threads = threads) });
    await expectDiagnostic(unsortedThreads, 'canonical.thread-order');

    const reversed = [...sampleComments()].reverse();
    const commentsText = reversed.map((c) => serializeImportCommentV1(c)).join('\n') + '\n';
    const pkg = await buildPackage({});
    const manifest = structuredClone(pkg.manifest);
    manifest.comments.sha256 = await importSha256Hex(encoder.encode(commentsText));
    await expectDiagnostic(
      {
        manifestBytes: encoder.encode(`${serializeImportManifestV1(manifest)}\n`),
        commentsBytes: encoder.encode(commentsText),
      },
      'canonical.comment-order',
    );
  });

  test('rejects out-of-range and misordered timestamps', async () => {
    const comments = sampleComments();
    const negative = await buildPackage({
      comments: comments.map((c) => (c.sourceId === 'foreign:comment:10' ? { ...c, createdAt: -1 } : c)),
    });
    await expectDiagnostic(negative, 'schema.timestamp');

    const tooLarge = await buildPackage({
      comments: comments.map((c) =>
        c.sourceId === 'foreign:comment:10' ? { ...c, createdAt: 8_640_000_000_000_001 } : c,
      ),
    });
    await expectDiagnostic(tooLarge, 'schema.timestamp');

    const misordered = await buildPackage({
      comments: comments.map((c) => (c.sourceId === 'foreign:comment:11' ? { ...c, updatedAt: c.createdAt - 1 } : c)),
    });
    await expectDiagnostic(misordered, 'schema.timestamp-order');
  });

  test('rejects unknown moderation states and author kinds', async () => {
    const comments = sampleComments();
    const pending = comments.map((c) =>
      c.sourceId === 'foreign:comment:10' ? { ...c, moderation: 'pending' as 'visible' } : c,
    );
    await expectDiagnostic(await buildPackage({ comments: pending }), 'schema.moderation');

    const admin = comments.map((c) =>
      c.sourceId === 'foreign:comment:10' ? { ...c, author: { ...c.author, kind: 'administrator' as 'commenter' } } : c,
    );
    await expectDiagnostic(await buildPackage({ comments: admin }), 'schema.author-kind');
  });

  test('rejects BOM, missing final LF, invalid UTF-8, and empty lines', async () => {
    const pkg = await buildPackage({});

    const bom = new Uint8Array(pkg.manifestBytes.length + 3);
    bom.set([0xef, 0xbb, 0xbf]);
    bom.set(pkg.manifestBytes, 3);
    await expectDiagnostic({ manifestBytes: bom, commentsBytes: pkg.commentsBytes }, 'file.bom');

    const noLf = pkg.commentsBytes.slice(0, -1);
    await expectDiagnostic({ manifestBytes: pkg.manifestBytes, commentsBytes: noLf }, 'file.final-lf');

    const invalidUtf8 = new Uint8Array(pkg.commentsBytes);
    invalidUtf8[10] = 0xff;
    await expectDiagnostic({ manifestBytes: pkg.manifestBytes, commentsBytes: invalidUtf8 }, 'file.utf8');

    const withEmptyLine = encoder.encode(`\n${new TextDecoder().decode(pkg.commentsBytes)}`);
    await expectDiagnostic({ manifestBytes: pkg.manifestBytes, commentsBytes: withEmptyLine }, 'json.parse');
  });

  test('rejects empty names and non-http thread URLs, accepts empty email', async () => {
    const comments = sampleComments();
    const emptyName = comments.map((c) =>
      c.sourceId === 'foreign:comment:10' ? { ...c, author: { ...c.author, name: '' } } : c,
    );
    await expectDiagnostic(await buildPackage({ comments: emptyName }), 'schema.empty-string');

    const badUrl = await buildPackage({
      threads: sampleThreads().map((t) => (t.slug === 'about' ? { ...t, url: 'ftp://example.com' } : t)),
    });
    await expectDiagnostic(badUrl, 'schema.url');

    const emptyEmail = comments.map((c) =>
      c.sourceId === 'foreign:comment:10' ? { ...c, author: { ...c.author, email: '' } } : c,
    );
    const validated = await validateImportPackageV1(await buildPackage({ comments: emptyEmail }));
    expect(validated.comments.find((c) => c.sourceId === 'foreign:comment:10')!.author.email).toBe('');
  });

  test('collects multiple independent diagnostics', async () => {
    const comments: PommentImportCommentV1[] = sampleComments().map((c) => ({
      ...c,
      author: { ...c.author, name: '' },
    }));
    const pkg = await buildPackage({ comments });
    const codes = await diagnosticsOf(pkg);
    expect(codes.filter((code) => code === 'schema.empty-string').length).toBe(3);
  });
});
