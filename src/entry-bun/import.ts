import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import type { ImportApplyResult, ImportPreviewV1 } from '../core';
import { validateImportPackageV1 } from '../core';
import { IMPORT_ZIP_MAX_ARCHIVE_BYTES, readImportPackageZip } from '../runtime-bun/import-package/zip';
import type { ApiResponse } from './responses';

const [command, ...args] = Bun.argv.slice(2);

try {
  switch (command) {
    case 'preview':
      await previewCommand(args);
      break;
    case 'apply':
      await applyCommand(args);
      break;
    default:
      throw new Error(usage());
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Import command failed');
  process.exitCode = 1;
}

interface ImportPreviewResponse {
  handle: string;
  handleExpiresAt: number;
  preview: ImportPreviewV1;
}

async function previewCommand(args: string[]): Promise<void> {
  const { target, cookie, zipBytes } = await prepare(args);
  const result = await api<ImportPreviewResponse>(target, cookie, '/api/admin/import/preview', {
    method: 'POST',
    body: zipBytes,
    headers: { 'content-type': 'application/zip' },
  });
  console.log(JSON.stringify(result, null, 2));
}

async function applyCommand(args: string[]): Promise<void> {
  const { target, cookie, zipBytes } = await prepare(args);
  const preview = await api<ImportPreviewResponse>(target, cookie, '/api/admin/import/preview', {
    method: 'POST',
    body: zipBytes,
    headers: { 'content-type': 'application/zip' },
  });
  const result = await api<ImportApplyResult>(target, cookie, '/api/admin/import/apply', {
    method: 'POST',
    body: zipBytes,
    headers: {
      'content-type': 'application/zip',
      'x-pomment-import-handle': preview.handle,
    },
  });
  console.log(JSON.stringify(result, null, 2));
}

async function prepare(args: string[]): Promise<{ target: URL; cookie: string; zipBytes: Uint8Array<ArrayBuffer> }> {
  const parsed = parseArgs(args, ['url'], ['insecure']);
  if (parsed.positionals.length !== 1) throw new Error(usage());
  const target = targetUrl(requiredOption(parsed, 'url'), parsed.flags.has('insecure'));
  const packageFile = Bun.file(parsed.positionals[0]);
  if (packageFile.size > IMPORT_ZIP_MAX_ARCHIVE_BYTES) {
    throw new Error(`Package exceeds the ${IMPORT_ZIP_MAX_ARCHIVE_BYTES}-byte archive limit`);
  }
  const zipBytes = new Uint8Array(await packageFile.arrayBuffer());
  await validateImportPackageV1(await readImportPackageZip(zipBytes));
  const cookie = await login(target);
  return { target, cookie, zipBytes };
}

interface ParsedArgs {
  options: Map<string, string>;
  flags: Set<string>;
  positionals: string[];
}

function parseArgs(args: string[], optionNames: string[], flagNames: string[] = []): ParsedArgs {
  const options = new Map<string, string>();
  const flags = new Set<string>();
  const positionals: string[] = [];
  for (let index = 0; index < args.length; index++) {
    const arg = args[index];
    if (!arg.startsWith('--')) {
      positionals.push(arg);
      continue;
    }
    const name = arg.slice(2);
    if (flagNames.includes(name)) {
      flags.add(name);
      continue;
    }
    if (!optionNames.includes(name) || index + 1 >= args.length || args[index + 1].startsWith('--'))
      throw new Error(usage());
    options.set(name, args[++index]);
  }
  return { options, flags, positionals };
}

function requiredOption(parsed: ParsedArgs, name: string): string {
  const value = parsed.options.get(name);
  if (!value) throw new Error(`Missing --${name}\n\n${usage()}`);
  return value;
}

function targetUrl(value: string, insecure: boolean): URL {
  const url = new URL(value);
  if (url.origin !== value.replace(/\/$/, '') || url.pathname !== '/')
    throw new Error('--url must be an exact origin without a path');
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && insecure)) {
    throw new Error('HTTP targets require --insecure');
  }
  return url;
}

async function login(target: URL): Promise<string> {
  const password = await readPassword();
  const response = await fetch(new URL('/api/admin/login', target), {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: target.origin },
    body: JSON.stringify({ password }),
  });
  if (!response.ok) throw new Error(`Admin login failed with HTTP ${response.status}`);
  const cookie = response.headers.get('set-cookie')?.split(';', 1)[0];
  if (!cookie) throw new Error('Admin login did not return a session cookie');
  return cookie;
}

async function readPassword(): Promise<string> {
  const fromEnv = process.env.POMMENT_ADMIN_PASSWORD;
  if (fromEnv) {
    return fromEnv;
  }
  if (!process.stdin.isTTY) throw new Error('Password input requires an interactive terminal');
  const muted = new Writable({
    write(_chunk, _encoding, callback) {
      callback();
    },
  });
  const readline = createInterface({ input: process.stdin, output: muted, terminal: true });
  try {
    process.stderr.write('Admin password: ');
    const password = await readline.question('');
    process.stderr.write('\n');
    return password;
  } finally {
    readline.close();
  }
}

async function api<T>(target: URL, cookie: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set('cookie', cookie);
  headers.set('origin', target.origin);
  const response = await fetch(new URL(path, target), { ...init, headers });
  let envelope: ApiResponse<T> | undefined;
  try {
    envelope = (await response.json()) as ApiResponse<T>;
  } catch {
    throw new Error(`Import API returned invalid JSON with HTTP ${response.status}`);
  }
  if (!response.ok || envelope.code !== 200) throw new Error(`Import API failed with HTTP ${response.status}`);
  return envelope.data;
}

function usage(): string {
  return `Usage:
  bun run import preview --url <origin> [--insecure] <package.zip>
  bun run import apply --url <origin> [--insecure] <package.zip>`;
}
