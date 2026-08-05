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

interface ThreadAggregate {
  amount: number;
  firstPostAt: number | null;
  latestPostAt: number | null;
}

interface PreviewAggregate {
  comments: number;
  roots: number;
  replies: number;
  visible: number;
  hidden: number;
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

  const threadAggregates = new Map<string, ThreadAggregate>();
  for (const thread of pkg.manifest.threads) {
    threadAggregates.set(thread.sourceId, {
      amount: 0,
      firstPostAt: null,
      latestPostAt: null,
    });
  }

  const comments: ImportPlanComment[] = [];
  for (const comment of pkg.comments) {
    const normalized = await normalizeComment(comment, config, normalization);
    comments.push(normalized);

    const aggregate = threadAggregates.get(normalized.threadSourceId);
    if (!aggregate) {
      throw new Error(`validated import plan references unknown thread "${normalized.threadSourceId}"`);
    }
    if (!normalized.hidden) {
      aggregate.amount += 1;
    }
    if (aggregate.firstPostAt === null || normalized.createdAt < aggregate.firstPostAt) {
      aggregate.firstPostAt = normalized.createdAt;
    }
    if (aggregate.latestPostAt === null || normalized.createdAt > aggregate.latestPostAt) {
      aggregate.latestPostAt = normalized.createdAt;
    }
  }

  const threads: ImportPlanThread[] = pkg.manifest.threads.map((thread) => {
    const aggregate = threadAggregates.get(thread.sourceId);
    if (!aggregate) {
      throw new Error(`validated import plan is missing thread "${thread.sourceId}"`);
    }
    return {
      sourceId: thread.sourceId,
      slug: thread.slug,
      url: thread.url,
      title: thread.title,
      locked: thread.locked,
      amount: aggregate.amount,
      firstPostAt: aggregate.firstPostAt ?? 0,
      latestPostAt: aggregate.latestPostAt ?? 0,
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
  const perThreadCounts = new Map<string, PreviewAggregate>();
  for (const thread of plan.threads) {
    perThreadCounts.set(thread.sourceId, {
      comments: 0,
      roots: 0,
      replies: 0,
      visible: 0,
      hidden: 0,
    });
  }

  let earliestCreatedAt: number | null = null;
  let latestCreatedAt: number | null = null;
  for (const comment of plan.comments) {
    const counts = perThreadCounts.get(comment.threadSourceId);
    if (!counts) {
      throw new Error(`import preview references unknown thread "${comment.threadSourceId}"`);
    }
    counts.comments += 1;
    if (comment.parentSourceId === null) {
      counts.roots += 1;
    } else {
      counts.replies += 1;
    }
    if (comment.hidden) {
      counts.hidden += 1;
    } else {
      counts.visible += 1;
    }
    if (earliestCreatedAt === null || comment.createdAt < earliestCreatedAt) {
      earliestCreatedAt = comment.createdAt;
    }
    if (latestCreatedAt === null || comment.createdAt > latestCreatedAt) {
      latestCreatedAt = comment.createdAt;
    }
  }

  let roots = 0;
  let replies = 0;
  let visible = 0;
  let hidden = 0;
  const perThread = plan.threads.map((thread) => {
    const counts = perThreadCounts.get(thread.sourceId);
    if (!counts) {
      throw new Error(`import preview is missing thread "${thread.sourceId}"`);
    }
    roots += counts.roots;
    replies += counts.replies;
    visible += counts.visible;
    hidden += counts.hidden;
    return {
      sourceId: thread.sourceId,
      slug: thread.slug,
      title: thread.title,
      ...counts,
    };
  });

  return {
    format: POMMENT_IMPORT_FORMAT,
    version: POMMENT_IMPORT_VERSION,
    packageDigest: pkg.packageDigest,
    planDigest: plan.planDigest,
    configFingerprint: plan.configFingerprint,
    threads: plan.threads.length,
    comments: plan.comments.length,
    roots,
    replies,
    visible,
    hidden,
    earliestCreatedAt,
    latestCreatedAt,
    perThread,
    normalization: plan.normalization,
    unsupportedComments: 0,
    excludedComments: 0,
    target,
    idGeneration: 'pomment-generated-on-apply',
  };
}
