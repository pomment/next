import { hashEmail } from '../support/email-hash';
import { sanitizeWebsite } from '../support/website';
import {
  importSha256Hex,
  POMMENT_IMPORT_FORMAT,
  POMMENT_IMPORT_VERSION,
  type PommentImportCommentV1,
  type ValidatedImportPackage,
} from './v1';

export interface ImportPlanConfig {
  avatarHash: 'md5' | 'sha256';
}

export interface ImportNormalizationCounts {
  websitesCleared: number;
  updatedAtDefaulted: number;
  originalContentDefaulted: number;
}

export interface ImportPlanThread {
  sourceId: string;
  slug: string;
  url: string;
  title: string;
  locked: boolean;
  amount: number;
  firstPostAt: number;
  latestPostAt: number;
}

export interface ImportPlanComment {
  sourceId: string;
  threadSourceId: string;
  parentSourceId: string | null;
  name: string;
  email: string;
  emailHashed: string;
  website: string;
  content: string;
  origContent: string;
  hidden: boolean;
  createdAt: number;
  updatedAt: number;
}

export interface ImportPlan {
  threads: ImportPlanThread[];
  comments: ImportPlanComment[];
  normalization: ImportNormalizationCounts;
  configFingerprint: string;
  planDigest: string;
}

const textEncoder = new TextEncoder();

export async function importConfigFingerprint(config: ImportPlanConfig): Promise<string> {
  const payload = JSON.stringify({
    avatarHash: config.avatarHash,
    format: POMMENT_IMPORT_FORMAT,
    version: POMMENT_IMPORT_VERSION,
  });
  return importSha256Hex(textEncoder.encode(`pomment-import-config-v1\n${payload}`));
}

export async function buildImportPlan(pkg: ValidatedImportPackage, config: ImportPlanConfig): Promise<ImportPlan> {
  const normalization: ImportNormalizationCounts = {
    websitesCleared: 0,
    updatedAtDefaulted: 0,
    originalContentDefaulted: 0,
  };

  const comments: ImportPlanComment[] = [];
  for (const comment of pkg.comments) {
    comments.push(await normalizeComment(comment, config, normalization));
  }

  const threads: ImportPlanThread[] = pkg.manifest.threads.map((thread) => {
    const threadComments = comments.filter((comment) => comment.threadSourceId === thread.sourceId);
    const visible = threadComments.filter((comment) => !comment.hidden);
    const createdAtValues = threadComments.map((comment) => comment.createdAt);
    return {
      sourceId: thread.sourceId,
      slug: thread.slug,
      url: thread.url,
      title: thread.title,
      locked: thread.locked,
      amount: visible.length,
      firstPostAt: createdAtValues.length > 0 ? Math.min(...createdAtValues) : 0,
      latestPostAt: createdAtValues.length > 0 ? Math.max(...createdAtValues) : 0,
    };
  });

  const configFingerprint = await importConfigFingerprint(config);
  const planDigest = await importSha256Hex(
    textEncoder.encode(`pomment-import-plan-v1\n${serializeImportPlan(threads, comments, normalization)}`),
  );

  return { threads, comments, normalization, configFingerprint, planDigest };
}

async function normalizeComment(
  comment: PommentImportCommentV1,
  config: ImportPlanConfig,
  normalization: ImportNormalizationCounts,
): Promise<ImportPlanComment> {
  const website = sanitizeWebsite(comment.author.website ?? '');
  if (comment.author.website !== null && comment.author.website.trim() !== '' && website === '') {
    normalization.websitesCleared += 1;
  }
  if (comment.updatedAt === null) {
    normalization.updatedAtDefaulted += 1;
  }
  if (comment.originalContent === null) {
    normalization.originalContentDefaulted += 1;
  }

  return {
    sourceId: comment.sourceId,
    threadSourceId: comment.threadSourceId,
    parentSourceId: comment.parentSourceId,
    name: comment.author.name,
    email: comment.author.email,
    emailHashed: await hashEmail(comment.author.email, config.avatarHash),
    website,
    content: comment.content,
    origContent: comment.originalContent ?? comment.content,
    hidden: comment.moderation === 'hidden',
    createdAt: comment.createdAt,
    updatedAt: comment.updatedAt ?? comment.createdAt,
  };
}

function serializeImportPlan(
  threads: ImportPlanThread[],
  comments: ImportPlanComment[],
  normalization: ImportNormalizationCounts,
): string {
  return JSON.stringify({
    threads: threads.map((thread) => ({
      sourceId: thread.sourceId,
      slug: thread.slug,
      url: thread.url,
      title: thread.title,
      locked: thread.locked,
      amount: thread.amount,
      firstPostAt: thread.firstPostAt,
      latestPostAt: thread.latestPostAt,
    })),
    comments: comments.map((comment) => ({
      sourceId: comment.sourceId,
      threadSourceId: comment.threadSourceId,
      parentSourceId: comment.parentSourceId,
      name: comment.name,
      email: comment.email,
      emailHashed: comment.emailHashed,
      website: comment.website,
      content: comment.content,
      origContent: comment.origContent,
      hidden: comment.hidden,
      createdAt: comment.createdAt,
      updatedAt: comment.updatedAt,
    })),
    normalization: {
      websitesCleared: normalization.websitesCleared,
      updatedAtDefaulted: normalization.updatedAtDefaulted,
      originalContentDefaulted: normalization.originalContentDefaulted,
    },
  });
}

export interface ImportPreviewThreadV1 {
  sourceId: string;
  slug: string;
  title: string;
  comments: number;
  roots: number;
  replies: number;
  visible: number;
  hidden: number;
}

export interface ImportPreviewV1 {
  format: typeof POMMENT_IMPORT_FORMAT;
  version: typeof POMMENT_IMPORT_VERSION;
  packageDigest: string;
  planDigest: string;
  configFingerprint: string;
  threads: number;
  comments: number;
  roots: number;
  replies: number;
  visible: number;
  hidden: number;
  earliestCreatedAt: number | null;
  latestCreatedAt: number | null;
  perThread: ImportPreviewThreadV1[];
  normalization: ImportNormalizationCounts;
  unsupportedComments: 0;
  excludedComments: 0;
  target: {
    empty: boolean;
    alreadyCompleted: boolean;
  };
  idGeneration: 'pomment-generated-on-apply';
}

export function buildImportPreview(
  pkg: ValidatedImportPackage,
  plan: ImportPlan,
  target: { empty: boolean; alreadyCompleted: boolean },
): ImportPreviewV1 {
  const createdAtValues = plan.comments.map((comment) => comment.createdAt);
  return {
    format: POMMENT_IMPORT_FORMAT,
    version: POMMENT_IMPORT_VERSION,
    packageDigest: pkg.packageDigest,
    planDigest: plan.planDigest,
    configFingerprint: plan.configFingerprint,
    threads: plan.threads.length,
    comments: plan.comments.length,
    roots: plan.comments.filter((comment) => comment.parentSourceId === null).length,
    replies: plan.comments.filter((comment) => comment.parentSourceId !== null).length,
    visible: plan.comments.filter((comment) => !comment.hidden).length,
    hidden: plan.comments.filter((comment) => comment.hidden).length,
    earliestCreatedAt: createdAtValues.length > 0 ? Math.min(...createdAtValues) : null,
    latestCreatedAt: createdAtValues.length > 0 ? Math.max(...createdAtValues) : null,
    perThread: plan.threads.map((thread) => {
      const threadComments = plan.comments.filter((comment) => comment.threadSourceId === thread.sourceId);
      return {
        sourceId: thread.sourceId,
        slug: thread.slug,
        title: thread.title,
        comments: threadComments.length,
        roots: threadComments.filter((comment) => comment.parentSourceId === null).length,
        replies: threadComments.filter((comment) => comment.parentSourceId !== null).length,
        visible: threadComments.filter((comment) => !comment.hidden).length,
        hidden: threadComments.filter((comment) => comment.hidden).length,
      };
    }),
    normalization: plan.normalization,
    unsupportedComments: 0,
    excludedComments: 0,
    target,
    idGeneration: 'pomment-generated-on-apply',
  };
}
