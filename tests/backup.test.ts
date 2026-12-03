import { Database } from 'bun:sqlite';
import { afterEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminAuth, type AdminPasswordVerifier, type PommentCore, parseBackup } from '../src/core';
import { createHandler } from '../src/entry-bun/routes';
import { BunSqliteStorage, exportBunSqliteBackup, MemoryAdminAuthStore } from '../src/runtime-bun';
import { schemaSql } from '../src/runtime-bun/sqlite/schema';

const origin = 'https://admin.example.com';
let cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths) rmSync(path, { recursive: true, force: true });
  cleanupPaths = [];
});

class PasswordVerifier implements AdminPasswordVerifier {
  async verify(password: string): Promise<boolean> {
    return password === 'correct horse battery staple';
  }
}

function tempDirectory(): string {
  const directory = mkdtempSync(join(tmpdir(), 'pomment-backup-'));
  cleanupPaths.push(directory);
  return directory;
}

function seedSource(path: string): void {
  const db = new Database(path, { create: true });
  db.exec(schemaSql);
  db.query(`
    INSERT INTO threads (id, slug, url, title, first_post_at, latest_post_at, amount, locked)
    VALUES (3, 'a', 'https://example.com/a', 'A', 10, 10, 1, 0),
           (8, 'b', 'https://example.com/b', 'B', 0, 0, 0, 1)
  `).run();
  db.query(`
    INSERT INTO posts (
      id, thread_id, name, email, email_hashed, website, parent, content,
      hidden, by_admin, receive_email, edit_key, created_at, updated_at,
      orig_content, avatar, rating
    ) VALUES (11, 3, 'Name', 'private@example.com', 'hash', '', 999, 'content',
              0, 0, 1, 'secret-edit-key', 10, 12, 'original', '', 1.25)
  `).run();
  db.close();
}

function threadLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id: 1,
    slug: 's',
    url: '',
    title: 'T',
    firstPostAt: 0,
    latestPostAt: 0,
    amount: 0,
    locked: false,
    ...overrides,
  });
}

function postLine(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    threadId: 1,
    id: 1,
    name: 'N',
    email: '',
    emailHashed: '',
    website: '',
    parent: 0,
    content: 'c',
    hidden: false,
    byAdmin: false,
    receiveEmail: false,
    editKey: '',
    createdAt: 0,
    updatedAt: 0,
    origContent: 'c',
    avatar: '',
    rating: 0,
    ...overrides,
  });
}

async function authenticatedHandler(databasePath: string) {
  const storage = new BunSqliteStorage({ filename: databasePath });
  const authStore = new MemoryAdminAuthStore();
  const adminAuth = new AdminAuth({
    passwordVerifier: new PasswordVerifier(),
    sessionStore: authStore,
    loginAttemptStore: authStore,
    authVersion: 'version-1',
  });
  const rawHandler = createHandler({} as PommentCore, { adminAuth, adminOrigin: origin, backupRestore: storage });
  const handler = (request: Request) => rawHandler(request, { clientIp: '192.0.2.1' });
  const login = await handler(
    new Request(`${origin}/api/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ password: 'correct horse battery staple' }),
    }),
  );
  const cookie = login.headers.get('set-cookie')!.split(';', 1)[0];
  return { storage, handler, cookie };
}

function restoreRequest(cookie: string | null, threads: string, posts: string): Request {
  const form = new FormData();
  form.append('threads', new Blob([threads]), 'threads.jsonl');
  form.append('posts', new Blob([posts]), 'posts.jsonl');
  const headers = new Headers({ origin });
  if (cookie) headers.set('cookie', cookie);
  return new Request(`${origin}/api/admin/backup/restore`, { method: 'POST', headers, body: form });
}

describe('backup export', () => {
  test('writes every thread and post field to threads.jsonl and posts.jsonl', async () => {
    const directory = tempDirectory();
    const databasePath = join(directory, 'pomment.db');
    const outputDirectory = join(directory, 'backup');
    seedSource(databasePath);

    expect(await exportBunSqliteBackup({ databasePath, outputDirectory })).toEqual({ threadCount: 2, postCount: 1 });

    const threads = readFileSync(join(outputDirectory, 'threads.jsonl'), 'utf8');
    const posts = readFileSync(join(outputDirectory, 'posts.jsonl'), 'utf8');
    expect(
      threads
        .trimEnd()
        .split('\n')
        .map((line) => JSON.parse(line)),
    ).toEqual([
      {
        id: 3,
        slug: 'a',
        url: 'https://example.com/a',
        title: 'A',
        firstPostAt: 10,
        latestPostAt: 10,
        amount: 1,
        locked: false,
      },
      {
        id: 8,
        slug: 'b',
        url: 'https://example.com/b',
        title: 'B',
        firstPostAt: 0,
        latestPostAt: 0,
        amount: 0,
        locked: true,
      },
    ]);
    expect(JSON.parse(posts)).toEqual({
      threadId: 3,
      id: 11,
      name: 'Name',
      email: 'private@example.com',
      emailHashed: 'hash',
      website: '',
      parent: 999,
      content: 'content',
      hidden: false,
      byAdmin: false,
      receiveEmail: true,
      editKey: 'secret-edit-key',
      createdAt: 10,
      updatedAt: 12,
      origContent: 'original',
      avatar: '',
      rating: 1.25,
    });
    expect(parseBackup(threads, posts).posts).toHaveLength(1);

    const db = new Database(databasePath);
    db.exec('DELETE FROM posts; DELETE FROM threads;');
    db.close();
    expect(await exportBunSqliteBackup({ databasePath, outputDirectory })).toEqual({ threadCount: 0, postCount: 0 });
    expect(readFileSync(join(outputDirectory, 'threads.jsonl'), 'utf8')).toBe('');
    expect(readFileSync(join(outputDirectory, 'posts.jsonl'), 'utf8')).toBe('');
  });
});

describe('parseBackup', () => {
  test('accepts blank lines and CRLF', () => {
    const data = parseBackup(`\n${threadLine()}\r\n\n`, `${postLine()}\r\n`);
    expect(data.threads).toHaveLength(1);
    expect(data.posts).toHaveLength(1);
  });

  test('reports the file and line of an invalid record', () => {
    expect(() => parseBackup(`${threadLine()}\n${threadLine({ id: 2, slug: 't', locked: 'no' })}\n`, '')).toThrow(
      'threads.jsonl line 2: locked must be a boolean',
    );
    expect(() => parseBackup(threadLine(), '{nope')).toThrow('posts.jsonl line 1: invalid JSON');
  });

  test('rejects duplicate threads and orphan posts', () => {
    expect(() => parseBackup(`${threadLine()}\n${threadLine({ id: 2 })}`, '')).toThrow('duplicate slug s');
    expect(() => parseBackup(`${threadLine()}\n${threadLine({ slug: 't' })}`, '')).toThrow('duplicate id 1');
    expect(() => parseBackup(threadLine(), postLine({ threadId: 9 }))).toThrow('references missing thread 9');
    expect(() => parseBackup(threadLine(), `${postLine()}\n${postLine()}`)).toThrow('posts.jsonl: duplicate id 1');
  });
});

describe('backup restore', () => {
  test('replaces the whole target database with the uploaded files', async () => {
    const directory = tempDirectory();
    const sourcePath = join(directory, 'source.db');
    const targetPath = join(directory, 'target.db');
    const outputDirectory = join(directory, 'backup');
    seedSource(sourcePath);
    await exportBunSqliteBackup({ databasePath: sourcePath, outputDirectory });

    const target = await authenticatedHandler(targetPath);
    for (let index = 0; index < 20; index++) {
      await target.storage.transaction((storage) =>
        storage.createThread({
          id: 0,
          slug: `old-${index}`,
          url: '',
          title: 'Old',
          firstPostAt: 0,
          latestPostAt: 0,
          amount: 0,
          locked: false,
        }),
      );
    }
    await target.storage.insertImportReceipt({
      packageDigest: 'a'.repeat(64),
      formatVersion: 1,
      planDigest: 'b'.repeat(64),
      threadCount: 1,
      commentCount: 1,
      completedAt: 1,
    });

    const threads = readFileSync(join(outputDirectory, 'threads.jsonl'), 'utf8');
    const posts = readFileSync(join(outputDirectory, 'posts.jsonl'), 'utf8');
    expect((await target.handler(restoreRequest(null, threads, posts))).status).toBe(401);

    const response = await target.handler(restoreRequest(target.cookie, threads, posts));
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ code: 200, data: { threadCount: 2, postCount: 1 } });

    expect((await target.storage.listThreads()).map((thread) => thread.slug).sort()).toEqual(['a', 'b']);
    expect(await target.storage.getPost(3, 11)).toMatchObject({
      email: 'private@example.com',
      editKey: 'secret-edit-key',
      parent: 999,
    });
    expect(await target.storage.getImportReceipt('a'.repeat(64))).toBeNull();
    const nextId = await target.storage.transaction((storage) =>
      storage.createThread({
        id: 0,
        slug: 'after-restore',
        url: '',
        title: 'After',
        firstPostAt: 0,
        latestPostAt: 0,
        amount: 0,
        locked: false,
      }),
    );
    expect(nextId).toBe(9);
    target.storage.close();
  });

  test('leaves the target untouched when the upload is invalid', async () => {
    const directory = tempDirectory();
    const targetPath = join(directory, 'target.db');
    seedSource(targetPath);
    const target = await authenticatedHandler(targetPath);

    const response = await target.handler(restoreRequest(target.cookie, threadLine(), postLine({ threadId: 2 })));
    expect(response.status).toBe(400);
    expect(await target.storage.countThreads()).toBe(2);
    expect(await target.storage.countPosts()).toBe(1);
    target.storage.close();
  });

  test('drops leftover resumable-import tables and triggers from older databases', () => {
    const directory = tempDirectory();
    const databasePath = join(directory, 'legacy.db');
    seedSource(databasePath);
    const db = new Database(databasePath);
    db.exec(`
      CREATE TABLE backup_imports (id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE backup_import_batches (import_id TEXT NOT NULL);
      CREATE TRIGGER block_posts_insert_during_backup_import BEFORE INSERT ON posts
      WHEN EXISTS (SELECT 1 FROM backup_imports WHERE status = 'uploading')
      BEGIN SELECT RAISE(ABORT, 'backup import is in progress'); END;
    `);
    db.close();

    new BunSqliteStorage({ filename: databasePath }).close();

    const verify = new Database(databasePath, { readonly: true });
    expect(verify.query("SELECT name FROM sqlite_master WHERE name LIKE '%backup_import%'").all()).toEqual([]);
    verify.close();
  });
});
