export declare const OFFLINE_DRAFT_SCHEMA_VERSION: 1;
export declare const DEFAULT_DRAFT_TTL_MS: number;
export declare const DEFAULT_MAX_BYTES: number;
export declare const DEFAULT_MAX_ENTRIES: number;

export interface DraftScope {
  ownerId: string;
  deviceId: string;
  projectId: string;
  sessionId?: string;
}

export interface SaveDraftOptions {
  expectedRevision?: number;
}

export interface RestoreDraftOptions {
  explicit?: boolean;
}

export interface RestoredDraft {
  text: string;
  revision: number;
  updatedAt: number;
  schemaVersion: number;
  kind: "draft";
}

export interface DraftStoreStats {
  entryCount: number;
  totalBytes: number;
  maxBytes: number;
  maxEntries: number;
  schemaVersion: number;
  persistenceEnabled: boolean;
}

export interface OfflineDraftStore {
  saveDraft(scope: DraftScope, text: string, options?: SaveDraftOptions): {
    stored: boolean;
    reason?: string;
    key?: string;
    revision?: number;
    bytes?: number;
  };
  restoreDraft(scope: DraftScope, options?: RestoreDraftOptions): RestoredDraft | null;
  clearScope(scope: DraftScope): boolean;
  clearOwner(ownerId: string): number;
  clearAll(): void;
  sweepExpired(): number;
  getStats(): DraftStoreStats;
}

export declare function containsSensitiveDraftContent(text: string): boolean;
export declare function getStorageScopeDescription(): string;
export declare function buildDraftScopeKey(scope: DraftScope): string;
export declare function assertSessionActive(session: {
  revoked?: boolean;
  loggedOut?: boolean;
  expired?: boolean;
} | null | undefined): void;
export declare function createMemoryBacking(): {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete(key: string): boolean;
  entries(): Array<[string, unknown]>;
  clear(): void;
};
export declare function createOfflineDraftStore(options?: {
  backing?: ReturnType<typeof createMemoryBacking>;
  ttlMs?: number;
  maxBytes?: number;
  maxEntries?: number;
  persistenceEnabled?: boolean;
  now?: () => number;
}): OfflineDraftStore;
