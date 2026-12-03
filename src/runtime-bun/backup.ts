import { Database } from 'bun:sqlite';
import { mkdir, open } from 'node:fs/promises';
import { join } from 'node:path';
import { BACKUP_POSTS_FILE, BACKUP_THREADS_FILE, type BackupRestoreResult } from '../core/backup';
import { type PostRow, postFromRow, type ThreadRow, threadFromRow } from './sqlite/rows';

export interface BunSqliteBackupExportOptions {
  databasePath: string;
  outputDirectory: string;
}

export async function exportBunSqliteBackup(options: BunSqliteBackupExportOptions): Promise<BackupRestoreResult> {
  await mkdir(options.outputDirectory, { recursive: true });
  const db = new Database(options.databasePath, { readonly: true });
  try {
    // One read transaction keeps threads.jsonl and posts.jsonl from the same snapshot.
    db.exec('BEGIN');
    try {
      const threadCount = await writeJsonl(
        join(options.outputDirectory, BACKUP_THREADS_FILE),
        db.query<ThreadRow, []>('SELECT * FROM threads ORDER BY id ASC').iterate(),
        (row) => threadFromRow(row),
      );
      const postCount = await writeJsonl(
        join(options.outputDirectory, BACKUP_POSTS_FILE),
        db.query<PostRow, []>('SELECT * FROM posts ORDER BY id ASC').iterate(),
        (row) => ({ threadId: row.thread_id, ...postFromRow(row) }),
      );
      return { threadCount, postCount };
    } finally {
      db.exec('COMMIT');
    }
  } finally {
    db.close();
  }
}

async function writeJsonl<T>(path: string, rows: Iterable<T>, toRecord: (row: T) => unknown): Promise<number> {
  const file = await open(path, 'w');
  let count = 0;
  let chunk = '';
  try {
    for (const row of rows) {
      chunk += `${JSON.stringify(toRecord(row))}\n`;
      count++;
      if (chunk.length >= 1024 * 1024) {
        await file.write(chunk);
        chunk = '';
      }
    }
    if (chunk) await file.write(chunk);
  } finally {
    await file.close();
  }
  return count;
}
