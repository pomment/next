import type { Thread } from './thread';

export interface Post {
  id: number;
  name: string;
  email: string;
  emailHashed: string;
  website: string;
  parent: number;
  content: string;
  hidden: boolean;
  byAdmin: boolean;
  receiveEmail: boolean;
  editKey: string;
  createdAt: number;
  updatedAt: number;
  origContent: string;
  avatar: string;
  rating: number;
}

export interface PublicPost {
  id: number;
  name: string;
  emailHashed: string;
  website: string;
  parent: number;
  content: string;
  hidden: boolean;
  byAdmin: boolean;
  createdAt: number;
  updatedAt: number;
  avatar: string;
}

export interface CreateUserPostInput {
  slug: string;
  url: string;
  title: string;
  parent?: number;
  name: string;
  email: string;
  website?: string;
  content: string;
  receiveEmail?: boolean;
  challengeResponse?: string;
}

export interface CreateAdminPostInput {
  threadId: number;
  name: string;
  email: string;
  parent?: number;
  content: string;
}

export interface AdminEditPostInput {
  id: number;
  name: string;
  email: string;
  website: string;
  content: string;
  hidden: boolean;
  receiveEmail: boolean;
  byAdmin: boolean;
}

export interface EditPostInput extends AdminEditPostInput {
  threadId: number;
  alterEditTime?: boolean;
}

export interface PostListResult {
  meta: Thread;
  post: PublicPost[];
}
