import type { Post } from './domain/post';
import type { Thread } from './domain/thread';
import { ValidationError } from './errors';

export const BACKUP_THREADS_FILE = 'threads.jsonl';
export const BACKUP_POSTS_FILE = 'posts.jsonl';

export interface BackupPost extends Post {
  threadId: number;
}

export interface BackupData {
  threads: Thread[];
  posts: BackupPost[];
}

export interface BackupRestoreResult {
  threadCount: number;
  postCount: number;
}

export interface BackupRestorePort {
  replaceAll(data: BackupData): Promise<BackupRestoreResult>;
}

type FieldKind = 'id' | 'integer' | 'number' | 'string' | 'boolean';

const threadFields = {
  id: 'id',
  slug: 'string',
  url: 'string',
  title: 'string',
  firstPostAt: 'integer',
  latestPostAt: 'integer',
  amount: 'integer',
  locked: 'boolean',
} as const satisfies Record<keyof Thread, FieldKind>;

const postFields = {
  threadId: 'id',
  id: 'id',
  name: 'string',
  email: 'string',
  emailHashed: 'string',
  website: 'string',
  parent: 'integer',
  content: 'string',
  hidden: 'boolean',
  byAdmin: 'boolean',
  receiveEmail: 'boolean',
  editKey: 'string',
  createdAt: 'integer',
  updatedAt: 'integer',
  origContent: 'string',
  avatar: 'string',
  rating: 'number',
} as const satisfies Record<keyof BackupPost, FieldKind>;

export function parseBackup(threadsText: string, postsText: string): BackupData {
  const threads = parseJsonl(threadsText, BACKUP_THREADS_FILE, threadFields) as unknown as Thread[];
  const posts = parseJsonl(postsText, BACKUP_POSTS_FILE, postFields) as unknown as BackupPost[];

  const threadIds = new Set<number>();
  const slugs = new Set<string>();
  for (const thread of threads) {
    if (threadIds.has(thread.id)) throw new ValidationError(`${BACKUP_THREADS_FILE}: duplicate id ${thread.id}`);
    if (slugs.has(thread.slug)) throw new ValidationError(`${BACKUP_THREADS_FILE}: duplicate slug ${thread.slug}`);
    threadIds.add(thread.id);
    slugs.add(thread.slug);
  }
  const postIds = new Set<number>();
  for (const post of posts) {
    if (postIds.has(post.id)) throw new ValidationError(`${BACKUP_POSTS_FILE}: duplicate id ${post.id}`);
    if (!threadIds.has(post.threadId)) {
      throw new ValidationError(`${BACKUP_POSTS_FILE}: post ${post.id} references missing thread ${post.threadId}`);
    }
    postIds.add(post.id);
  }
  return { threads, posts };
}

function parseJsonl(text: string, file: string, fields: Record<string, FieldKind>): Record<string, unknown>[] {
  const records: Record<string, unknown>[] = [];
  const lines = text.split('\n');
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim();
    if (!line) continue;
    const where = `${file} line ${index + 1}`;
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new ValidationError(`${where}: invalid JSON`);
    }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      throw new ValidationError(`${where}: expected a JSON object`);
    }
    const source = value as Record<string, unknown>;
    const record: Record<string, unknown> = {};
    for (const [name, kind] of Object.entries(fields)) {
      if (!matchesKind(source[name], kind)) throw new ValidationError(`${where}: ${name} must be ${describe(kind)}`);
      record[name] = source[name];
    }
    records.push(record);
  }
  return records;
}

function matchesKind(value: unknown, kind: FieldKind): boolean {
  switch (kind) {
    case 'id':
      return Number.isSafeInteger(value) && (value as number) >= 1;
    case 'integer':
      return Number.isSafeInteger(value) && (value as number) >= 0;
    case 'number':
      return typeof value === 'number' && Number.isFinite(value);
    case 'string':
      return typeof value === 'string';
    case 'boolean':
      return typeof value === 'boolean';
  }
}

function describe(kind: FieldKind): string {
  switch (kind) {
    case 'id':
      return 'a positive integer';
    case 'integer':
      return 'a non-negative integer';
    case 'number':
      return 'a finite number';
    case 'string':
      return 'a string';
    case 'boolean':
      return 'a boolean';
  }
}
