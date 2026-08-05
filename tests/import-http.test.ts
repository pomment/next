import { describe, expect, test } from 'bun:test';
import {
  AdminAuth,
  type AdminPasswordVerifier,
  type ImportApplyResult,
  type ImportDiagnostic,
  type ImportPreviewV1,
  type ImportReceipt,
  PommentCore,
  type Post,
  type StoragePort,
  type Thread,
} from '../src/core';
import { createHandler, IMPORT_HANDLE_TTL_MS } from '../src/entry-bun/routes';
import { MemoryAdminAuthStore } from '../src/runtime-bun';
import { IMPORT_ZIP_MAX_ARCHIVE_BYTES, writeImportPackageZip } from '../src/runtime-bun/import-package/zip';
import { buildPackage } from './import-fixture';

const origin = 'https://admin.example.com';

class PasswordVerifier implements AdminPasswordVerifier {
  async verify(password: string): Promise<boolean> {
    return password === 'correct horse battery staple';
  }
}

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

interface PreviewData {
  handle: string;
  handleExpiresAt: number;
  preview: ImportPreviewV1;
}

interface Envelope<T> {
  code: number;
  data: T;
  diagnostics?: ImportDiagnostic[];
}

function setup() {
  const store = new MemoryAdminAuthStore();
  const auth = new AdminAuth({
    passwordVerifier: new PasswordVerifier(),
    sessionStore: store,
    loginAttemptStore: store,
    authVersion: 'version-1',
  });
  const core = new PommentCore({ storage: new MemoryStorage() });
  const rawHandler = createHandler(core, { adminAuth: auth, adminOrigin: origin });
  return (request: Request) => rawHandler(request, { clientIp: '192.0.2.10' });
}

async function login(handler: (request: Request) => Promise<Response>): Promise<string> {
  const response = await handler(
    new Request(`${origin}/api/admin/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', origin },
      body: JSON.stringify({ password: 'correct horse battery staple' }),
    }),
  );
  expect(response.status).toBe(200);
  return (response.headers.get('set-cookie') ?? '').split(';', 1)[0];
}

function adminPost(
  path: string,
  cookie: string,
  body: Uint8Array<ArrayBuffer>,
  headers: Record<string, string> = {},
): Request {
  return new Request(`${origin}${path}`, {
    method: 'POST',
    headers: { cookie, origin, ...headers },
    body,
  });
}

async function sampleZip(): Promise<Uint8Array<ArrayBuffer>> {
  const { manifestBytes, commentsBytes } = await buildPackage({});
  return writeImportPackageZip({ manifestBytes, commentsBytes });
}

async function previewPackage(
  handler: (request: Request) => Promise<Response>,
  cookie: string,
  zip: Uint8Array<ArrayBuffer>,
): Promise<PreviewData> {
  const response = await handler(adminPost('/api/admin/import/preview', cookie, zip));
  expect(response.status).toBe(200);
  const envelope = (await response.json()) as Envelope<PreviewData>;
  return envelope.data;
}

describe('import HTTP routes', () => {
  test('requires authentication and a matching origin', async () => {
    const handler = setup();
    const zip = await sampleZip();

    const unauthenticated = await handler(
      new Request(`${origin}/api/admin/import/preview`, { method: 'POST', headers: { origin }, body: zip }),
    );
    expect(unauthenticated.status).toBe(401);

    const cookie = await login(handler);
    const wrongOrigin = await handler(
      new Request(`${origin}/api/admin/import/preview`, {
        method: 'POST',
        headers: { cookie, origin: 'https://attacker.example' },
        body: zip,
      }),
    );
    expect(wrongOrigin.status).toBe(403);
  });

  test('previews a valid package and mints a handle', async () => {
    const handler = setup();
    const cookie = await login(handler);

    const response = await handler(adminPost('/api/admin/import/preview', cookie, await sampleZip()));
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const envelope = (await response.json()) as Envelope<PreviewData>;
    expect(envelope.code).toBe(200);
    expect(typeof envelope.data.handle).toBe('string');
    expect(envelope.data.handleExpiresAt).toBeGreaterThan(Date.now());
    expect(envelope.data.handleExpiresAt).toBeLessThanOrEqual(Date.now() + IMPORT_HANDLE_TTL_MS);
    expect(envelope.data.preview.threads).toBe(2);
    expect(envelope.data.preview.comments).toBe(3);
    expect(envelope.data.preview.target).toEqual({ empty: true, alreadyCompleted: false });
  });

  test('enforces the whole-archive upload limit exactly', async () => {
    const handler = setup();
    const cookie = await login(handler);
    const body = new Uint8Array([0]);

    const oversized = await handler(
      adminPost('/api/admin/import/preview', cookie, body, {
        'content-length': String(IMPORT_ZIP_MAX_ARCHIVE_BYTES + 1),
      }),
    );
    expect(oversized.status).toBe(413);

    const atLimit = await handler(
      adminPost('/api/admin/import/preview', cookie, body, {
        'content-length': String(IMPORT_ZIP_MAX_ARCHIVE_BYTES),
      }),
    );
    expect(atLimit.status).toBe(400);
    const envelope = (await atLimit.json()) as Envelope<null>;
    expect(envelope.diagnostics?.[0].code).toBe('archive.structure');
  });

  test('rejects apply without a handle or with an unknown handle', async () => {
    const handler = setup();
    const cookie = await login(handler);
    const zip = await sampleZip();

    const missing = await handler(adminPost('/api/admin/import/apply', cookie, zip));
    expect(missing.status).toBe(400);

    const unknown = await handler(
      adminPost('/api/admin/import/apply', cookie, zip, { 'x-pomment-import-handle': crypto.randomUUID() }),
    );
    expect(unknown.status).toBe(409);
  });

  test('applies a previewed package and replays it idempotently', async () => {
    const handler = setup();
    const cookie = await login(handler);
    const zip = await sampleZip();

    const first = await previewPackage(handler, cookie, zip);
    const applied = await handler(
      adminPost('/api/admin/import/apply', cookie, zip, { 'x-pomment-import-handle': first.handle }),
    );
    expect(applied.status).toBe(200);
    const appliedEnvelope = (await applied.json()) as Envelope<ImportApplyResult>;
    expect(appliedEnvelope.data.applied).toBe(true);
    expect(appliedEnvelope.data.receipt.threadCount).toBe(2);
    expect(appliedEnvelope.data.receipt.commentCount).toBe(3);

    const reused = await handler(
      adminPost('/api/admin/import/apply', cookie, zip, { 'x-pomment-import-handle': first.handle }),
    );
    expect(reused.status).toBe(409);

    const second = await previewPackage(handler, cookie, zip);
    expect(second.preview.target).toEqual({ empty: false, alreadyCompleted: true });
    const replayed = await handler(
      adminPost('/api/admin/import/apply', cookie, zip, { 'x-pomment-import-handle': second.handle }),
    );
    expect(replayed.status).toBe(200);
    const replayedEnvelope = (await replayed.json()) as Envelope<ImportApplyResult>;
    expect(replayedEnvelope.data.applied).toBe(false);
    expect(replayedEnvelope.data.receipt).toEqual(appliedEnvelope.data.receipt);
  });

  test('rejects apply when the uploaded package differs from the preview', async () => {
    const handler = setup();
    const cookie = await login(handler);

    const first = await previewPackage(handler, cookie, await sampleZip());
    const other = await writeImportPackageZip(
      await buildPackage({
        threads: [{ sourceId: 'foreign:page:other', slug: 'other', url: '', title: 'Other', locked: false }],
        comments: [],
      }),
    );
    const mismatched = await handler(
      adminPost('/api/admin/import/apply', cookie, other, { 'x-pomment-import-handle': first.handle }),
    );
    expect(mismatched.status).toBe(409);
  });

  test('rejects an invalid archive with diagnostics', async () => {
    const handler = setup();
    const cookie = await login(handler);

    const response = await handler(
      adminPost('/api/admin/import/preview', cookie, new TextEncoder().encode('this is not a zip archive')),
    );
    expect(response.status).toBe(400);
    const envelope = (await response.json()) as Envelope<null>;
    expect(envelope.code).toBe(400);
    expect(envelope.data).toBeNull();
    expect(Array.isArray(envelope.diagnostics)).toBe(true);
    expect(envelope.diagnostics!.length).toBeGreaterThan(0);
    expect(envelope.diagnostics![0].file).toBe('archive');
  });
});
