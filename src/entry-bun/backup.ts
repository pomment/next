import { join } from 'node:path';
import { createInterface } from 'node:readline/promises';
import { Writable } from 'node:stream';
import { BACKUP_POSTS_FILE, BACKUP_THREADS_FILE, type BackupRestoreResult, parseBackup } from '../core';
import { exportBunSqliteBackup } from '../runtime-bun';
import type { ApiResponse } from './responses';

const [command, ...args] = Bun.argv.slice(2);

try {
  switch (command) {
    case 'export':
      await exportCommand(args);
      break;
    case 'restore':
      await restoreCommand(args);
      break;
    default:
      throw new Error(usage());
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Backup command failed');
  process.exitCode = 1;
}

async function exportCommand(args: string[]): Promise<void> {
  const parsed = parseArgs(args, ['db', 'output']);
  const databasePath = requiredOption(parsed, 'db');
  const outputDirectory = requiredOption(parsed, 'output');
  if (parsed.positionals.length !== 0) throw new Error(usage());
  const result = await exportBunSqliteBackup({ databasePath, outputDirectory });
  console.log(JSON.stringify({ outputDirectory, ...result }, null, 2));
}

async function restoreCommand(args: string[]): Promise<void> {
  const parsed = parseArgs(args, ['url'], ['insecure']);
  if (parsed.positionals.length !== 1) throw new Error(usage());
  const directory = parsed.positionals[0];
  const target = targetUrl(requiredOption(parsed, 'url'), parsed.flags.has('insecure'));
  const threads = await readBackupFile(join(directory, BACKUP_THREADS_FILE));
  const posts = await readBackupFile(join(directory, BACKUP_POSTS_FILE));
  const data = parseBackup(threads, posts);
  console.error(
    `Replacing all data on ${target.origin} with ${data.threads.length} threads and ${data.posts.length} posts`,
  );

  const cookie = await login(target);
  const form = new FormData();
  form.append('threads', new Blob([threads]), BACKUP_THREADS_FILE);
  form.append('posts', new Blob([posts]), BACKUP_POSTS_FILE);
  const result = await api<BackupRestoreResult>(target, cookie, '/api/admin/backup/restore', {
    method: 'POST',
    body: form,
  });
  console.log(JSON.stringify(result, null, 2));
}

async function readBackupFile(path: string): Promise<string> {
  const file = Bun.file(path);
  if (!(await file.exists())) throw new Error(`Missing ${path}`);
  return file.text();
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
    throw new Error(`Backup API returned invalid JSON with HTTP ${response.status}`);
  }
  if (!response.ok || envelope.code !== 200) throw new Error(`Backup API failed with HTTP ${response.status}`);
  return envelope.data;
}

function usage(): string {
  return `Usage:
  bun run backup export --db <database> --output <directory>
  bun run backup restore --url <origin> [--insecure] <directory>

restore replaces ALL threads and posts on the target with <directory>/${BACKUP_THREADS_FILE} and <directory>/${BACKUP_POSTS_FILE}.`;
}
