import type { LegalKind } from '@easy-cookie/policy';
import { randomToken, sha256 } from '../lib/crypto.js';
import { stableStringify } from '../lib/util.js';

export interface ConfirmKey {
  adminId: string;
  siteId: string;
  target: 'revision' | `legal:${LegalKind}`;
  /** `sha256(stableStringify(draft))` at preview time. */
  draftHash: string;
  /** Explicit revision / version the preview was made for, if any. */
  requested?: string;
  /** `site.publishedRevision` / `doc.publishedVersion` at preview time: a publish in between makes the token stale. */
  baseline: string | null;
}

export const CONFIRM_TTL_MS = 10 * 60 * 1000;

export const hashDraft = (draft: unknown) => sha256(stableStringify(draft));

/** In-memory, single-use confirmation tokens that bind a publish to the preview the user saw. */
export class ConfirmStore {
  private entries = new Map<string, { key: ConfirmKey; expiresAt: number }>();

  issue(key: ConfirmKey): string {
    const now = Date.now();
    for (const [t, e] of this.entries) if (e.expiresAt <= now) this.entries.delete(t);
    const token = randomToken(24);
    this.entries.set(token, { key, expiresAt: now + CONFIRM_TTL_MS });
    return token;
  }

  /** Always burns the token. 'stale' means the same target but the draft changed since the preview. */
  consume(token: string, key: ConfirmKey): 'ok' | 'invalid' | 'stale' {
    const entry = this.entries.get(token);
    if (!entry) return 'invalid';
    this.entries.delete(token);
    if (entry.expiresAt <= Date.now()) return 'invalid';
    const k = entry.key;
    if (k.adminId !== key.adminId || k.siteId !== key.siteId || k.target !== key.target || k.requested !== key.requested)
      return 'invalid';
    return k.draftHash === key.draftHash && k.baseline === key.baseline ? 'ok' : 'stale';
  }
}
