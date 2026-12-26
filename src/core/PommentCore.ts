import { defaultCoreConfig, type PommentCoreConfig } from './domain/config';
import type { CreateAdminPostInput, CreateUserPostInput, EditPostInput, Post, PostListResult } from './domain/post';
import type { Thread, UpdateThreadInput } from './domain/thread';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from './errors';
import { buildImportPlan, buildImportPreview, type ImportPreviewV1 } from './import/plan';
import { POMMENT_IMPORT_VERSION, type ValidatedImportPackage } from './import/v1';
import type { ImportApplyResult, ImportReceipt } from './import/receipt';
import { InlineJobPort, type JobPort } from './ports/jobs';
import type { CaptchaPort } from './ports/captcha';
import type { StoragePort } from './ports/storage';
import { generateEditKey } from './support/edit-key';
import { hashEmail } from './support/email-hash';
import { toPublicPost } from './support/public-post';
import { isHttpUrl, sanitizeWebsite } from './support/website';

export interface PommentCoreDeps {
  storage: StoragePort;
  jobs?: JobPort;
  captcha?: CaptchaPort;
  config?: Partial<PommentCoreConfig>;
}

export class PommentCore {
  private readonly jobs: JobPort;
  private readonly config: PommentCoreConfig;

  constructor(private readonly deps: PommentCoreDeps) {
    this.jobs = deps.jobs ?? new InlineJobPort();
    this.config = { ...defaultCoreConfig, ...deps.config };
  }

  async getThreadMetaById(id: number): Promise<Thread> {
    const thread = await this.deps.storage.getThreadById(id);
    return thread ?? this.emptyThread({ id });
  }

  async getThreadMetaBySlug(slug: string): Promise<Thread> {
    const thread = await this.deps.storage.getThreadBySlug(slug);
    return thread ?? this.emptyThread({ slug });
  }

  async getThreadMetaBySlugs(slugs: string[]): Promise<Record<string, Thread>> {
    const out: Record<string, Thread> = {};
    for (const slug of slugs) {
      out[slug] = await this.getThreadMetaBySlug(slug);
    }
    return out;
  }

  async listPublicPostsById(threadId: number): Promise<PostListResult> {
    const thread = await this.deps.storage.getThreadById(threadId);
    if (!thread) {
      return {
        meta: this.emptyThread({ id: threadId }),
        post: [],
      };
    }

    const posts = await this.deps.storage.listPosts(threadId);
    return {
      meta: thread,
      post: posts.filter((post) => !post.hidden).map(toPublicPost),
    };
  }

  async listPublicPostsBySlug(slug: string): Promise<PostListResult> {
    const thread = await this.deps.storage.getThreadBySlug(slug);
    if (!thread) {
      return {
        meta: this.emptyThread({ slug }),
        post: [],
      };
    }

    return this.listPublicPostsById(thread.id);
  }

  async listAllPostsById(threadId: number): Promise<Post[]> {
    return this.deps.storage.listPosts(threadId);
  }

  async getPost(threadId: number, postId: number): Promise<Post> {
    const post = await this.deps.storage.getPost(threadId, postId);
    if (!post) {
      throw new NotFoundError('unable to find post');
    }
    return post;
  }

  async createUserPost(input: CreateUserPostInput): Promise<Post> {
    this.validateUserPostInput(input);

    const captchaEnabled = this.config.captcha.enabled && this.deps.captcha !== undefined;

    let createdThread: Thread | null = null;
    const post = await this.deps.storage.transaction(async (storage) => {
      let thread = await storage.getThreadBySlug(input.slug);
      if (!thread) {
        thread = {
          id: 0,
          slug: input.slug,
          url: input.url,
          title: input.title,
          firstPostAt: 0,
          latestPostAt: 0,
          amount: 0,
          locked: false,
        };
        thread.id = await storage.createThread(thread);
      } else if (thread.locked) {
        throw new ForbiddenError('thread is locked');
      }

      const now = Date.now();
      const post: Post = {
        id: 0,
        name: input.name,
        email: input.email,
        emailHashed: await hashEmail(input.email, this.config.avatarHash),
        website: sanitizeWebsite(input.website),
        parent: input.parent ?? 0,
        content: input.content,
        hidden: this.config.moderationInitiallyHidden || captchaEnabled,
        byAdmin: false,
        receiveEmail: input.receiveEmail ?? false,
        editKey: generateEditKey(),
        createdAt: now,
        updatedAt: now,
        origContent: input.content,
        avatar: '',
        rating: 0,
      };

      post.id = await storage.appendPost(thread.id, post);
      createdThread = await this.refreshThreadMetaWithStorage(storage, thread.id);
      return post;
    });

    if (captchaEnabled) {
      void this.verifyCaptchaAsync(post, createdThread!.id, input.challengeResponse);
    }

    await this.jobs.dispatch('post.created', {
      post,
      thread: createdThread,
      challengeResponse: input.challengeResponse,
    });
    return post;
  }

  private async verifyCaptchaAsync(post: Post, threadId: number, challengeResponse?: string): Promise<void> {
    const captcha = this.deps.captcha;
    if (!captcha) {
      return;
    }
    const result = await captcha.verify(challengeResponse ?? '');
    console.log(
      JSON.stringify({
        scope: 'captcha',
        postId: post.id,
        threadId,
        passed: result.passed,
        score: result.score ?? null,
        hasToken: challengeResponse !== undefined && challengeResponse !== '',
      }),
    );
    await this.deps.storage.transaction(async (storage) => {
      // An admin edit or a backup restore may have changed or removed the post during verification.
      const current = await storage.getPost(threadId, post.id);
      if (!current) {
        return;
      }
      await storage.updatePost(threadId, {
        ...current,
        hidden: false,
        rating: result.score ?? 0,
      });
      await this.refreshThreadMetaWithStorage(storage, threadId);
    });
  }

  async createAdminPost(input: CreateAdminPostInput): Promise<Post> {
    this.validateAdminPostInput(input);

    return this.deps.storage.transaction(async (storage) => {
      const thread = await storage.getThreadById(input.threadId);
      if (!thread) {
        throw new NotFoundError('thread not found');
      }

      const now = Date.now();
      const post: Post = {
        id: 0,
        name: input.name,
        email: input.email,
        emailHashed: await hashEmail(input.email, this.config.avatarHash),
        website: '',
        parent: input.parent ?? 0,
        content: input.content,
        hidden: false,
        byAdmin: true,
        receiveEmail: false,
        editKey: '',
        createdAt: now,
        updatedAt: now,
        origContent: input.content,
        avatar: '',
        rating: 0,
      };

      post.id = await storage.appendPost(thread.id, post);
      await this.refreshThreadMetaWithStorage(storage, thread.id);
      return post;
    });
  }

  async editPost(input: EditPostInput): Promise<Post> {
    this.validateAdminEditPostInput(input);

    return this.deps.storage.transaction(async (storage) => {
      const existing = await storage.getPost(input.threadId, input.id);
      if (!existing) {
        throw new NotFoundError('unable to find post');
      }

      const updated: Post = {
        ...existing,
        name: input.name,
        email: input.email,
        emailHashed:
          input.email === existing.email ? existing.emailHashed : await hashEmail(input.email, this.config.avatarHash),
        website: sanitizeWebsite(input.website),
        content: input.content,
        hidden: input.hidden,
        receiveEmail: input.receiveEmail,
        byAdmin: input.byAdmin,
        updatedAt: input.alterEditTime === false ? existing.updatedAt : Date.now(),
      };

      await storage.updatePost(input.threadId, updated);
      await this.refreshThreadMetaWithStorage(storage, input.threadId);
      return updated;
    });
  }

  async refreshThreadMeta(threadId: number): Promise<Thread> {
    return this.deps.storage.transaction((storage) => this.refreshThreadMetaWithStorage(storage, threadId));
  }

  async refreshAllThreadMeta(): Promise<void> {
    const threads = await this.deps.storage.listThreads();
    for (const thread of threads) {
      await this.refreshThreadMeta(thread.id);
    }
  }

  async listThreads(): Promise<Thread[]> {
    return this.deps.storage.listThreads();
  }

  async previewImportPackage(pkg: ValidatedImportPackage): Promise<ImportPreviewV1> {
    const plan = await buildImportPlan(pkg, { avatarHash: this.config.avatarHash });
    const [threadCount, postCount, receipt] = await Promise.all([
      this.deps.storage.countThreads(),
      this.deps.storage.countPosts(),
      this.deps.storage.getImportReceipt(pkg.packageDigest),
    ]);
    return buildImportPreview(pkg, plan, {
      empty: threadCount === 0 && postCount === 0,
      alreadyCompleted: receipt !== null,
    });
  }

  async applyImportPackage(pkg: ValidatedImportPackage): Promise<ImportApplyResult> {
    return this.deps.storage.transaction(async (storage) => {
      const existing = await storage.getImportReceipt(pkg.packageDigest);
      if (existing) {
        return { receipt: existing, applied: false };
      }
      const threadCount = await storage.countThreads();
      const postCount = await storage.countPosts();
      if (threadCount !== 0 || postCount !== 0) {
        throw new ConflictError('import target is not empty');
      }

      const plan = await buildImportPlan(pkg, { avatarHash: this.config.avatarHash });

      const threadIds = new Map<string, number>();
      for (const thread of plan.threads) {
        const id = await storage.createThread({
          id: 0,
          slug: thread.slug,
          url: thread.url,
          title: thread.title,
          locked: thread.locked,
          amount: 0,
          firstPostAt: 0,
          latestPostAt: 0,
        });
        threadIds.set(thread.sourceId, id);
      }

      const postIds = new Map<string, number>();
      const inserted = new Map<string, Post>();
      for (const comment of plan.comments) {
        const post: Post = {
          id: 0,
          name: comment.name,
          email: comment.email,
          emailHashed: comment.emailHashed,
          website: comment.website,
          parent: 0,
          content: comment.content,
          hidden: comment.hidden,
          byAdmin: false,
          receiveEmail: false,
          editKey: '',
          createdAt: comment.createdAt,
          updatedAt: comment.updatedAt,
          origContent: comment.origContent,
          avatar: '',
          rating: 0,
        };
        const id = await storage.appendPost(threadIds.get(comment.threadSourceId)!, post);
        postIds.set(comment.sourceId, id);
        inserted.set(comment.sourceId, { ...post, id });
      }

      for (const comment of plan.comments) {
        if (comment.parentSourceId !== null) {
          const post = inserted.get(comment.sourceId)!;
          await storage.updatePost(threadIds.get(comment.threadSourceId)!, {
            ...post,
            parent: postIds.get(comment.parentSourceId)!,
          });
        }
      }

      for (const thread of plan.threads) {
        await storage.updateThread({
          id: threadIds.get(thread.sourceId)!,
          slug: thread.slug,
          url: thread.url,
          title: thread.title,
          locked: thread.locked,
          amount: thread.amount,
          firstPostAt: thread.firstPostAt,
          latestPostAt: thread.latestPostAt,
        });
      }

      const receipt: ImportReceipt = {
        packageDigest: pkg.packageDigest,
        formatVersion: POMMENT_IMPORT_VERSION,
        planDigest: plan.planDigest,
        threadCount: plan.threads.length,
        commentCount: plan.comments.length,
        completedAt: Date.now(),
      };
      await storage.insertImportReceipt(receipt);
      return { receipt, applied: true };
    });
  }

  async updateThreadMeta(input: UpdateThreadInput): Promise<Thread> {
    this.validateUpdateThreadInput(input);
    if (input.url && !isHttpUrl(input.url)) {
      throw new ValidationError('thread URL must be a valid http or https URL');
    }

    return this.deps.storage.transaction(async (storage) => {
      const thread = await storage.getThreadById(input.id);
      if (!thread) {
        throw new NotFoundError('thread not found');
      }
      const conflictingThread = await storage.getThreadBySlug(input.slug);
      if (conflictingThread && conflictingThread.id !== input.id) {
        throw new ConflictError('thread slug already exists');
      }

      const updated = {
        ...thread,
        title: input.title,
        slug: input.slug,
        url: input.url,
        locked: input.locked,
      };
      await storage.updateThread(updated);
      return updated;
    });
  }

  private async refreshThreadMetaWithStorage(storage: StoragePort, threadId: number): Promise<Thread> {
    const thread = await storage.getThreadById(threadId);
    if (!thread) {
      throw new NotFoundError('thread not found');
    }

    const posts = await storage.listPosts(threadId);
    const visiblePosts = posts.filter((post) => !post.hidden);
    const createdAtValues = posts.map((post) => post.createdAt);
    const updated: Thread = {
      ...thread,
      amount: visiblePosts.length,
      firstPostAt: createdAtValues.length ? Math.min(...createdAtValues) : 0,
      latestPostAt: createdAtValues.length ? Math.max(...createdAtValues) : 0,
    };

    await storage.updateThread(updated);
    return updated;
  }

  private emptyThread(seed: Partial<Pick<Thread, 'id' | 'slug'>>): Thread {
    return {
      id: seed.id ?? 0,
      slug: seed.slug ?? '',
      url: '',
      title: '',
      firstPostAt: 0,
      latestPostAt: 0,
      amount: 0,
      locked: false,
    };
  }

  private validateUserPostInput(input: CreateUserPostInput): void {
    if (!input.slug || !input.url || !input.title || !input.name || !input.email || !input.content) {
      throw new ValidationError('missing required comment fields');
    }
    if (!isHttpUrl(input.url)) {
      throw new ValidationError('thread URL must be a valid http or https URL');
    }
  }

  private validateAdminPostInput(input: CreateAdminPostInput): void {
    if (!input.threadId || !input.name || !input.email || !input.content) {
      throw new ValidationError('missing required admin comment fields');
    }
  }

  private validateAdminEditPostInput(input: EditPostInput): void {
    if (
      !Number.isSafeInteger(input.id) ||
      input.id <= 0 ||
      typeof input.name !== 'string' ||
      !input.name.trim() ||
      typeof input.email !== 'string' ||
      !input.email.trim() ||
      typeof input.website !== 'string' ||
      typeof input.content !== 'string' ||
      !input.content.trim() ||
      typeof input.hidden !== 'boolean' ||
      typeof input.receiveEmail !== 'boolean' ||
      typeof input.byAdmin !== 'boolean'
    ) {
      throw new ValidationError('invalid admin comment fields');
    }
  }

  private validateUpdateThreadInput(input: UpdateThreadInput): void {
    if (
      !Number.isSafeInteger(input.id) ||
      input.id <= 0 ||
      typeof input.title !== 'string' ||
      !input.title.trim() ||
      typeof input.slug !== 'string' ||
      !input.slug.trim() ||
      typeof input.url !== 'string' ||
      typeof input.locked !== 'boolean'
    ) {
      throw new ValidationError('invalid thread fields');
    }
  }
}
