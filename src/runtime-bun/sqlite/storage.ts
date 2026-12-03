import { Database } from 'bun:sqlite';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { BackupData, BackupRestorePort, BackupRestoreResult } from '../../core/backup';
import type { Post } from '../../core/domain/post';
import type { Thread } from '../../core/domain/thread';
import type { ImportReceipt } from '../../core/import/receipt';
import type { StoragePort } from '../../core/ports/storage';
import {
  type ImportReceiptRow,
  importReceiptFromRow,
  type PostRow,
  postFromRow,
  type ThreadRow,
  threadFromRow,
} from './rows';
import { POMMENT_SCHEMA_VERSION, schemaSql } from './schema';

export interface BunSqliteStorageOptions {
  filename: string;
}

export class BunSqliteStorage implements StoragePort, BackupRestorePort {
  private readonly db: Database;
  private readonly transactionContext = new AsyncLocalStorage<{ active: boolean }>();
  private transactionQueue: Promise<void> = Promise.resolve();

  constructor(options: BunSqliteStorageOptions) {
    this.db = new Database(options.filename, { create: true });
    const schemaVersion = this.db.query<{ user_version: number }, []>('PRAGMA user_version').get()!.user_version;
    if (schemaVersion > POMMENT_SCHEMA_VERSION) {
      this.db.close();
      throw new Error(`unsupported SQLite schema version: ${schemaVersion}`);
    }
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec(schemaSql);
  }

  close(): void {
    this.db.close();
  }

  async transaction<T>(fn: (storage: StoragePort) => Promise<T>): Promise<T> {
    const inheritedContext = this.transactionContext.getStore();
    if (inheritedContext?.active) {
      return fn(this);
    }

    const previous = this.transactionQueue;
    const next = Promise.withResolvers<void>();
    this.transactionQueue = next.promise;
    await previous;

    const context = { active: true };
    let transactionStarted = false;
    try {
      this.db.exec('BEGIN IMMEDIATE');
      transactionStarted = true;
      const result = await this.transactionContext.run(context, () => fn(this));
      context.active = false;
      this.db.exec('COMMIT');
      transactionStarted = false;
      return result;
    } catch (error) {
      context.active = false;
      if (transactionStarted) {
        this.db.exec('ROLLBACK');
      }
      throw error;
    } finally {
      next.resolve();
    }
  }

  async replaceAll({ threads, posts }: BackupData): Promise<BackupRestoreResult> {
    return this.transaction(async () => {
      this.db.exec(`
        DELETE FROM posts;
        DELETE FROM threads;
        DELETE FROM pomment_import_receipts;
        DELETE FROM sqlite_sequence WHERE name IN ('threads', 'posts');
      `);
      const insertThread = this.db.query(`
        INSERT INTO threads (id, slug, url, title, first_post_at, latest_post_at, amount, locked)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertPost = this.db.query(`
        INSERT INTO posts (
          id, thread_id, name, email, email_hashed, website, parent, content,
          hidden, by_admin, receive_email, edit_key, created_at, updated_at,
          orig_content, avatar, rating
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const thread of threads) {
        insertThread.run(
          thread.id,
          thread.slug,
          thread.url,
          thread.title,
          thread.firstPostAt,
          thread.latestPostAt,
          thread.amount,
          thread.locked ? 1 : 0,
        );
      }
      for (const post of posts) {
        insertPost.run(
          post.id,
          post.threadId,
          post.name,
          post.email,
          post.emailHashed,
          post.website,
          post.parent,
          post.content,
          post.hidden ? 1 : 0,
          post.byAdmin ? 1 : 0,
          post.receiveEmail ? 1 : 0,
          post.editKey,
          post.createdAt,
          post.updatedAt,
          post.origContent,
          post.avatar,
          post.rating,
        );
      }
      return { threadCount: threads.length, postCount: posts.length };
    });
  }

  async getThreadById(id: number): Promise<Thread | null> {
    const row = this.db.query<ThreadRow, [number]>('SELECT * FROM threads WHERE id = ?').get(id);
    return row ? threadFromRow(row) : null;
  }

  async getThreadBySlug(slug: string): Promise<Thread | null> {
    const row = this.db.query<ThreadRow, [string]>('SELECT * FROM threads WHERE slug = ?').get(slug);
    return row ? threadFromRow(row) : null;
  }

  async createThread(thread: Thread): Promise<number> {
    this.db
      .query(`
        INSERT INTO threads (slug, url, title, first_post_at, latest_post_at, amount, locked)
        VALUES (?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        thread.slug,
        thread.url,
        thread.title,
        thread.firstPostAt,
        thread.latestPostAt,
        thread.amount,
        thread.locked ? 1 : 0,
      );
    return (this.db.query('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
  }

  async updateThread(thread: Thread): Promise<void> {
    this.db
      .query(`
        UPDATE threads
        SET slug = ?, url = ?, title = ?, first_post_at = ?, latest_post_at = ?, amount = ?, locked = ?
        WHERE id = ?
      `)
      .run(
        thread.slug,
        thread.url,
        thread.title,
        thread.firstPostAt,
        thread.latestPostAt,
        thread.amount,
        thread.locked ? 1 : 0,
        thread.id,
      );
  }

  async listThreads(): Promise<Thread[]> {
    return this.db
      .query<ThreadRow, []>('SELECT * FROM threads ORDER BY latest_post_at DESC, id ASC')
      .all()
      .map(threadFromRow);
  }

  async listPosts(threadId: number): Promise<Post[]> {
    return this.db
      .query<PostRow, [number]>('SELECT * FROM posts WHERE thread_id = ? ORDER BY created_at ASC, id ASC')
      .all(threadId)
      .map(postFromRow);
  }

  async getPost(threadId: number, postId: number): Promise<Post | null> {
    const row = this.db
      .query<PostRow, [number, number]>('SELECT * FROM posts WHERE thread_id = ? AND id = ?')
      .get(threadId, postId);
    return row ? postFromRow(row) : null;
  }

  async appendPost(threadId: number, post: Post): Promise<number> {
    this.db
      .query(`
        INSERT INTO posts (
          thread_id, name, email, email_hashed, website, parent, content,
          hidden, by_admin, receive_email, edit_key, created_at, updated_at,
          orig_content, avatar, rating
        )
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        threadId,
        post.name,
        post.email,
        post.emailHashed,
        post.website,
        post.parent,
        post.content,
        post.hidden ? 1 : 0,
        post.byAdmin ? 1 : 0,
        post.receiveEmail ? 1 : 0,
        post.editKey,
        post.createdAt,
        post.updatedAt,
        post.origContent,
        post.avatar,
        post.rating,
      );
    return (this.db.query('SELECT last_insert_rowid() AS id').get() as { id: number }).id;
  }

  async updatePost(threadId: number, post: Post): Promise<void> {
    this.db
      .query(`
        UPDATE posts
        SET name = ?, email = ?, email_hashed = ?, website = ?, parent = ?, content = ?,
            hidden = ?, by_admin = ?, receive_email = ?, edit_key = ?, created_at = ?,
            updated_at = ?, orig_content = ?, avatar = ?, rating = ?
        WHERE thread_id = ? AND id = ?
      `)
      .run(
        post.name,
        post.email,
        post.emailHashed,
        post.website,
        post.parent,
        post.content,
        post.hidden ? 1 : 0,
        post.byAdmin ? 1 : 0,
        post.receiveEmail ? 1 : 0,
        post.editKey,
        post.createdAt,
        post.updatedAt,
        post.origContent,
        post.avatar,
        post.rating,
        threadId,
        post.id,
      );
  }

  async countThreads(): Promise<number> {
    return this.db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM threads').get()!.count;
  }

  async countPosts(): Promise<number> {
    return this.db.query<{ count: number }, []>('SELECT COUNT(*) AS count FROM posts').get()!.count;
  }

  async getImportReceipt(packageDigest: string): Promise<ImportReceipt | null> {
    const row = this.db
      .query<ImportReceiptRow, [string]>('SELECT * FROM pomment_import_receipts WHERE package_digest = ?')
      .get(packageDigest);
    return row ? importReceiptFromRow(row) : null;
  }

  async insertImportReceipt(receipt: ImportReceipt): Promise<void> {
    this.db
      .query(`
        INSERT INTO pomment_import_receipts
          (package_digest, format_version, plan_digest, thread_count, comment_count, completed_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `)
      .run(
        receipt.packageDigest,
        receipt.formatVersion,
        receipt.planDigest,
        receipt.threadCount,
        receipt.commentCount,
        receipt.completedAt,
      );
  }
}
