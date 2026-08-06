// Vendored from src/runtime-bun/import-package/zip.ts so the skill runs standalone; keep this file in sync.
import {
  type ImportDiagnostic,
  ImportValidationError,
  POMMENT_IMPORT_COMMENTS_PATH,
  POMMENT_IMPORT_MANIFEST_PATH,
} from '../schema/import-package-v1';

export const IMPORT_ZIP_MAX_ARCHIVE_BYTES = 64 * 1024 * 1024;
export const IMPORT_ZIP_MAX_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;

export interface ImportPackageFileBytes {
  manifestBytes: Uint8Array;
  commentsBytes: Uint8Array;
}

const EOCD_SIGNATURE = 0x06054b50;
const ZIP64_EOCD_LOCATOR_SIGNATURE = 0x07064b50;
const CENTRAL_SIGNATURE = 0x02014b50;
const LOCAL_SIGNATURE = 0x04034b50;
const EOCD_FIXED_BYTES = 22;
const ZIP64_LOCATOR_BYTES = 20;
const CENTRAL_FIXED_BYTES = 46;
const LOCAL_FIXED_BYTES = 30;
const MAX_EOCD_SEARCH_BYTES = EOCD_FIXED_BYTES + 0xffff;
const MARKER_16 = 0xffff;
const MARKER_32 = 0xffffffff;
const METHOD_STORE = 0;
const METHOD_DEFLATE = 8;
const FLAG_ENCRYPTED = 0x1;
const FLAG_DATA_DESCRIPTOR = 0x8;
const UNIX_FILE_TYPE_MASK = 0o170000;
const UNIX_REGULAR_FILE = 0o100000;
const ZIP_VERSION = 20;
const FIXED_DOS_TIME = 0;
const FIXED_DOS_DATE = 0x21;

const encoder = new TextEncoder();
const utf8 = new TextDecoder('utf-8', { fatal: true });

const CRC32_TABLE = new Uint32Array(256);
for (let index = 0; index < 256; index++) {
  let value = index;
  for (let bit = 0; bit < 8; bit++) {
    value = value & 1 ? 0xedb88320 ^ (value >>> 1) : value >>> 1;
  }
  CRC32_TABLE[index] = value >>> 0;
}

function crc32(bytes: Uint8Array): number {
  let crc = 0xffffffff;
  for (let index = 0; index < bytes.length; index++) {
    crc = CRC32_TABLE[(crc ^ bytes[index]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function archiveError(code: string, message: string, path?: string): ImportValidationError {
  const diagnostic: ImportDiagnostic = { code, file: 'archive', message };
  if (path !== undefined) {
    diagnostic.path = path;
  }
  return new ImportValidationError([diagnostic]);
}

function findEndOfCentralDirectory(view: DataView, length: number): number {
  const earliest = Math.max(0, length - MAX_EOCD_SEARCH_BYTES);
  for (let offset = length - EOCD_FIXED_BYTES; offset >= earliest; offset--) {
    if (view.getUint32(offset, true) !== EOCD_SIGNATURE) {
      continue;
    }
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + EOCD_FIXED_BYTES + commentLength === length) {
      return offset;
    }
  }
  return -1;
}

function entryNameProblem(name: string): string | null {
  if (name.length === 0) {
    return 'entry name is empty';
  }
  if (name.startsWith('/') || /^[a-zA-Z]:/.test(name)) {
    return 'absolute paths are not allowed';
  }
  if (name.includes('\\')) {
    return 'backslashes are not allowed';
  }
  if (name.split('/').includes('..')) {
    return 'parent directory segments are not allowed';
  }
  return null;
}

interface CentralEntry {
  name: string;
  flags: number;
  method: number;
  compressedSize: number;
  uncompressedSize: number;
  externalAttributes: number;
  localHeaderOffset: number;
}

async function inflateEntry(stored: Uint8Array, name: string): Promise<Uint8Array> {
  const stream = new Blob([stored.slice()]).stream().pipeThrough(new DecompressionStream('deflate-raw'));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) {
        break;
      }
      total += value.byteLength;
      if (total > IMPORT_ZIP_MAX_UNCOMPRESSED_BYTES) {
        await reader.cancel();
        throw archiveError(
          'archive.size-limit',
          `entry "${name}" decompresses beyond the ${IMPORT_ZIP_MAX_UNCOMPRESSED_BYTES} byte limit`,
          name,
        );
      }
      chunks.push(value);
    }
  } catch (error) {
    if (error instanceof ImportValidationError) {
      throw error;
    }
    throw archiveError('archive.structure', `entry "${name}" has corrupt deflate data`, name);
  }
  const result = new Uint8Array(total);
  let at = 0;
  for (const chunk of chunks) {
    result.set(chunk, at);
    at += chunk.byteLength;
  }
  return result;
}

async function readEntryData(
  bytes: Uint8Array,
  view: DataView,
  centralOffset: number,
  entry: CentralEntry,
): Promise<Uint8Array> {
  const offset = entry.localHeaderOffset;
  if (offset + LOCAL_FIXED_BYTES > centralOffset || view.getUint32(offset, true) !== LOCAL_SIGNATURE) {
    throw archiveError('archive.structure', `local header for entry "${entry.name}" is missing or invalid`, entry.name);
  }
  const nameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const dataStart = offset + LOCAL_FIXED_BYTES + nameLength + extraLength;
  const dataEnd = dataStart + entry.compressedSize;
  if (dataEnd > centralOffset) {
    throw archiveError('archive.structure', `data for entry "${entry.name}" is truncated`, entry.name);
  }
  const stored = bytes.subarray(dataStart, dataEnd);
  if (entry.method === METHOD_STORE) {
    return stored;
  }
  return inflateEntry(stored, entry.name);
}

export async function readImportPackageZip(bytes: Uint8Array): Promise<ImportPackageFileBytes> {
  if (bytes.byteLength > IMPORT_ZIP_MAX_ARCHIVE_BYTES) {
    throw archiveError(
      'archive.size-limit',
      `archive has ${bytes.byteLength} bytes, above the ${IMPORT_ZIP_MAX_ARCHIVE_BYTES}-byte limit`,
    );
  }
  if (bytes.byteLength < EOCD_FIXED_BYTES) {
    throw archiveError('archive.structure', 'archive is truncated');
  }
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocdOffset = findEndOfCentralDirectory(view, bytes.byteLength);
  if (eocdOffset < 0) {
    throw archiveError('archive.structure', 'end of central directory record not found');
  }
  if (
    eocdOffset >= ZIP64_LOCATOR_BYTES &&
    view.getUint32(eocdOffset - ZIP64_LOCATOR_BYTES, true) === ZIP64_EOCD_LOCATOR_SIGNATURE
  ) {
    throw archiveError('archive.zip64', 'ZIP64 archives are not supported');
  }
  const diskNumber = view.getUint16(eocdOffset + 4, true);
  const centralDisk = view.getUint16(eocdOffset + 6, true);
  const entriesOnDisk = view.getUint16(eocdOffset + 8, true);
  const entryCount = view.getUint16(eocdOffset + 10, true);
  const centralSize = view.getUint32(eocdOffset + 12, true);
  const centralOffset = view.getUint32(eocdOffset + 16, true);
  if (entryCount === MARKER_16 || centralSize === MARKER_32 || centralOffset === MARKER_32) {
    throw archiveError('archive.zip64', 'ZIP64 archives are not supported');
  }
  if (diskNumber !== 0 || centralDisk !== 0 || entriesOnDisk !== entryCount) {
    throw archiveError('archive.structure', 'multi-disk archives are not supported');
  }
  if (centralOffset + centralSize > eocdOffset) {
    throw archiveError('archive.structure', 'central directory extends beyond the archive');
  }

  const diagnostics: ImportDiagnostic[] = [];
  const add = (code: string, message: string, path?: string): void => {
    const diagnostic: ImportDiagnostic = { code, file: 'archive', message };
    if (path !== undefined) {
      diagnostic.path = path;
    }
    diagnostics.push(diagnostic);
  };
  const entries: CentralEntry[] = [];
  const seenNames = new Set<string>();
  let cursor = centralOffset;
  for (let index = 0; index < entryCount; index++) {
    if (cursor + CENTRAL_FIXED_BYTES > eocdOffset) {
      throw archiveError('archive.structure', 'central directory is truncated');
    }
    if (view.getUint32(cursor, true) !== CENTRAL_SIGNATURE) {
      throw archiveError('archive.structure', 'central directory entry has an invalid signature');
    }
    const flags = view.getUint16(cursor + 8, true);
    const method = view.getUint16(cursor + 10, true);
    const compressedSize = view.getUint32(cursor + 20, true);
    const uncompressedSize = view.getUint32(cursor + 24, true);
    const nameLength = view.getUint16(cursor + 28, true);
    const extraLength = view.getUint16(cursor + 30, true);
    const commentLength = view.getUint16(cursor + 32, true);
    const externalAttributes = view.getUint32(cursor + 38, true);
    const localHeaderOffset = view.getUint32(cursor + 42, true);
    if (cursor + CENTRAL_FIXED_BYTES + nameLength + extraLength + commentLength > eocdOffset) {
      throw archiveError('archive.structure', 'central directory entry is truncated');
    }
    let name = '';
    try {
      name = utf8.decode(bytes.subarray(cursor + CENTRAL_FIXED_BYTES, cursor + CENTRAL_FIXED_BYTES + nameLength));
    } catch {
      add('archive.entry-name', 'entry name is not valid UTF-8');
    }
    if (name !== '') {
      const problem = entryNameProblem(name);
      if (problem !== null) {
        add('archive.entry-name', `entry name "${name}": ${problem}`, name);
      }
      if (seenNames.has(name)) {
        add('archive.duplicate-entry', `duplicate entry "${name}"`, name);
      }
      seenNames.add(name);
    }
    if (compressedSize === MARKER_32 || uncompressedSize === MARKER_32 || localHeaderOffset === MARKER_32) {
      add('archive.zip64', `entry "${name}" uses ZIP64`, name === '' ? undefined : name);
    } else {
      if (compressedSize > IMPORT_ZIP_MAX_ARCHIVE_BYTES) {
        add(
          'archive.size-limit',
          `entry "${name}" declares ${compressedSize} compressed bytes, above the ${IMPORT_ZIP_MAX_ARCHIVE_BYTES}-byte archive limit`,
          name === '' ? undefined : name,
        );
      }
      if (uncompressedSize > IMPORT_ZIP_MAX_UNCOMPRESSED_BYTES) {
        add(
          'archive.size-limit',
          `entry "${name}" declares ${uncompressedSize} uncompressed bytes, above the ${IMPORT_ZIP_MAX_UNCOMPRESSED_BYTES} byte limit`,
          name === '' ? undefined : name,
        );
      }
    }
    if (flags & FLAG_ENCRYPTED) {
      add('archive.encrypted', `entry "${name}" is encrypted`, name === '' ? undefined : name);
    }
    if (flags & FLAG_DATA_DESCRIPTOR) {
      add('archive.structure', `entry "${name}" uses a data descriptor`, name === '' ? undefined : name);
    }
    const unixMode = externalAttributes >>> 16;
    if (unixMode !== 0 && (unixMode & UNIX_FILE_TYPE_MASK) !== UNIX_REGULAR_FILE) {
      add('archive.entry-set', `entry "${name}" is not a regular file`, name === '' ? undefined : name);
    }
    if (method !== METHOD_STORE && method !== METHOD_DEFLATE) {
      add(
        'archive.method',
        `entry "${name}" uses unsupported compression method ${method}`,
        name === '' ? undefined : name,
      );
    }
    entries.push({
      name,
      flags,
      method,
      compressedSize,
      uncompressedSize,
      externalAttributes,
      localHeaderOffset,
    });
    cursor += CENTRAL_FIXED_BYTES + nameLength + extraLength + commentLength;
  }
  if (diagnostics.length > 0) {
    throw new ImportValidationError(diagnostics);
  }

  const manifestEntry = entries.find((entry) => entry.name === POMMENT_IMPORT_MANIFEST_PATH);
  const commentsEntry = entries.find((entry) => entry.name === POMMENT_IMPORT_COMMENTS_PATH);
  if (entries.length !== 2 || manifestEntry === undefined || commentsEntry === undefined) {
    throw archiveError(
      'archive.entry-set',
      `archive must contain exactly ${POMMENT_IMPORT_MANIFEST_PATH} and ${POMMENT_IMPORT_COMMENTS_PATH}`,
    );
  }
  const [manifestBytes, commentsBytes] = await Promise.all([
    readEntryData(bytes, view, centralOffset, manifestEntry),
    readEntryData(bytes, view, centralOffset, commentsEntry),
  ]);
  return { manifestBytes, commentsBytes };
}

async function deflateRaw(content: Uint8Array): Promise<Uint8Array> {
  const stream = new Blob([content.slice()]).stream().pipeThrough(new CompressionStream('deflate-raw'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export async function writeImportPackageZip(files: ImportPackageFileBytes): Promise<Uint8Array<ArrayBuffer>> {
  const sources: Array<readonly [string, Uint8Array]> = [
    [POMMENT_IMPORT_COMMENTS_PATH, files.commentsBytes],
    [POMMENT_IMPORT_MANIFEST_PATH, files.manifestBytes],
  ];
  const prepared: Array<{ nameBytes: Uint8Array; crc: number; data: Uint8Array; uncompressedSize: number }> = [];
  for (const [name, content] of sources) {
    prepared.push({
      nameBytes: encoder.encode(name),
      crc: crc32(content),
      data: await deflateRaw(content),
      uncompressedSize: content.length,
    });
  }
  let localBytes = 0;
  let centralBytes = 0;
  for (const entry of prepared) {
    localBytes += LOCAL_FIXED_BYTES + entry.nameBytes.length + entry.data.length;
    centralBytes += CENTRAL_FIXED_BYTES + entry.nameBytes.length;
  }
  const archiveBytes = localBytes + centralBytes + EOCD_FIXED_BYTES;
  if (archiveBytes > IMPORT_ZIP_MAX_ARCHIVE_BYTES) {
    throw archiveError(
      'archive.size-limit',
      `archive has ${archiveBytes} bytes, above the ${IMPORT_ZIP_MAX_ARCHIVE_BYTES}-byte limit`,
    );
  }
  const output = new Uint8Array(archiveBytes);
  const view = new DataView(output.buffer);
  let at = 0;
  const localOffsets: number[] = [];
  for (const entry of prepared) {
    localOffsets.push(at);
    view.setUint32(at, LOCAL_SIGNATURE, true);
    view.setUint16(at + 4, ZIP_VERSION, true);
    view.setUint16(at + 6, 0, true);
    view.setUint16(at + 8, METHOD_DEFLATE, true);
    view.setUint16(at + 10, FIXED_DOS_TIME, true);
    view.setUint16(at + 12, FIXED_DOS_DATE, true);
    view.setUint32(at + 14, entry.crc, true);
    view.setUint32(at + 18, entry.data.length, true);
    view.setUint32(at + 22, entry.uncompressedSize, true);
    view.setUint16(at + 26, entry.nameBytes.length, true);
    view.setUint16(at + 28, 0, true);
    at += LOCAL_FIXED_BYTES;
    output.set(entry.nameBytes, at);
    at += entry.nameBytes.length;
    output.set(entry.data, at);
    at += entry.data.length;
  }
  const centralStart = at;
  for (const [index, entry] of prepared.entries()) {
    view.setUint32(at, CENTRAL_SIGNATURE, true);
    view.setUint16(at + 4, ZIP_VERSION, true);
    view.setUint16(at + 6, ZIP_VERSION, true);
    view.setUint16(at + 8, 0, true);
    view.setUint16(at + 10, METHOD_DEFLATE, true);
    view.setUint16(at + 12, FIXED_DOS_TIME, true);
    view.setUint16(at + 14, FIXED_DOS_DATE, true);
    view.setUint32(at + 16, entry.crc, true);
    view.setUint32(at + 20, entry.data.length, true);
    view.setUint32(at + 24, entry.uncompressedSize, true);
    view.setUint16(at + 28, entry.nameBytes.length, true);
    view.setUint32(at + 42, localOffsets[index], true);
    at += CENTRAL_FIXED_BYTES;
    output.set(entry.nameBytes, at);
    at += entry.nameBytes.length;
  }
  view.setUint32(at, EOCD_SIGNATURE, true);
  view.setUint16(at + 8, prepared.length, true);
  view.setUint16(at + 10, prepared.length, true);
  view.setUint32(at + 12, at - centralStart, true);
  view.setUint32(at + 16, centralStart, true);
  return output;
}
