#!/usr/bin/env bun
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  compareImportComments,
  compareImportThreads,
  importSha256Hex,
  ImportValidationError,
  POMMENT_IMPORT_COMMENTS_PATH,
  POMMENT_IMPORT_MANIFEST_PATH,
  serializeImportCommentV1,
  serializeImportManifestV1,
  validateImportCommentV1,
  validateImportManifestV1,
  validateImportPackageV1,
  type ImportDiagnostic,
  type PommentImportCommentV1,
  type PommentImportManifestV1,
} from '../schema/import-package-v1';
import { writeImportPackageZip } from './zip';

const encoder = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true });

function usage(): never {
  console.error('usage: bun run tools/package.ts <working-directory> --output <package.zip> [--force]');
  process.exit(2);
}

async function readTextFile(
  directory: string,
  name: typeof POMMENT_IMPORT_MANIFEST_PATH | typeof POMMENT_IMPORT_COMMENTS_PATH,
): Promise<string> {
  let bytes: Uint8Array;
  try {
    bytes = new Uint8Array(await Bun.file(join(directory, name)).arrayBuffer());
  } catch {
    throw new ImportValidationError([
      { code: 'io.read', file: name, message: `cannot read ${name} from the working directory` },
    ]);
  }
  try {
    return utf8.decode(bytes);
  } catch {
    throw new ImportValidationError([{ code: 'file.utf8', file: name, message: `${name} must be valid UTF-8` }]);
  }
}

function parseManifest(text: string): PommentImportManifestV1 {
  let value: unknown;
  try {
    value = JSON.parse(text.endsWith('\n') ? text.slice(0, -1) : text);
  } catch {
    throw new ImportValidationError([
      { code: 'json.parse', file: POMMENT_IMPORT_MANIFEST_PATH, message: 'manifest.json is not valid JSON' },
    ]);
  }
  return validateImportManifestV1(value);
}

function parseComments(text: string): PommentImportCommentV1[] {
  const body = text.endsWith('\n') ? text.slice(0, -1) : text;
  const rawLines = body === '' ? [] : body.split('\n');
  const diagnostics: ImportDiagnostic[] = [];
  const comments: PommentImportCommentV1[] = [];
  for (const [index, raw] of rawLines.entries()) {
    const line = index + 1;
    if (raw.length === 0) {
      diagnostics.push({
        code: 'json.parse',
        file: POMMENT_IMPORT_COMMENTS_PATH,
        line,
        message: 'empty lines are not allowed',
      });
      continue;
    }
    let value: unknown;
    try {
      value = JSON.parse(raw);
    } catch {
      diagnostics.push({
        code: 'json.parse',
        file: POMMENT_IMPORT_COMMENTS_PATH,
        line,
        message: 'line is not valid JSON',
      });
      continue;
    }
    try {
      comments.push(validateImportCommentV1(value));
    } catch (error) {
      if (!(error instanceof ImportValidationError)) {
        throw error;
      }
      for (const diagnostic of error.diagnostics) {
        diagnostics.push({ ...diagnostic, line: diagnostic.line ?? line });
      }
    }
  }
  if (diagnostics.length > 0) {
    throw new ImportValidationError(diagnostics);
  }
  return comments;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const positional: string[] = [];
  let outputPath: string | undefined;
  let force = false;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--output') {
      outputPath = args[index + 1];
      if (outputPath === undefined) {
        usage();
      }
      index++;
    } else if (arg === '--force') {
      force = true;
    } else if (arg.startsWith('--')) {
      usage();
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1 || outputPath === undefined) {
    usage();
  }
  const directory = resolve(positional[0]);
  const output = resolve(outputPath);

  try {
    if (!statSync(directory, { throwIfNoEntry: false })?.isDirectory()) {
      throw new ImportValidationError([
        { code: 'io.read', file: 'archive', message: `working directory does not exist: ${directory}` },
      ]);
    }
    const manifest = parseManifest(await readTextFile(directory, POMMENT_IMPORT_MANIFEST_PATH));
    const comments = parseComments(await readTextFile(directory, POMMENT_IMPORT_COMMENTS_PATH));
    const threads = [...manifest.threads].sort(compareImportThreads);
    comments.sort(compareImportComments);
    const commentsText = `${comments.map((comment) => serializeImportCommentV1(comment)).join('\n')}\n`;
    const commentsBytes = encoder.encode(commentsText);
    const canonical: PommentImportManifestV1 = {
      format: manifest.format,
      version: manifest.version,
      generator: manifest.generator,
      source: {
        format: manifest.source.format,
        commentCount: comments.length + manifest.counts.unsupportedComments + manifest.counts.excludedComments,
      },
      counts: {
        threads: threads.length,
        comments: comments.length,
        unsupportedComments: manifest.counts.unsupportedComments,
        excludedComments: manifest.counts.excludedComments,
      },
      comments: { path: manifest.comments.path, sha256: await importSha256Hex(commentsBytes) },
      threads,
    };
    const manifestBytes = encoder.encode(`${serializeImportManifestV1(canonical)}\n`);
    const validated = await validateImportPackageV1({ manifestBytes, commentsBytes });
    if (existsSync(output) && !force) {
      throw new ImportValidationError([
        {
          code: 'io.output-exists',
          file: 'archive',
          message: `output already exists: ${output} (pass --force to overwrite)`,
        },
      ]);
    }
    const zip = await writeImportPackageZip({ manifestBytes, commentsBytes });
    await Bun.write(output, zip);
    const zipSha256 = await importSha256Hex(zip);
    console.log(
      JSON.stringify({ output, bytes: zip.byteLength, packageDigest: validated.packageDigest, zipSha256 }, null, 2),
    );
  } catch (error) {
    const diagnostics: ImportDiagnostic[] =
      error instanceof ImportValidationError
        ? error.diagnostics
        : [
            {
              code: 'io.error',
              file: 'archive',
              message: error instanceof Error ? error.message : String(error),
            },
          ];
    console.log(JSON.stringify({ ok: false, diagnostics }, null, 2));
    process.exitCode = 1;
  }
}

await main();
