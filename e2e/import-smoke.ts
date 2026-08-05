import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AdminAuth, PommentCore, type ImportApplyResult, type ImportPreviewV1 } from '../src/core/index';
import { createHandler } from '../src/entry-bun/routes';
import { BunAdminPasswordVerifier, BunSqliteStorage, MemoryAdminAuthStore } from '../src/runtime-bun/index';

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) {
    throw new Error(`assertion failed: ${message}`);
  }
}

const dir = mkdtempSync(join(tmpdir(), 'pomment-import-smoke-'));
const workDir = join(dir, 'work');
const zipPath = join(dir, 'pomment-import.zip');

const foreignSource = {
  site: 'site-1',
  page: { id: 42, link: 'https://blog.example.com/2024/hello-world', title: 'Hello World' },
  comments: [
    {
      comment_ID: '1001',
      comment_post_ID: '42',
      comment_parent: '0',
      comment_author: 'Alice',
      comment_author_email: 'alice@example.com',
      comment_author_url: 'https://alice.example.com',
      comment_content: 'first comment from the old site',
      comment_approved: '1',
      comment_date_gmt: '2024-01-02 03:04:05',
    },
    {
      comment_ID: '1002',
      comment_post_ID: '42',
      comment_parent: '1001',
      comment_author: '',
      comment_author_email: '',
      comment_author_url: 'not-a-url',
      comment_content: 'anonymous reply',
      comment_approved: '1',
      comment_date_gmt: '2024-01-02 04:05:06',
    },
    {
      comment_ID: '1003',
      comment_post_ID: '42',
      comment_parent: '0',
      comment_author: 'Spammer',
      comment_author_email: 'spam@example.com',
      comment_author_url: '',
      comment_content: 'held for moderation',
      comment_approved: '0',
      comment_date_gmt: '2024-01-03 05:06:07',
    },
  ],
};

function runTool(script: string, args: string[]): { status: number; stdout: string; stderr: string } {
  const result = Bun.spawnSync(['bun', 'run', script, ...args], { cwd: join(import.meta.dir, '..') });
  return {
    status: result.exitCode,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

async function main() {
  const storage = new BunSqliteStorage({ filename: join(dir, 'pomment.db') });
  const core = new PommentCore({ storage });
  const passwordHash =
    '$argon2id$v=19$m=65536,t=2,p=1$tyQOWKNcs1KKzWRKY7mxeybWiZipXV0MCRqTWswH3vI$hc3lPY7HeprGEZNECMxEAXlCG1g8+XD1jrb/lVeBYno';
  const authStore = new MemoryAdminAuthStore();
  const adminAuth = new AdminAuth({
    passwordVerifier: new BunAdminPasswordVerifier(passwordHash),
    sessionStore: authStore,
    loginAttemptStore: authStore,
    authVersion: 'import-smoke',
  });
  const rawHandler = createHandler(core, { adminAuth, adminOrigin: 'http://localhost', secureAdminCookie: false });
  const handler = (request: Request) => rawHandler(request, { clientIp: '127.0.0.1' });

  let passed = 0;
  async function scenario(name: string, fn: () => Promise<void>): Promise<void> {
    try {
      await fn();
      passed++;
      console.log(`  ok ${name}`);
    } catch (error) {
      console.error(`  FAIL ${name}`);
      console.error(`     ${(error as Error).message}`);
      throw error;
    }
  }

  const base = 'http://localhost';
  let adminCookie = '';
  function adminZipPost(path: string, body: Uint8Array<ArrayBuffer>, headers: Record<string, string> = {}): Request {
    return new Request(`${base}${path}`, {
      method: 'POST',
      headers: { cookie: adminCookie, origin: base, 'content-type': 'application/zip', ...headers },
      body,
    });
  }

  try {
    console.log('Pomment import end-to-end smoke\n');

    await scenario('converter maps a foreign export into a working directory', async () => {
      await Bun.write(join(workDir, 'source.json'), JSON.stringify(foreignSource, null, 2));

      const threadSourceId = `wordpress:${foreignSource.site}:post:${foreignSource.page.id}`;
      const comments = foreignSource.comments.map((comment) => ({
        sourceId: `wordpress:${foreignSource.site}:comment:${comment.comment_ID}`,
        threadSourceId,
        parentSourceId: comment.comment_parent === '0' ? null : `wordpress:${foreignSource.site}:comment:${comment.comment_parent}`,
        author: {
          kind: 'commenter' as const,
          name: comment.comment_author === '' ? '匿名用户' : comment.comment_author,
          email: comment.comment_author_email,
          website: comment.comment_author_url === '' ? null : comment.comment_author_url,
        },
        content: comment.comment_content,
        originalContent: null,
        moderation: (comment.comment_approved === '1' ? 'visible' : 'hidden') as 'visible' | 'hidden',
        createdAt: Date.parse(`${comment.comment_date_gmt.replace(' ', 'T')}Z`),
        updatedAt: null,
      }));

      // the converter's declared counts/checksum are placeholders; package.ts must recompute them
      const manifest = {
        format: 'pomment-import',
        version: 1,
        generator: { name: 'import-smoke-converter', version: '1.0.0' },
        source: { format: 'wordpress-xml', commentCount: comments.length },
        counts: { threads: 1, comments: 0, unsupportedComments: 0, excludedComments: 0 },
        comments: { path: 'comments.jsonl', sha256: '0'.repeat(64) },
        threads: [
          {
            sourceId: threadSourceId,
            slug: 'hello-world',
            url: foreignSource.page.link,
            title: foreignSource.page.title,
            locked: false,
          },
        ],
      };
      await Bun.write(join(workDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
      await Bun.write(
        join(workDir, 'comments.jsonl'),
        `${comments.map((comment) => JSON.stringify(comment)).join('\n')}\n`,
      );
    });

    let packageDigest = '';

    await scenario('package.ts canonicalizes, recomputes, and writes the ZIP', async () => {
      const packaged = runTool('skills/pomment-import/tools/package.ts', [workDir, '--output', zipPath]);
      assert(packaged.status === 0, `package.ts failed: ${packaged.stderr}`);
      const summary = JSON.parse(packaged.stdout) as { packageDigest: string };
      packageDigest = summary.packageDigest;
      assert(/^[0-9a-f]{64}$/.test(packageDigest), 'expected a hex package digest');
    });

    await scenario('validate.ts accepts the produced ZIP', async () => {
      const validated = runTool('skills/pomment-import/tools/validate.ts', [zipPath]);
      assert(validated.status === 0, `validate.ts failed: ${validated.stderr}`);
      const report = JSON.parse(validated.stdout) as { ok: boolean; packageDigest: string };
      assert(report.ok === true, 'expected ok report');
      assert(report.packageDigest === packageDigest, 'digest drifted between package and validate');
    });

    const zipBytes = new Uint8Array(await Bun.file(zipPath).arrayBuffer());

    await scenario('admin login', async () => {
      const res = await handler(
        new Request(`${base}/api/admin/login`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', origin: base },
          body: JSON.stringify({ password: 'correct horse battery staple' }),
        }),
      );
      assert(res.status === 200, `expected 200, got ${res.status}`);
      adminCookie = (res.headers.get('set-cookie') ?? '').split(';', 1)[0];
    });

    let handle = '';

    await scenario('preview returns a plan summary and handle', async () => {
      const res = await handler(adminZipPost('/api/admin/import/preview', zipBytes));
      assert(res.status === 200, `expected 200, got ${res.status}`);
      const envelope = (await res.json()) as {
        data: { handle: string; preview: ImportPreviewV1 };
      };
      handle = envelope.data.handle;
      const { preview } = envelope.data;
      assert(preview.packageDigest === packageDigest, 'preview digest mismatch');
      assert(preview.threads === 1 && preview.comments === 3, 'preview totals mismatch');
      assert(preview.roots === 2 && preview.replies === 1, 'preview reply count mismatch');
      assert(preview.visible === 2 && preview.hidden === 1, 'preview moderation mismatch');
      assert(preview.normalization.websitesCleared === 1, 'expected one cleared website');
      assert(preview.target.empty === true, 'target should be empty');
      assert(JSON.stringify(preview).includes('alice@example.com') === false, 'preview leaks a private email');
    });

    await scenario('apply imports with generated IDs, remapped parents, and private-field policy', async () => {
      const res = await handler(adminZipPost('/api/admin/import/apply', zipBytes, { 'x-pomment-import-handle': handle }));
      assert(res.status === 200, `expected 200, got ${res.status}`);
      const envelope = (await res.json()) as { data: ImportApplyResult };
      assert(envelope.data.applied === true, 'expected applied');
      assert(envelope.data.receipt.commentCount === 3, 'receipt comment count mismatch');

      const threadsRes = await handler(new Request(`${base}/api/admin/thread/list`, { headers: { cookie: adminCookie } }));
      const threads = ((await threadsRes.json()) as { data: Array<{ id: number; slug: string; amount: number; firstPostAt: number; latestPostAt: number }> }).data;
      assert(threads.length === 1, 'expected one thread');
      const thread = threads[0];
      assert(thread.slug === 'hello-world', 'slug mismatch');
      assert(thread.amount === 2, 'amount must count only visible comments');
      assert(thread.firstPostAt === Date.parse('2024-01-02T03:04:05Z'), 'firstPostAt mismatch');
      assert(thread.latestPostAt === Date.parse('2024-01-03T05:06:07Z'), 'latestPostAt must include hidden comments');

      const postsRes = await handler(
        new Request(`${base}/api/admin/thread/${thread.id}`, { headers: { cookie: adminCookie } }),
      );
      const posts = ((await postsRes.json()) as {
        data: Array<{
          id: number;
          name: string;
          content: string;
          parent: number;
          hidden: boolean;
          website: string;
          editKey: string;
          receiveEmail: boolean;
          emailHashed: string;
        }>;
      }).data;
      assert(posts.length === 3, 'expected three posts');
      const root = posts.find((post) => post.name === 'Alice')!;
      const reply = posts.find((post) => post.content === 'anonymous reply')!;
      const held = posts.find((post) => post.name === 'Spammer')!;
      assert(reply.parent === root.id, 'reply parent was not remapped to the generated ID');
      assert(root.parent === 0, 'root parent must be 0');
      assert(held.hidden === true, 'held comment must stay hidden');
      assert(reply.name === '匿名用户', 'missing name must use the placeholder');
      assert(reply.website === '', 'non-http website must be cleared');
      for (const post of posts) {
        assert(post.editKey === '', 'imported posts must have an empty editKey');
        assert(post.receiveEmail === false, 'imported posts must not subscribe to email');
      }
      assert(root.emailHashed.length === 32, 'expected a legacy MD5 avatar hash');
    });

    await scenario('replaying the same package is a no-op', async () => {
      const previewRes = await handler(adminZipPost('/api/admin/import/preview', zipBytes));
      const previewEnvelope = (await previewRes.json()) as { data: { handle: string; preview: ImportPreviewV1 } };
      assert(previewEnvelope.data.preview.target.alreadyCompleted === true, 'preview should report completion');
      const applyRes = await handler(
        adminZipPost('/api/admin/import/apply', zipBytes, { 'x-pomment-import-handle': previewEnvelope.data.handle }),
      );
      const envelope = (await applyRes.json()) as { data: ImportApplyResult };
      assert(envelope.data.applied === false, 'replay must not apply again');
      assert(envelope.data.receipt.packageDigest === packageDigest, 'receipt digest mismatch');
      const threadsRes = await handler(new Request(`${base}/api/admin/thread/list`, { headers: { cookie: adminCookie } }));
      const threads = ((await threadsRes.json()) as { data: Array<{ amount: number }> }).data;
      assert(threads.length === 1 && threads[0].amount === 2, 'replay created rows');
    });

    console.log(`\n${passed} scenarios passed`);
  } finally {
    storage.close();
    rmSync(dir, { recursive: true, force: true });
  }
}

await main();
