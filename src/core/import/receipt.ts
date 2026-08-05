export interface ImportReceipt {
  packageDigest: string;
  formatVersion: number;
  planDigest: string;
  threadCount: number;
  commentCount: number;
  completedAt: number;
}

export interface ImportApplyResult {
  receipt: ImportReceipt;
  applied: boolean;
}
