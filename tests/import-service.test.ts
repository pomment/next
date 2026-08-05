import { describe, expect, test } from 'bun:test';
import {
  buildImportPreview,
  ConflictError,
  IMPORT_MAX_COMMENTS,
  type ImportPlan,
  type ImportReceipt,
  PommentCore,
  type Post,
  type StoragePort,
  type Thread,
  validateImportPackageV1,
} from '../src/core';
import { hashEmail } from '../src/core/support/email-hash';
import { buildPackage } from './import-fixture';

class MemoryStorage implements StoragePort {
  private threads = new Map<number, Thread>();
  private slugToThreadId = new Map<string, number>();
  private posts = new Map<number, Post[]>();
  private receipts = new Map<string, ImportReceipt>();
  private nextThreadId = 1;
  private nextPostId = 1;

  async transaction<T>(fn: (storage: StoragePort) => Promise<T>): Promise<T> {
    return fn(this);
  }

  async getThreadById(id: number): Promise<Thread | null> {
    return this.threads.get(id) ?? null;
  }

  async getThreadBySlug(slug: string): Promise<Thread | null> {
    const id = this.slugToThreadId.get(slug);
    return id ? (this.threads.get(id) ?? null) : null;
  }

  async createThread(thread: Thread): Promise<number> {
    const id = this.nextThreadId++;
    this.threads.set(id, { ...thread, id });
    this.slugToThreadId.set(thread.slug, id);
    this.posts.set(id, []);
    return id;
  }

  async updateThread(thread: Thread): Promise<void> {
    this.threads.set(thread.id, thread);
    this.slugToThreadId.set(thread.slug, thread.id);
  }

  async listThreads(): Promise<Thread[]> {
    return Array.from(this.threads.values());
  }

  async countThreads(): Promise<number> {
    return this.threads.size;
  }

  async listPosts(threadId: number): Promise<Post[]> {
    return this.posts.get(threadId) ?? [];
  }

  async getPost(threadId: number, postId: number): Promise<Post | null> {
    return (this.posts.get(threadId) ?? []).find((post) => post.id === postId) ?? null;
  }

  async appendPost(threadId: number, post: Post): Promise<number> {
    const id = this.nextPostId++;
    this.posts.set(threadId, [...(this.posts.get(threadId) ?? []), { ...post, id }]);
    return id;
  }

  async updatePost(threadId: number, post: Post): Promise<void> {
    this.posts.set(
      threadId,
      (this.posts.get(threadId) ?? []).map((item) => (item.id === post.id ? post : item)),
    );
  }

  async countPosts(): Promise<number> {
    let count = 0;
    for (const posts of this.posts.values()) {
      count += posts.length;
    }
    return count;
  }

  async getImportReceipt(packageDigest: string): Promise<ImportReceipt | null> {
    return this.receipts.get(packageDigest) ?? null;
  }

  async insertImportReceipt(receipt: ImportReceipt): Promise<void> {
    this.receipts.set(receipt.packageDigest, receipt);
  }
}

async function validatedSample() {
  return validateImportPackageV1(await buildPackage({}));
}

describe('previewImportPackage', () => {
  test('summarizes the plan without exposing private emails', async () => {
    const core = new PommentCore({ storage: new MemoryStorage() });
    const preview = await core.previewImportPackage(await validatedSample());

    expect(preview.format).toBe('pomment-import');
    expect(preview.version).toBe(1);
    expect(preview.threads).toBe(2);
    expect(preview.comments).toBe(3);
    expect(preview.roots).toBe(2);
    expect(preview.replies).toBe(1);
    expect(preview.visible).toBe(2);
    expect(preview.hidden).toBe(1);
    expect(preview.earliestCreatedAt).toBe(1_700_000_000_000);
    expect(preview.latestCreatedAt).toBe(1_700_000_100_000);
    expect(preview.target).toEqual({ empty: true, alreadyCompleted: false });
    expect(preview.unsupportedComments).toBe(0);
    expect(preview.excludedComments).toBe(0);
    expect(preview.idGeneration).toBe('pomment-generated-on-apply');

    const about = preview.perThread.find((thread) => thread.slug === 'about')!;
    expect(about).toMatchObject({ comments: 2, roots: 1, replies: 1, visible: 2, hidden: 0 });

    expect(JSON.stringify(preview)).not.toContain('alice@example.com');
  });

  test('reports normalization counts', async () => {
    const core = new PommentCore({ storage: new MemoryStorage() });
    const preview = await core.previewImportPackage(await validatedSample());
    expect(preview.normalization).toEqual({
      websitesCleared: 1,
      updatedAtDefaulted: 2,
      originalContentDefaulted: 2,
    });
  });

  test('summarizes the maximum supported comment count without argument overflow', async () => {
    const pkg = await validatedSample();
    const comment: ImportPlan['comments'][number] = {
      sourceId: 'scale-comment',
      threadSourceId: 'scale-thread',
      parentSourceId: null,
      name: 'Scale User',
      email: '',
      emailHashed: '',
      website: '',
      content: 'scale',
      origContent: 'scale',
      hidden: false,
      createdAt: 0,
      updatedAt: 0,
    };
    const comments = new Array<ImportPlan['comments'][number]>(IMPORT_MAX_COMMENTS).fill(comment);
    const plan: ImportPlan = {
      threads: [
        {
          sourceId: 'scale-thread',
          slug: 'scale-thread',
          url: '',
          title: 'Scale thread',
          locked: false,
          amount: IMPORT_MAX_COMMENTS,
          firstPostAt: 0,
          latestPostAt: 0,
        },
      ],
      comments,
      normalization: {
        websitesCleared: 0,
        updatedAtDefaulted: 0,
        originalContentDefaulted: 0,
      },
      configFingerprint: 'scale-config',
      planDigest: 'scale-plan',
    };

    const preview = buildImportPreview(pkg, plan, { empty: true, alreadyCompleted: false });

    expect(preview.comments).toBe(IMPORT_MAX_COMMENTS);
    expect(preview.roots).toBe(IMPORT_MAX_COMMENTS);
    expect(preview.replies).toBe(0);
    expect(preview.visible).toBe(IMPORT_MAX_COMMENTS);
    expect(preview.hidden).toBe(0);
    expect(preview.earliestCreatedAt).toBe(0);
    expect(preview.latestCreatedAt).toBe(0);
    expect(preview.perThread).toEqual([
      {
        sourceId: 'scale-thread',
        slug: 'scale-thread',
        title: 'Scale thread',
        comments: IMPORT_MAX_COMMENTS,
        roots: IMPORT_MAX_COMMENTS,
        replies: 0,
        visible: IMPORT_MAX_COMMENTS,
        hidden: 0,
      },
    ]);
    comments.length = 0;
  });
});

describe('applyImportPackage', () => {
  test('inserts threads and comments with Pomment-generated IDs and remapped parents', async () => {
    const storage = new MemoryStorage();
    const core = new PommentCore({ storage });
    const pkg = await validatedSample();

    const result = await core.applyImportPackage(pkg);
    expect(result.applied).toBe(true);
    expect(result.receipt.packageDigest).toBe(pkg.packageDigest);
    expect(result.receipt.threadCount).toBe(2);
    expect(result.receipt.commentCount).toBe(3);

    const about = await core.getThreadMetaBySlug('about');
    expect(about.amount).toBe(2);
    expect(about.firstPostAt).toBe(1_700_000_000_000);
    expect(about.latestPostAt).toBe(1_700_000_100_000);

    const hello = await core.getThreadMetaBySlug('hello-world');
    expect(hello.locked).toBe(true);
    expect(hello.amount).toBe(0);
    expect(hello.firstPostAt).toBe(1_700_000_050_000);
    expect(hello.latestPostAt).toBe(1_700_000_050_000);

    const posts = await core.listAllPostsById(about.id);
    const root = posts.find((post) => post.content === 'first comment')!;
    const reply = posts.find((post) => post.content === 'reply to first')!;
    expect(root.parent).toBe(0);
    expect(reply.parent).toBe(root.id);
    expect(root.id).not.toBe(10);
  });

  test('applies Pomment-owned security and privacy policy', async () => {
    const storage = new MemoryStorage();
    const core = new PommentCore({ storage });
    await core.applyImportPackage(await validatedSample());

    const about = await core.getThreadMetaBySlug('about');
    const posts = await core.listAllPostsById(about.id);
    const alice = posts.find((post) => post.name === 'Alice')!;
    const bob = posts.find((post) => post.name === 'Bob')!;

    for (const post of posts) {
      expect(post.editKey).toBe('');
      expect(post.receiveEmail).toBe(false);
      expect(post.byAdmin).toBe(false);
      expect(post.avatar).toBe('');
      expect(post.rating).toBe(0);
    }

    expect(alice.emailHashed).toBe(await hashEmail('alice@example.com', 'md5'));
    expect(alice.website).toBe('https://alice.example.com');
    expect(alice.origContent).toBe('first comment');
    expect(alice.updatedAt).toBe(alice.createdAt);
    expect(bob.website).toBe('');
    expect(bob.origContent).toBe('reply to first (before edit)');
    expect(bob.updatedAt).toBe(1_700_000_200_000);

    const hello = await core.getThreadMetaBySlug('hello-world');
    const anonymous = (await core.listAllPostsById(hello.id))[0];
    expect(anonymous.hidden).toBe(true);
    expect(anonymous.email).toBe('');
    expect((await core.listPublicPostsBySlug('hello-world')).post).toHaveLength(0);
  });

  test('replaying the same package is an idempotent no-op', async () => {
    const storage = new MemoryStorage();
    const core = new PommentCore({ storage });
    const pkg = await validatedSample();

    const first = await core.applyImportPackage(pkg);
    const second = await core.applyImportPackage(pkg);

    expect(second.applied).toBe(false);
    expect(second.receipt).toEqual(first.receipt);
    expect(await storage.countThreads()).toBe(2);
    expect(await storage.countPosts()).toBe(3);

    const preview = await core.previewImportPackage(pkg);
    expect(preview.target).toEqual({ empty: false, alreadyCompleted: true });
  });

  test('rejects a different package once the target is populated', async () => {
    const storage = new MemoryStorage();
    const core = new PommentCore({ storage });
    await core.applyImportPackage(await validatedSample());

    const other = await validateImportPackageV1(
      await buildPackage({ threads: [sampleThreadForConflict()], comments: [] }),
    );
    await expect(core.applyImportPackage(other)).rejects.toBeInstanceOf(ConflictError);
  });

  test('rejects apply into a target with existing user content', async () => {
    const storage = new MemoryStorage();
    const core = new PommentCore({ storage });
    await core.createUserPost({
      slug: 'existing',
      url: 'https://example.com/existing',
      title: 'Existing',
      name: 'User',
      email: 'user@example.com',
      content: 'already here',
    });

    await expect(core.applyImportPackage(await validatedSample())).rejects.toBeInstanceOf(ConflictError);
  });
});

function sampleThreadForConflict() {
  return {
    sourceId: 'foreign:page:other',
    slug: 'other',
    url: '',
    title: 'Other',
    locked: false,
  };
}
