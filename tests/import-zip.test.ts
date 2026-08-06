import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ImportValidationError, serializeImportCommentV1, validateImportPackageV1 } from '../src/core';
import {
  IMPORT_ZIP_MAX_ARCHIVE_BYTES,
  IMPORT_ZIP_MAX_UNCOMPRESSED_BYTES,
  readImportPackageZip,
  writeImportPackageZip,
} from '../src/runtime-bun/import-package/zip';
import { type BuiltPackage, buildPackage, packageDigestOf, sampleComments } from './import-fixture';

const encoder = new TextEncoder();
let cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths) {
    rmSync(path, { recursive: true, force: true });
  }
  cleanupPaths = [];
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pomment-import-zip-'));
  cleanupPaths.push(dir);
  return dir;
}

interface RawEntry {
  name: string;
  data: Uint8Array;
  flags?: number;
  method?: number;
  compressedSize?: number;
  uncompressedSize?: number;
  externalAttributes?: number;
}

function buildRawZip(entries: RawEntry[]): Uint8Array {
  const localParts: Uint8Array[] = [];
  const centralParts: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const nameBytes = encoder.encode(entry.name);
    const compressed = entry.compressedSize ?? entry.data.length;
    const uncompressed = entry.uncompressedSize ?? entry.data.length;
    const local = new Uint8Array(30 + nameBytes.length);
    const localView = new DataView(local.buffer);
    localView.setUint32(0, 0x04034b50, true);
    localView.setUint16(4, 20, true);
    localView.setUint16(6, entry.flags ?? 0, true);
    localView.setUint16(8, entry.method ?? 0, true);
    localView.setUint16(12, 0x21, true);
    localView.setUint32(18, compressed, true);
    localView.setUint32(22, uncompressed, true);
    localView.setUint16(26, nameBytes.length, true);
    local.set(nameBytes, 30);
    localParts.push(local, entry.data);
    const central = new Uint8Array(46 + nameBytes.length);
    const centralView = new DataView(central.buffer);
    centralView.setUint32(0, 0x02014b50, true);
    centralView.setUint16(4, 20, true);
    centralView.setUint16(6, 20, true);
    centralView.setUint16(8, entry.flags ?? 0, true);
    centralView.setUint16(10, entry.method ?? 0, true);
    centralView.setUint16(14, 0x21, true);
    centralView.setUint32(20, compressed, true);
    centralView.setUint32(24, uncompressed, true);
    centralView.setUint16(28, nameBytes.length, true);
    centralView.setUint32(38, entry.externalAttributes ?? 0, true);
    centralView.setUint32(42, offset, true);
    central.set(nameBytes, 46);
    centralParts.push(central);
    offset += local.length + entry.data.length;
  }
  const centralOffset = offset;
  const centralSize = centralParts.reduce((sum, part) => sum + part.length, 0);
  const eocd = new Uint8Array(22);
  const eocdView = new DataView(eocd.buffer);
  eocdView.setUint32(0, 0x06054b50, true);
  eocdView.setUint16(8, entries.length, true);
  eocdView.setUint16(10, entries.length, true);
  eocdView.setUint32(12, centralSize, true);
  eocdView.setUint32(16, centralOffset, true);
  const zip = new Uint8Array(centralOffset + centralSize + eocd.length);
  let at = 0;
  for (const part of [...localParts, ...centralParts, eocd]) {
    zip.set(part, at);
    at += part.length;
  }
  return zip;
}

function baseEntries(): RawEntry[] {
  return [
    { name: 'comments.jsonl', data: encoder.encode('comments') },
    { name: 'manifest.json', data: encoder.encode('manifest') },
  ];
}

async function expectReject(zip: Uint8Array, code: string): Promise<void> {
  try {
    await readImportPackageZip(zip);
  } catch (error) {
    if (!(error instanceof ImportValidationError)) {
      throw error;
    }
    expect(error.diagnostics.map((diagnostic) => diagnostic.code)).toContain(code);
    return;
  }
  throw new Error(`expected readImportPackageZip to reject with ${code}`);
}

describe('import package zip', () => {
  test('round-trips bytes exactly', async () => {
    const built = await buildPackage({});
    const zip = await writeImportPackageZip(built);
    const files = await readImportPackageZip(zip);
    expect(files.manifestBytes).toEqual(built.manifestBytes);
    expect(files.commentsBytes).toEqual(built.commentsBytes);
  });

  test('write is deterministic across runs', async () => {
    const built = await buildPackage({});
    const first = await writeImportPackageZip(built);
    const second = await writeImportPackageZip(built);
    expect(first).toEqual(second);
  });

  test('writes comments.jsonl before manifest.json', async () => {
    const built = await buildPackage({});
    const zip = await writeImportPackageZip(built);
    const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength);
    expect(view.getUint32(0, true)).toBe(0x04034b50);
    const nameLength = view.getUint16(26, true);
    expect(new TextDecoder().decode(zip.subarray(30, 30 + nameLength))).toBe('comments.jsonl');
  });

  test('rejects an extra entry', async () => {
    const zip = buildRawZip([...baseEntries(), { name: 'extra.txt', data: encoder.encode('x') }]);
    await expectReject(zip, 'archive.entry-set');
  });

  test('rejects a traversal entry name', async () => {
    const zip = buildRawZip([{ name: '../x', data: encoder.encode('x') }, ...baseEntries()]);
    await expectReject(zip, 'archive.entry-name');
  });

  test('rejects a backslash entry name', async () => {
    const zip = buildRawZip([{ name: 'a\\b', data: encoder.encode('x') }, ...baseEntries()]);
    await expectReject(zip, 'archive.entry-name');
  });

  test('rejects duplicate entries', async () => {
    const zip = buildRawZip([...baseEntries(), { name: 'manifest.json', data: encoder.encode('y') }]);
    await expectReject(zip, 'archive.duplicate-entry');
  });

  test('rejects encrypted entries', async () => {
    const entries = baseEntries();
    entries[0].flags = 0x1;
    await expectReject(buildRawZip(entries), 'archive.encrypted');
  });

  test('rejects data descriptors', async () => {
    const entries = baseEntries();
    entries[0].flags = 0x8;
    await expectReject(buildRawZip(entries), 'archive.structure');
  });

  test('rejects ZIP64 markers', async () => {
    const entries = baseEntries();
    entries[1].compressedSize = 0xffffffff;
    await expectReject(buildRawZip(entries), 'archive.zip64');
  });

  test('rejects a wrong entry set', async () => {
    const zip = buildRawZip([{ name: 'manifest.json', data: encoder.encode('manifest') }]);
    await expectReject(zip, 'archive.entry-set');
  });

  test('rejects declared compressed size above the limit', async () => {
    const entries = baseEntries();
    entries[0].compressedSize = IMPORT_ZIP_MAX_ARCHIVE_BYTES + 1;
    await expectReject(buildRawZip(entries), 'archive.size-limit');
  });

  test('rejects an archive whose total bytes exceed the limit', async () => {
    const oversized = new Uint8Array(IMPORT_ZIP_MAX_ARCHIVE_BYTES + 1);
    await expectReject(oversized, 'archive.size-limit');
  });

  test('rejects declared uncompressed size above the limit', async () => {
    const entries = baseEntries();
    entries[0].uncompressedSize = IMPORT_ZIP_MAX_UNCOMPRESSED_BYTES + 1;
    await expectReject(buildRawZip(entries), 'archive.size-limit');
  });

  test('rejects unsupported compression methods', async () => {
    const entries = baseEntries();
    entries[0].method = 99;
    await expectReject(buildRawZip(entries), 'archive.method');
  });

  test('rejects symlink entries', async () => {
    const entries = baseEntries();
    entries[0].externalAttributes = (0o120777 << 16) >>> 0;
    await expectReject(buildRawZip(entries), 'archive.entry-set');
  });

  test('rejects truncated archives', async () => {
    const built = await buildPackage({});
    const zip = await writeImportPackageZip(built);
    await expectReject(zip.subarray(0, zip.length - 10), 'archive.structure');
  });
});

const repoRoot = join(import.meta.dir, '..');
const validateTool = join('skills', 'pomment-import', 'tools', 'validate.ts');
const packageTool = join('skills', 'pomment-import', 'tools', 'package.ts');

function runTool(script: string, args: string[]): { exitCode: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(['bun', 'run', script, ...args], { cwd: repoRoot });
  return {
    exitCode: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function writeWorkingDir(dir: string, built: BuiltPackage): void {
  writeFileSync(join(dir, 'manifest.json'), built.manifestBytes);
  writeFileSync(join(dir, 'comments.jsonl'), built.commentsBytes);
}

describe('pomment-import skill tools', () => {
  test('validate.ts accepts a valid working directory', async () => {
    const dir = tempDir();
    const built = await buildPackage({});
    writeWorkingDir(dir, built);
    const reportPath = join(dir, 'report.json');
    const run = runTool(validateTool, [dir, '--report', reportPath]);
    expect(run.exitCode).toBe(0);
    const report = JSON.parse(run.stdout);
    expect(report.ok).toBe(true);
    expect(report.packageDigest).toBe(await packageDigestOf(built));
    expect(report.threads).toBe(2);
    expect(report.comments).toBe(3);
    expect(report.diagnostics).toEqual([]);
    expect(JSON.parse(readFileSync(reportPath, 'utf8')).ok).toBe(true);
  });

  test('validate.ts accepts a valid zip', async () => {
    const dir = tempDir();
    const built = await buildPackage({});
    const zipPath = join(dir, 'package.zip');
    writeFileSync(zipPath, await writeImportPackageZip(built));
    const run = runTool(validateTool, [zipPath]);
    expect(run.exitCode).toBe(0);
    expect(JSON.parse(run.stdout).ok).toBe(true);
  });

  test('validate.ts rejects an oversized zip before reading it', () => {
    const zipPath = join(tempDir(), 'oversized.zip');
    writeFileSync(zipPath, '');
    truncateSync(zipPath, IMPORT_ZIP_MAX_ARCHIVE_BYTES + 1);

    const run = runTool(validateTool, [zipPath]);

    expect(run.exitCode).toBe(1);
    const report = JSON.parse(run.stdout);
    expect(report.ok).toBe(false);
    expect(report.diagnostics).toEqual([
      expect.objectContaining({
        code: 'archive.size-limit',
        file: 'archive',
      }),
    ]);
  });

  test('validate.ts rejects an invalid directory with diagnostics', async () => {
    const dir = tempDir();
    const built = await buildPackage({
      mutateManifest: (manifest) => {
        manifest.comments.sha256 = '0'.repeat(64);
      },
    });
    writeWorkingDir(dir, built);
    const run = runTool(validateTool, [dir]);
    expect(run.exitCode).toBe(1);
    const report = JSON.parse(run.stdout);
    expect(report.ok).toBe(false);
    expect(report.diagnostics.length).toBeGreaterThan(0);
  });

  test('package.ts canonicalizes unsorted input and validate.ts accepts the zip', async () => {
    const workDir = tempDir();
    const outDir = tempDir();
    const unsorted = [...sampleComments()].reverse();
    const commentsText = `${unsorted.map((comment) => serializeImportCommentV1(comment)).join('\n')}\n`;
    writeFileSync(join(workDir, 'comments.jsonl'), commentsText);
    const built = await buildPackage({
      mutateManifest: (manifest) => {
        manifest.counts.threads = 0;
        manifest.counts.comments = 0;
        manifest.source.commentCount = 0;
        manifest.comments.sha256 = '0'.repeat(64);
      },
    });
    writeFileSync(join(workDir, 'manifest.json'), JSON.stringify(built.manifest));

    const zipPath = join(outDir, 'package.zip');
    const packaged = runTool(packageTool, [workDir, '--output', zipPath]);
    expect(packaged.exitCode).toBe(0);
    const summary = JSON.parse(packaged.stdout);
    expect(summary.output).toBe(zipPath);
    expect(summary.bytes).toBe(readFileSync(zipPath).byteLength);
    expect(summary.packageDigest).toMatch(/^[0-9a-f]{64}$/);
    expect(summary.zipSha256).toMatch(/^[0-9a-f]{64}$/);

    const validated = await validateImportPackageV1(await readImportPackageZip(new Uint8Array(readFileSync(zipPath))));
    expect(validated.comments.map((comment) => comment.sourceId)).toEqual([
      'foreign:comment:10',
      'foreign:comment:11',
      'foreign:comment:20',
    ]);
    expect(validated.manifest.counts.threads).toBe(2);
    expect(validated.manifest.counts.comments).toBe(3);
    expect(validated.manifest.source.commentCount).toBe(3);
    expect(validated.packageDigest).toBe(summary.packageDigest);

    const validateRun = runTool(validateTool, [zipPath]);
    expect(validateRun.exitCode).toBe(0);
    expect(JSON.parse(validateRun.stdout).packageDigest).toBe(summary.packageDigest);
  });

  test('package.ts preserves source reconciliation in non-importable diagnostics', async () => {
    const workDir = tempDir();
    const outDir = tempDir();
    const built = await buildPackage({
      mutateManifest: (manifest) => {
        manifest.counts.unsupportedComments = 2;
        manifest.counts.excludedComments = 1;
        manifest.source.commentCount = manifest.counts.comments + 3;
      },
    });
    writeWorkingDir(workDir, built);

    const packaged = runTool(packageTool, [workDir, '--output', join(outDir, 'package.zip')]);

    expect(packaged.exitCode).toBe(1);
    const report = JSON.parse(packaged.stdout);
    expect(report.diagnostics.map((diagnostic: { code: string }) => diagnostic.code)).toEqual([
      'counts.unsupported',
      'counts.excluded',
    ]);
  });

  test('package.ts refuses to overwrite without --force', async () => {
    const workDir = tempDir();
    const built = await buildPackage({});
    writeWorkingDir(workDir, built);
    const zipPath = join(tempDir(), 'package.zip');
    expect(runTool(packageTool, [workDir, '--output', zipPath]).exitCode).toBe(0);
    expect(runTool(packageTool, [workDir, '--output', zipPath]).exitCode).not.toBe(0);
    expect(runTool(packageTool, [workDir, '--output', zipPath, '--force']).exitCode).toBe(0);
  });
});
