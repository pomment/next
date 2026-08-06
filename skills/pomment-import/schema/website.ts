// Vendored from src/core/support/website.ts so the skill runs standalone; keep this file in sync.
export function sanitizeWebsite(website: string | undefined): string {
  if (!website) {
    return '';
  }

  const trimmed = website.trim();
  if (trimmed.startsWith('http://') || trimmed.startsWith('https://')) {
    return trimmed;
  }

  return '';
}

export function isHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return url.protocol === 'http:' || url.protocol === 'https:';
  } catch {
    return false;
  }
}
