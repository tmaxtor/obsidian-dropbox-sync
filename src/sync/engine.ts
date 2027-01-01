import { computeDropboxContentHash } from "../crypto/dropboxHash";
import { DropboxClient } from "../dropbox/client";
import {
  joinRemotePath,
  normalizeRemoteRoot,
  remoteToRelativePath,
} from "../dropbox/http";
import {
  createEmptySyncState,
  LocalFileEntry,
  PluginSettings,
  RemoteFileEntry,
  SyncAction,
  SyncLogEntry,
  SyncPlan,
  SyncProgress,
  SyncRunSummary,
  SyncState,
} from "../types";
import {
  FilterOptions,
  isConfigPath,
  pathKey,
  shouldIgnorePath,
} from "./filters";
import { planSync } from "./planner";
import { VaultIO } from "./vaultIo";

const DOWNLOAD_CONCURRENCY = 3;
const UPLOAD_CONCURRENCY = 2;
const STATE_SAVE_INTERVAL = 10;
const MAX_HISTORY_RUNS = 20;

export interface RunSyncOptions {
  dryRun?: boolean;
  allowMassDelete?: boolean;
  trigger?: SyncRunSummary["trigger"];
  onProgress?: (progress: SyncProgress) => void;
}

export interface RunSyncResult {
  plan: SyncPlan;
  summary: SyncRunSummary;
}

async function runWithConcurrency<T>(
  items: T[],
  limit: number,
  worker: (item: T) => Promise<void>
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;
  const runners: Promise<void>[] = [];
  const workerCount = Math.min(limit, items.length);

  for (let i = 0; i < workerCount; i++) {
    runners.push(
      (async () => {
        while (index < items.length) {
          const current = items[index++];
          await worker(current);
        }
      })()
    );
  }
  await Promise.all(runners);
}

export class SyncEngine {
  private readonly vaultIO: VaultIO;
  private readonly client: DropboxClient;
  private readonly pluginId: string;
  private readonly getSettings: () => PluginSettings;
  private running = false;
  readonly history: SyncRunSummary[] = [];

  constructor(options: {
    vaultIO: VaultIO;
    client: DropboxClient;
    pluginId: string;
    getSettings: () => PluginSettings;
  }) {
    this.vaultIO = options.vaultIO;
    this.client = options.client;
    this.pluginId = options.pluginId;
    this.getSettings = options.getSettings;
  }

  get isRunning(): boolean {
    return this.running;
  }

  getFilterOptions(settings = this.getSettings()): FilterOptions {
    return {
      configDir: this.vaultIO.configDir,
      pluginId: this.pluginId,
      syncConfigDir: settings.syncConfigDir,
      excludePatterns: settings.excludePatterns,
    };
  }

  async resetLocalIndex(): Promise<void> {
    const settings = this.getSettings();
    const remoteRoot = normalizeRemoteRoot(settings.remotePath);
    await this.vaultIO.writeSyncState(createEmptySyncState(remoteRoot));
  }

  private async buildPlan(
    settings: PluginSettings,
    onProgress?: (progress: SyncProgress) => void
  ): Promise<{ plan: SyncPlan; state: SyncState; remoteRoot: string; rootExists: boolean }> {
    const remoteRoot = normalizeRemoteRoot(settings.remotePath);
    const filterOptions = this.getFilterOptions(settings);
    const maxBytes =
      settings.maxFileSizeMB > 0 ? settings.maxFileSizeMB * 1024 * 1024 : 0;

    let state = await this.vaultIO.readSyncState();
    // Si el usuario cambió la carpeta remota en ajustes, reiniciamos la base para emparejar por hash sin borrar nada
    if (normalizeRemoteRoot(state.remoteRoot) !== remoteRoot) {
      state = createEmptySyncState(remoteRoot);
    }

    onProgress?.({ phase: "scan-local", message: "Escaneando archivos locales..." });
    const localStats = await this.vaultIO.listAllFiles(filterOptions);
    const localFiles = new Map<string, LocalFileEntry>();

    for (const stat of localStats) {
      const key = pathKey(stat.path);
      const base = state.files[key];

      // Si supera el tamaño máximo no lo leemos en memoria en Android
      if (maxBytes > 0 && stat.size > maxBytes) {
        localFiles.set(key, {
          key,
          path: stat.path,
          mtime: stat.mtime,
          size: stat.size,
          contentHash: "",
        });
        continue;
      }

      let contentHash: string;
      if (
        base &&
        base.contentHash &&
        base.localMtime === stat.mtime &&
        base.localSize === stat.size
      ) {
        contentHash = base.contentHash;
      } else {
        const buffer = await this.vaultIO.readBinary(stat.path);
        contentHash = await computeDropboxContentHash(buffer);
      }

      localFiles.set(key, {
        key,
        path: stat.path,
        mtime: stat.mtime,
        size: stat.size,
        contentHash,
      });
    }

    onProgress?.({ phase: "scan-remote", message: "Consultando carpeta en Dropbox..." });
    const remoteListing = await this.client.listAllFiles(remoteRoot);
    const remoteFiles = new Map<string, RemoteFileEntry>();

    for (const meta of remoteListing.files) {
      const rel = remoteToRelativePath(remoteRoot, meta.pathDisplay, meta.pathLower);
      if (!rel) continue;
      if (shouldIgnorePath(rel, filterOptions)) continue;
      const key = pathKey(rel);
      remoteFiles.set(key, {
        key,
        path: rel,
        metadata: meta,
      });
    }

    onProgress?.({ phase: "plan", message: "Calculando cambios..." });
    const plan = planSync({
      localFiles,
      remoteFiles,
      state,
      conflictStrategy: settings.conflictStrategy,
      massDeleteThreshold: settings.massDeleteThreshold,
      maxFileSizeBytes: maxBytes,
    });

    return { plan, state, remoteRoot, rootExists: remoteListing.rootExists };
  }

  async previewSync(onProgress?: (progress: SyncProgress) => void): Promise<SyncPlan> {
    const settings = this.getSettings();
    const { plan } = await this.buildPlan(settings, onProgress);
    return plan;
  }

  async runSync(options: RunSyncOptions = {}): Promise<RunSyncResult> {
    if (this.running) {
      throw new Error("Ya hay una sincronización en curso.");
    }

    this.running = true;
    const startedAt = Date.now();
    const settings = this.getSettings();
    const remoteRoot = normalizeRemoteRoot(settings.remotePath);
    const trigger = options.trigger ?? "manual";

    const summary: SyncRunSummary = {
      startedAt,
      finishedAt: startedAt,
      trigger,
      remoteRoot,
      aborted: false,
      paired: 0,
      uploaded: 0,
      downloaded: 0,
      deletedLocal: 0,
      deletedRemote: 0,
      conflicts: 0,
      skipped: 0,
      errors: 0,
      configUpdated: false,
      entries: [],
    };

    try {
      const { plan, state, rootExists } = await this.buildPlan(
        settings,
        options.onProgress
      );

      if (options.dryRun) {
        summary.finishedAt = Date.now();
        return { plan, summary };
      }

      if (plan.requiresMassDeleteConfirmation && !options.allowMassDelete) {
        summary.aborted = true;
        summary.abortReason = "Se detectó un número elevado de eliminaciones. Confirma desde la vista previa.";
        summary.finishedAt = Date.now();
        return { plan, summary };
      }

      // Crear carpeta remota si aún no existe y hay archivos para subir
      const hasUploads = plan.actions.some(
        (a) => a.type === "upload" || a.type === "conflict-keep-both"
      );
      if (!rootExists && remoteRoot && hasUploads) {
        await this.client.createFolder(remoteRoot);
      }

      const workActions = plan.actions.filter(
        (a) => a.type !== "skip" && a.type !== "prune-index" && a.type !== "pair"
      );

      let completed = 0;
      const total = workActions.length;
      let dirtyCount = 0;

      const maybePersist = async (force = false) => {
        if (force || dirtyCount >= STATE_SAVE_INTERVAL) {
          dirtyCount = 0;
          state.remoteRoot = remoteRoot;
          state.lastSyncAt = Date.now();
          await this.vaultIO.writeSyncState(state);
        }
      };

      const recordEntry = (entry: SyncLogEntry) => {
        summary.entries.push(entry);
        if (!entry.ok) {
          summary.errors++;
        }
      };

      const markProgress = (msg: string) => {
        completed++;
        options.onProgress?.({
          phase: "execute",
          message: msg,
          completed,
          total,
        });
      };

      // 1) Emparejamientos instantáneos y limpieza de índice/omitidos
      for (const action of plan.actions) {
        if (action.type === "pair" && action.local && action.remote) {
          state.files[action.key] = {
            path: action.remote.path,
            contentHash: action.remote.metadata.contentHash,
            localMtime: action.local.mtime,
            localSize: action.local.size,
            remoteRev: action.remote.metadata.rev,
            remoteModifiedMs:
              action.remote.metadata.clientModifiedMs ||
              action.remote.metadata.serverModifiedMs,
          };
          summary.paired++;
          dirtyCount++;
        } else if (action.type === "prune-index") {
          delete state.files[action.key];
          dirtyCount++;
        } else if (action.type === "skip") {
          summary.skipped++;
          recordEntry({
            path: action.path,
            action: "skip",
            reason: action.reason,
            ok: true,
            message: `Omitido por superar el límite de ${settings.maxFileSizeMB} MB`,
          });
        }
      }

      const downloads = plan.actions.filter((a) => a.type === "download");
      const uploads = plan.actions.filter((a) => a.type === "upload");
      const keepBoths = plan.actions.filter((a) => a.type === "conflict-keep-both");
      const deleteLocals = plan.actions.filter((a) => a.type === "delete-local");
      const deleteRemotes = plan.actions.filter((a) => a.type === "delete-remote");

      // 2) Descargas (concurrencia limitada a 3 para cuidar memoria en Android)
      await runWithConcurrency(downloads, DOWNLOAD_CONCURRENCY, async (action) => {
        await this.executeDownload(action, remoteRoot, state, summary, recordEntry);
        dirtyCount++;
        markProgress(`Descargando: ${action.path}`);
        await maybePersist(false);
      });

      // 3) Conflictos con copia local (keep-both)
      for (const action of keepBoths) {
        await this.executeConflictKeepBoth(
          action,
          remoteRoot,
          state,
          summary,
          recordEntry
        );
        dirtyCount++;
        markProgress(`Resolviendo conflicto: ${action.path}`);
        await maybePersist(false);
      }

      // 4) Subidas (concurrencia limitada a 2)
      await runWithConcurrency(uploads, UPLOAD_CONCURRENCY, async (action) => {
        await this.executeUpload(action, remoteRoot, state, summary, recordEntry);
        dirtyCount++;
        markProgress(`Subiendo: ${action.path}`);
        await maybePersist(false);
      });

      // 5) Eliminaciones locales (papelera en notas, remove en .obsidian)
      for (const action of deleteLocals) {
        try {
          const inConfig = isConfigPath(action.path, this.vaultIO.configDir);
          await this.vaultIO.deleteFile(action.path, inConfig);
          delete state.files[action.key];
          summary.deletedLocal++;
          if (inConfig) summary.configUpdated = true;
          recordEntry({
            path: action.path,
            action: action.type,
            reason: action.reason,
            ok: true,
          });
        } catch (err) {
          recordEntry({
            path: action.path,
            action: action.type,
            reason: action.reason,
            ok: false,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        dirtyCount++;
        markProgress(`Eliminando localmente: ${action.path}`);
        await maybePersist(false);
      }

      // 6) Eliminaciones remotas
      for (const action of deleteRemotes) {
        try {
          const fullRemote = joinRemotePath(remoteRoot, action.path);
          await this.client.deletePath(fullRemote);
          delete state.files[action.key];
          summary.deletedRemote++;
          recordEntry({
            path: action.path,
            action: action.type,
            reason: action.reason,
            ok: true,
          });
        } catch (err) {
          recordEntry({
            path: action.path,
            action: action.type,
            reason: action.reason,
            ok: false,
            message: err instanceof Error ? err.message : String(err),
          });
        }
        dirtyCount++;
        markProgress(`Eliminando en Dropbox: ${action.path}`);
        await maybePersist(false);
      }

      await maybePersist(true);
      summary.finishedAt = Date.now();
      this.pushHistory(summary);
      options.onProgress?.({ phase: "done", message: "Sincronización completada." });
      return { plan, summary };
    } finally {
      this.running = false;
    }
  }

  private async executeDownload(
    action: SyncAction,
    remoteRoot: string,
    state: SyncState,
    summary: SyncRunSummary,
    recordEntry: (entry: SyncLogEntry) => void
  ): Promise<void> {
    if (!action.remote) return;
    try {
      const fullRemote = action.remote.metadata.pathDisplay || joinRemotePath(remoteRoot, action.path);
      const { data, metadata } = await this.client.downloadFile(fullRemote);
      const targetMtime = metadata.clientModifiedMs || metadata.serverModifiedMs || Date.now();
      const written = await this.vaultIO.writeBinary(action.path, data, targetMtime);
      const hash = metadata.contentHash || (await computeDropboxContentHash(data));

      state.files[action.key] = {
        path: action.path,
        contentHash: hash,
        localMtime: written.mtime,
        localSize: written.size,
        remoteRev: metadata.rev,
        remoteModifiedMs: metadata.clientModifiedMs || metadata.serverModifiedMs,
      };

      summary.downloaded++;
      if (action.reason.startsWith("conflict-")) summary.conflicts++;
      if (isConfigPath(action.path, this.vaultIO.configDir)) {
        summary.configUpdated = true;
      }
      recordEntry({
        path: action.path,
        action: action.type,
        reason: action.reason,
        ok: true,
      });
    } catch (err) {
      recordEntry({
        path: action.path,
        action: action.type,
        reason: action.reason,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async executeUpload(
    action: SyncAction,
    remoteRoot: string,
    state: SyncState,
    summary: SyncRunSummary,
    recordEntry: (entry: SyncLogEntry) => void
  ): Promise<void> {
    if (!action.local) return;
    try {
      const data = await this.vaultIO.readBinary(action.path);
      const fullRemote = joinRemotePath(remoteRoot, action.path);
      const metadata = await this.client.uploadFile(fullRemote, data, action.local.mtime);
      const hash = metadata.contentHash || (await computeDropboxContentHash(data));

      state.files[action.key] = {
        path: action.path,
        contentHash: hash,
        localMtime: action.local.mtime,
        localSize: action.local.size,
        remoteRev: metadata.rev,
        remoteModifiedMs: metadata.clientModifiedMs || metadata.serverModifiedMs,
      };

      summary.uploaded++;
      if (action.reason.startsWith("conflict-")) summary.conflicts++;
      recordEntry({
        path: action.path,
        action: action.type,
        reason: action.reason,
        ok: true,
      });
    } catch (err) {
      recordEntry({
        path: action.path,
        action: action.type,
        reason: action.reason,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private async executeConflictKeepBoth(
    action: SyncAction,
    remoteRoot: string,
    state: SyncState,
    summary: SyncRunSummary,
    recordEntry: (entry: SyncLogEntry) => void
  ): Promise<void> {
    if (!action.local || !action.remote || !action.conflictCopyPath) return;
    try {
      // 1) Respaldar versión local con nombre de conflicto
      const localData = await this.vaultIO.readBinary(action.local.path);
      const copyPath = action.conflictCopyPath;
      const copyWritten = await this.vaultIO.writeBinary(
        copyPath,
        localData,
        action.local.mtime
      );
      const copyMeta = await this.client.uploadFile(
        joinRemotePath(remoteRoot, copyPath),
        localData,
        copyWritten.mtime
      );
      state.files[pathKey(copyPath)] = {
        path: copyPath,
        contentHash: copyMeta.contentHash || (await computeDropboxContentHash(localData)),
        localMtime: copyWritten.mtime,
        localSize: copyWritten.size,
        remoteRev: copyMeta.rev,
        remoteModifiedMs: copyMeta.clientModifiedMs || copyMeta.serverModifiedMs,
      };
      summary.uploaded++;

      // 2) Descargar la versión remota en la ruta original
      const fullRemote = action.remote.metadata.pathDisplay || joinRemotePath(remoteRoot, action.path);
      const { data: remoteData, metadata: remoteMeta } =
        await this.client.downloadFile(fullRemote);
      const remoteTs =
        remoteMeta.clientModifiedMs || remoteMeta.serverModifiedMs || Date.now();
      const written = await this.vaultIO.writeBinary(action.path, remoteData, remoteTs);
      state.files[action.key] = {
        path: action.path,
        contentHash: remoteMeta.contentHash || (await computeDropboxContentHash(remoteData)),
        localMtime: written.mtime,
        localSize: written.size,
        remoteRev: remoteMeta.rev,
        remoteModifiedMs: remoteMeta.clientModifiedMs || remoteMeta.serverModifiedMs,
      };
      summary.downloaded++;
      summary.conflicts++;
      if (isConfigPath(action.path, this.vaultIO.configDir)) {
        summary.configUpdated = true;
      }

      recordEntry({
        path: action.path,
        action: action.type,
        reason: action.reason,
        ok: true,
        message: `Copia local guardada en: ${copyPath}`,
      });
    } catch (err) {
      recordEntry({
        path: action.path,
        action: action.type,
        reason: action.reason,
        ok: false,
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }

  private pushHistory(summary: SyncRunSummary): void {
    this.history.unshift(summary);
    if (this.history.length > MAX_HISTORY_RUNS) {
      this.history.length = MAX_HISTORY_RUNS;
    }
  }
}
