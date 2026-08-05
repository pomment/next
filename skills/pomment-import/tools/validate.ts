import { statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  type ImportDiagnostic,
  type ImportDiagnosticFile,
  ImportValidationError,
  POMMENT_IMPORT_COMMENTS_PATH,
  POMMENT_IMPORT_MANIFEST_PATH,
  validateImportPackageV1,
} from '../../../src/core';
import {
  IMPORT_ZIP_MAX_ARCHIVE_BYTES,
  type ImportPackageFileBytes,
  readImportPackageZip,
} from '../../../src/runtime-bun/import-package/zip';

interface ValidationReport {
  ok: boolean;
  packageDigest?: string;
  threads?: number;
  comments?: number;
  diagnostics: ImportDiagnostic[];
}

function usage(): never {
  console.error(
    'usage: bun run skills/pomment-import/tools/validate.ts <working-directory-or-zip> [--report <out.json>]',
  );
  process.exit(2);
}

async function readDirectoryFiles(directory: string): Promise<ImportPackageFileBytes> {
  const read = async (name: ImportDiagnosticFile & string): Promise<Uint8Array> => {
    try {
      return new Uint8Array(await Bun.file(join(directory, name)).arrayBuffer());
    } catch {
      throw new ImportValidationError([
        { code: 'io.read', file: name, message: `cannot read ${name} from the working directory` },
      ]);
    }
  };
  return {
    manifestBytes: await read(POMMENT_IMPORT_MANIFEST_PATH),
    commentsBytes: await read(POMMENT_IMPORT_COMMENTS_PATH),
  };
}

async function readInput(target: string): Promise<ImportPackageFileBytes> {
  let stats: ReturnType<typeof statSync>;
  try {
    stats = statSync(target);
  } catch {
    throw new ImportValidationError([
      { code: 'io.read', file: 'archive', message: `input path does not exist: ${target}` },
    ]);
  }
  if (stats.isDirectory()) {
    return readDirectoryFiles(target);
  }
  if (stats.size > IMPORT_ZIP_MAX_ARCHIVE_BYTES) {
    throw new ImportValidationError([
      {
        code: 'archive.size-limit',
        file: 'archive',
        message: `archive has ${stats.size} bytes, above the ${IMPORT_ZIP_MAX_ARCHIVE_BYTES}-byte limit`,
      },
    ]);
  }
  return readImportPackageZip(new Uint8Array(await Bun.file(target).arrayBuffer()));
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const positional: string[] = [];
  let reportPath: string | undefined;
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (arg === '--report') {
      reportPath = args[index + 1];
      if (reportPath === undefined) {
        usage();
      }
      index++;
    } else if (arg.startsWith('--')) {
      usage();
    } else {
      positional.push(arg);
    }
  }
  if (positional.length !== 1) {
    usage();
  }
  const target = positional[0];
  if (/^https?:\/\//i.test(target)) {
    console.error('validate.ts works on local directories or ZIP files only; URLs are not accepted');
    process.exit(2);
  }

  let report: ValidationReport;
  try {
    const files = await readInput(resolve(target));
    const validated = await validateImportPackageV1(files);
    report = {
      ok: true,
      packageDigest: validated.packageDigest,
      threads: validated.manifest.threads.length,
      comments: validated.comments.length,
      diagnostics: [],
    };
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
    report = { ok: false, diagnostics };
  }

  const json = JSON.stringify(report, null, 2);
  console.log(json);
  if (reportPath !== undefined) {
    await Bun.write(reportPath, `${json}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
}

await main();
