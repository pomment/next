import type { Post } from '../../core/domain/post';
import type { Thread } from '../../core/domain/thread';
import type { ImportReceipt } from '../../core/import/receipt';

export interface ImportReceiptRow {
  package_digest: string;
  format_version: number;
  plan_digest: string;
  thread_count: number;
  comment_count: number;
  completed_at: number;
}

export function importReceiptFromRow(row: ImportReceiptRow): ImportReceipt {
  return {
    packageDigest: row.package_digest,
    formatVersion: row.format_version,
    planDigest: row.plan_digest,
    threadCount: row.thread_count,
    commentCount: row.comment_count,
    completedAt: row.completed_at,
  };
}

export interface ThreadRow {
  id: number;
  slug: string;
  url: string;
  title: string;
  first_post_at: number;
  latest_post_at: number;
  amount: number;
  locked: number;
}

export interface PostRow {
  id: number;
  thread_id: number;
  name: string;
  email: string;
  email_hashed: string;
  website: string;
  parent: number;
  content: string;
  hidden: number;
  by_admin: number;
  receive_email: number;
  edit_key: string;
  created_at: number;
  updated_at: number;
  orig_content: string;
  avatar: string;
  rating: number;
}

export function threadFromRow(row: ThreadRow): Thread {
  return {
    id: row.id,
    slug: row.slug,
    url: row.url,
    title: row.title,
    firstPostAt: row.first_post_at,
    latestPostAt: row.latest_post_at,
    amount: row.amount,
    locked: row.locked === 1,
  };
}

export function postFromRow(row: PostRow): Post {
  return {
    id: row.id,
    name: row.name,
    email: row.email,
    emailHashed: row.email_hashed,
    website: row.website,
    parent: row.parent,
    content: row.content,
    hidden: row.hidden === 1,
    byAdmin: row.by_admin === 1,
    receiveEmail: row.receive_email === 1,
    editKey: row.edit_key,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    origContent: row.orig_content,
    avatar: row.avatar,
    rating: row.rating,
  };
}
