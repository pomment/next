import type { Post } from '../domain/post';
import type { Thread } from '../domain/thread';
import type { ImportReceipt } from '../import/receipt';

export interface StoragePort {
  transaction<T>(fn: (storage: StoragePort) => Promise<T>): Promise<T>;

  getThreadById(id: number): Promise<Thread | null>;
  getThreadBySlug(slug: string): Promise<Thread | null>;
  createThread(thread: Thread): Promise<number>;
  updateThread(thread: Thread): Promise<void>;
  listThreads(): Promise<Thread[]>;
  countThreads(): Promise<number>;

  listPosts(threadId: number): Promise<Post[]>;
  getPost(threadId: number, postId: number): Promise<Post | null>;
  appendPost(threadId: number, post: Post): Promise<number>;
  updatePost(threadId: number, post: Post): Promise<void>;
  countPosts(): Promise<number>;

  getImportReceipt(packageDigest: string): Promise<ImportReceipt | null>;
  insertImportReceipt(receipt: ImportReceipt): Promise<void>;
}
