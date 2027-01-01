export type ConflictStrategy =
  | "newest-wins"
  | "keep-both"
  | "local-wins"
  | "remote-wins";

export interface PluginSettings {
  appKey: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
  accountName: string;
  accountEmail: string;
  remotePath: string;
  conflictStrategy: ConflictStrategy;
  syncConfigDir: boolean;
  maxFileSizeMB: number;
  excludePatterns: string[];
  syncOnStartup: boolean;
  syncOnForeground: boolean;
  autoSyncOnSave: boolean;
  autoSyncDebounceSec: number;
  autoSyncIntervalMin: number;
  wifiOnlyAutoSync: boolean;
  quietAutoSyncNotices: boolean;
  massDeleteThreshold: number;
  pendingPkceVerifier: string;
  pendingPkceAppKey: string;
  pendingPkceCreatedAt: number;
}

export const DEFAULT_SETTINGS: PluginSettings = {
  appKey: "",
  accessToken: "",
  refreshToken: "",
  accessTokenExpiresAt: 0,
  accountName: "",
  accountEmail: "",
  remotePath: "",
  conflictStrategy: "newest-wins",
  syncConfigDir: true,
  maxFileSizeMB: 50,
  excludePatterns: [
    "workspace.json",
    "workspace-mobile.json",
    "workspace",
    "cache",
    ".git/**",
    ".DS_Store",
    "Thumbs.db",
    "desktop.ini",
  ],
  syncOnStartup: true,
  syncOnForeground: true,
  autoSyncOnSave: true,
  autoSyncDebounceSec: 10,
  autoSyncIntervalMin: 5,
  wifiOnlyAutoSync: false,
  quietAutoSyncNotices: true,
  massDeleteThreshold: 10,
  pendingPkceVerifier: "",
  pendingPkceAppKey: "",
  pendingPkceCreatedAt: 0,
};

export interface SyncedFileRecord {
  /** Ruta relativa normalizada con mayúsculas preservadas (NFC). */
  path: string;
  /** Último content_hash de Dropbox acordado entre local y remoto. */
  contentHash: string;
  /** mtime local en milisegundos tras la última sincronización. */
  localMtime: number;
  /** Tamaño local en bytes tras la última sincronización. */
  localSize: number;
  /** rev de Dropbox en la última sincronización. */
  remoteRev: string;
  /** Timestamp remoto (client_modified o server_modified) en ms. */
  remoteModifiedMs: number;
}

export interface SyncState {
  version: 1;
  remoteRoot: string;
  lastSyncAt: number | null;
  files: Record<string, SyncedFileRecord>;
}

export function createEmptySyncState(remoteRoot = ""): SyncState {
  return {
    version: 1,
    remoteRoot,
    lastSyncAt: null,
    files: {},
  };
}

export interface DropboxFileMetadata {
  id: string;
  name: string;
  pathDisplay: string;
  pathLower: string;
  rev: string;
  size: number;
  contentHash: string;
  clientModifiedMs: number;
  serverModifiedMs: number;
}

export interface DropboxFolderMetadata {
  id: string;
  name: string;
  pathDisplay: string;
  pathLower: string;
}

export interface LocalFileEntry {
  key: string;
  path: string;
  mtime: number;
  size: number;
  contentHash: string;
}

export interface RemoteFileEntry {
  key: string;
  path: string;
  metadata: DropboxFileMetadata;
}

export type SyncActionType =
  | "pair"
  | "upload"
  | "download"
  | "conflict-keep-both"
  | "delete-local"
  | "delete-remote"
  | "prune-index"
  | "skip";

export type SyncActionReason =
  | "identical-content"
  | "local-only-new"
  | "local-modified"
  | "local-edit-beats-delete"
  | "remote-only-new"
  | "remote-modified"
  | "remote-edit-beats-delete"
  | "conflict-local-newer"
  | "conflict-remote-newer"
  | "conflict-local-wins"
  | "conflict-remote-wins"
  | "conflict-keep-both"
  | "deleted-remotely"
  | "deleted-locally"
  | "missing-both"
  | "exceeds-max-size";

export interface SyncAction {
  type: SyncActionType;
  key: string;
  path: string;
  reason: SyncActionReason;
  local?: LocalFileEntry;
  remote?: RemoteFileEntry;
  base?: SyncedFileRecord;
  conflictCopyPath?: string;
}

export interface SyncPlan {
  actions: SyncAction[];
  counts: {
    pair: number;
    upload: number;
    download: number;
    conflict: number;
    deleteLocal: number;
    deleteRemote: number;
    pruneIndex: number;
    skip: number;
  };
  totalIndexed: number;
  requiresMassDeleteConfirmation: boolean;
}

export interface SyncLogEntry {
  path: string;
  action: SyncActionType;
  reason: SyncActionReason;
  ok: boolean;
  message?: string;
}

export interface SyncRunSummary {
  startedAt: number;
  finishedAt: number;
  trigger: "manual" | "startup" | "foreground" | "save" | "interval" | "preview-confirm";
  remoteRoot: string;
  aborted: boolean;
  abortReason?: string;
  paired: number;
  uploaded: number;
  downloaded: number;
  deletedLocal: number;
  deletedRemote: number;
  conflicts: number;
  skipped: number;
  errors: number;
  configUpdated: boolean;
  entries: SyncLogEntry[];
}

export interface SyncProgress {
  phase: "scan-local" | "scan-remote" | "plan" | "execute" | "done";
  message: string;
  completed?: number;
  total?: number;
}
