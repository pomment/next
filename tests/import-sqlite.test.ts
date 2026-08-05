import { afterEach, describe, expect, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PommentCore,
  validateImportPackageV1,
  type ImportReceipt,
  type Post,
  type StoragePort,
  type Thread,
} from '../src/core';
import { BunSqliteStorage } from '../src/runtime-bun';
import { buildPackage } from './import-fixture';

let cleanupPaths: string[] = [];

afterEach(() => {
  for (const path of cleanupPaths) {
    rmSync(path, { recursive: true, force: true });
  }
  cleanupPaths = [];
});

function tempDatabase(): string {
  const dir = mkdtempSync(join(tmpdir(), 'pomment-import-'));
  cleanupPaths.push(dir);
  return join(dir, 'pomment.db');
}

describe('SQLite schema version 2 migration', () => {
  test('creates the receipts table on a fresh database', async () => {
    const filename = tempDatabase();
    const storage = new BunSqliteStorage({ filename });
    await storage.insertImportReceipt({
      packageDigest: 'a'.repeat(64),
      formatVersion: 1,
      planDigest: 'b'.repeat(64),
      threadCount: 1,
      commentCount: 2,
      completedAt: 123,
    });
    const receipt = await storage.getImportReceipt('a'.repeat(64));
    expect(receipt).toMatchObject({ threadCount: 1, commentCount: 2, completedAt: 123 });
    expect(await storage.getImportReceipt('missing')).toBeNull();
    storage.close();

    const raw = new Database(filename, { readonly: true });
    const version = raw.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
    expect(version).toBe(2);
    raw.close();
  });

  test('migrates a version 1 database without losing data', async () => {
    const filename = tempDatabase();
    const storage = new BunSqliteStorage({ filename });
    const core = new PommentCore({ storage });
    await core.createUserPost({
      slug: 'legacy',
      url: 'https://example.com/legacy',
      title: 'Legacy',
      name: 'User',
      email: 'user@example.com',
      content: 'keep me',
    });
    storage.close();

    const raw = new Database(filename);
    raw.exec('PRAGMA user_version = 1');
    raw.exec('DROP TABLE pomment_import_receipts');
    raw.close();

    const migrated = new BunSqliteStorage({ filename });
    expect(await migrated.countThreads()).toBe(1);
    expect(await migrated.countPosts()).toBe(1);
    expect(await migrated.getImportReceipt('none')).toBeNull();
    migrated.close();

    const verify = new Database(filename, { readonly: true });
    const version = verify.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
    expect(version).toBe(2);
    verify.close();
  });

  test('rejects a newer schema version', () => {
    const filename = tempDatabase();
    const storage = new BunSqliteStorage({ filename });
    storage.close();
    const raw = new Database(filename);
    raw.exec('PRAGMA user_version = 3');
    raw.close();

    expect(() => new BunSqliteStorage({ filename })).toThrow('unsupported SQLite schema version: 3');
  });
});

describe('applyImportPackage with SQLite storage', () => {
  test('applies, replays, and rolls back atomically', async () => {
    const filename = tempDatabase();
    const storage = new BunSqliteStorage({ filename });
    const core = new PommentCore({ storage });
    const pkg = await validateImportPackageV1(await buildPackage({}));

    const first = await core.applyImportPackage(pkg);
    expect(first.applied).toBe(true);
    expect(await storage.countThreads()).toBe(2);
    expect(await storage.countPosts()).toBe(3);

    const about = await core.getThreadMetaBySlug('about');
    const posts = await core.listAllPostsById(about.id);
    const root = posts.find((post) => post.content === 'first comment')!;
    const reply = posts.find((post) => post.content === 'reply to first')!;
    expect(reply.parent).toBe(root.id);

    const replay = await core.applyImportPackage(pkg);
    expect(replay.applied).toBe(false);
    expect(replay.receipt.packageDigest).toBe(first.receipt.packageDigest);
    expect(await storage.countPosts()).toBe(3);
    storage.close();

    const withComments = await validateImportPackageV1(
      await buildPackage({
        threads: [
          { sourceId: 'foreign:page:x', slug: 'x2', url: '', title: 'X2', locked: false },
          { sourceId: 'foreign:page:y', slug: 'y2', url: '', title: 'Y2', locked: false },
        ],
        comments: [
          {
            sourceId: 'foreign:comment:1',
            threadSourceId: 'foreign:page:x',
            parentSourceId: null,
            author: { kind: 'commenter', name: 'A', email: 'a@example.com', website: null },
            content: 'one',
            originalContent: null,
            moderation: 'visible',
            createdAt: 1,
            updatedAt: null,
          },
          {
            sourceId: 'foreign:comment:2',
            threadSourceId: 'foreign:page:y',
            parentSourceId: null,
            author: { kind: 'commenter', name: 'B', email: 'b@example.com', website: null },
            content: 'two',
            originalContent: null,
            moderation: 'visible',
            createdAt: 2,
            updatedAt: null,
          },
        ],
      }),
    );

    const rollbackFilename = tempDatabase();
    const rollbackStorage = new BunSqliteStorage({ filename: rollbackFilename });
    const failing = new FailingStorage(rollbackStorage, 2);
    const failingCore = new PommentCore({ storage: failing });
    await expect(failingCore.applyImportPackage(withComments)).rejects.toThrow('sabotaged appendPost');
    expect(await rollbackStorage.countThreads()).toBe(0);
    expect(await rollbackStorage.countPosts()).toBe(0);
    expect(await rollbackStorage.getImportReceipt(withComments.packageDigest)).toBeNull();

    const retryCore = new PommentCore({ storage: rollbackStorage });
    const retry = await retryCore.applyImportPackage(withComments);
    expect(retry.applied).toBe(true);
    expect(await rollbackStorage.countPosts()).toBe(2);

    rollbackStorage.close();
  });

  test('starts a concurrent transaction after a successful import commits', async () => {
    const filename = tempDatabase();
    const storage = new BunSqliteStorage({ filename });
    const core = new PommentCore({ storage });
    const pkg = await validateImportPackageV1(await buildPackage({}));

    const importPromise = core.applyImportPackage(pkg);
    const snapshotPromise = storage.transaction((outer) =>
      outer.transaction(async (inner) => ({
        receipt: await inner.getImportReceipt(pkg.packageDigest),
        threads: await inner.countThreads(),
        posts: await inner.countPosts(),
      })),
    );
    const [result, snapshot] = await Promise.all([importPromise, snapshotPromise]);

    expect(result.applied).toBe(true);
    expect(snapshot.receipt?.packageDigest).toBe(pkg.packageDigest);
    expect(snapshot.threads).toBe(2);
    expect(snapshot.posts).toBe(3);
    storage.close();
  });

  test('does not roll back a concurrent user write when an import fails', async () => {
    const filename = tempDatabase();
    const storage = new BunSqliteStorage({ filename });
    const pkg = await validateImportPackageV1(await buildPackage({}));
    const failingCore = new PommentCore({ storage: new FailingStorage(storage, 2) });
    const concurrentCore = new PommentCore({ storage });

    const [importResult, postResult] = await Promise.allSettled([
      failingCore.applyImportPackage(pkg),
      concurrentCore.createUserPost({
        slug: 'concurrent-user',
        url: 'https://example.com/concurrent-user',
        title: 'Concurrent user thread',
        name: 'Concurrent User',
        email: 'concurrent@example.com',
        content: 'created while the import was running',
      }),
    ]);

    if (importResult.status === 'fulfilled') {
      throw new Error('expected the sabotaged import to fail');
    }
    expect(String(importResult.reason)).toContain('sabotaged appendPost');
    if (postResult.status === 'rejected') {
      throw postResult.reason;
    }
    expect(postResult.value.content).toBe('created while the import was running');
    expect(await storage.countThreads()).toBe(1);
    expect(await storage.countPosts()).toBe(1);
    expect(await storage.getImportReceipt(pkg.packageDigest)).toBeNull();
    storage.close();
  });
});

class FailingStorage implements StoragePort {
  private appends = 0;

  constructor(
    private readonly inner: BunSqliteStorage,
    private readonly failOnAppend: number,
  ) {}

  transaction<T>(fn: (storage: StoragePort) => Promise<T>): Promise<T> {
    return this.inner.transaction(() => fn(this));
  }

  getThreadById(id: number): Promise<Thread | null> {
    return this.inner.getThreadById(id);
  }

  getThreadBySlug(slug: string): Promise<Thread | null> {
    return this.inner.getThreadBySlug(slug);
  }

  createThread(thread: Thread): Promise<number> {
    return this.inner.createThread(thread);
  }

  updateThread(thread: Thread): Promise<void> {
    return this.inner.updateThread(thread);
  }

  listThreads(): Promise<Thread[]> {
    return this.inner.listThreads();
  }

  countThreads(): Promise<number> {
    return this.inner.countThreads();
  }

  listPosts(threadId: number): Promise<Post[]> {
    return this.inner.listPosts(threadId);
  }

  getPost(threadId: number, postId: number): Promise<Post | null> {
    return this.inner.getPost(threadId, postId);
  }

  appendPost(threadId: number, post: Post): Promise<number> {
    this.appends += 1;
    if (this.appends === this.failOnAppend) {
      return Promise.reject(new Error('sabotaged appendPost'));
    }
    return this.inner.appendPost(threadId, post);
  }

  updatePost(threadId: number, post: Post): Promise<void> {
    return this.inner.updatePost(threadId, post);
  }

  countPosts(): Promise<number> {
    return this.inner.countPosts();
  }

  getImportReceipt(packageDigest: string): Promise<ImportReceipt | null> {
    return this.inner.getImportReceipt(packageDigest);
  }

  insertImportReceipt(receipt: ImportReceipt): Promise<void> {
    return this.inner.insertImportReceipt(receipt);
  }
}
