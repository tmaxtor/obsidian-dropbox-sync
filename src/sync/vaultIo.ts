import { App, TFile } from "obsidian";
import { createEmptySyncState, SyncState } from "../types";
import {
  FilterOptions,
  isConfigPath,
  normalizeVaultPath,
  shouldIgnorePath,
  shouldSkipDirectory,
} from "./filters";

export interface VaultFileStat {
  path: string;
  mtime: number;
  size: number;
}

export interface VaultWriteResult {
  mtime: number;
  size: number;
}

export interface VaultIO {
  readonly configDir: string;
  readonly activeWrites: Set<string>;
  listAllFiles(filterOptions: FilterOptions): Promise<VaultFileStat[]>;
  readBinary(path: string): Promise<ArrayBuffer>;
  writeBinary(
    path: string,
    data: ArrayBuffer,
    mtime?: number
  ): Promise<VaultWriteResult>;
  deleteFile(path: string, isConfigFile: boolean): Promise<void>;
  readSyncState(): Promise<SyncState>;
  writeSyncState(state: SyncState): Promise<void>;
}

export class ObsidianVaultIO implements VaultIO {
  private readonly app: App;
  private readonly pluginId: string;
  readonly activeWrites = new Set<string>();

  constructor(app: App, pluginId: string) {
    this.app = app;
    this.pluginId = pluginId;
  }

  get configDir(): string {
    return this.app.vault.configDir;
  }

  private get statePath(): string {
    return `${normalizeVaultPath(this.configDir)}/plugins/${this.pluginId}/sync-state.json`;
  }

  private async ensureParentFolders(filePath: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    const norm = normalizeVaultPath(filePath);
    const parts = norm.split("/");
    parts.pop();
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      const exists = await adapter.exists(current);
      if (!exists) {
        try {
          await adapter.mkdir(current);
        } catch {
          // Puede existir ya si dos descargas concurrentes crearon la carpeta
        }
      }
    }
  }

  private async pruneEmptyParents(filePath: string): Promise<void> {
    const adapter = this.app.vault.adapter;
    const cfgLower = normalizeVaultPath(this.configDir).toLowerCase();
    const norm = normalizeVaultPath(filePath);
    const parts = norm.split("/");
    parts.pop();

    while (parts.length > 0) {
      const dir = parts.join("/");
      const dirLower = dir.toLowerCase();
      if (!dir || dirLower === cfgLower) {
        break;
      }
      try {
        const listed = await adapter.list(dir);
        if (listed.files.length === 0 && listed.folders.length === 0) {
          await adapter.rmdir(dir, false);
          parts.pop();
        } else {
          break;
        }
      } catch {
        break;
      }
    }
  }

  async listAllFiles(filterOptions: FilterOptions): Promise<VaultFileStat[]> {
    const adapter = this.app.vault.adapter;
    const results: VaultFileStat[] = [];
    const queue: string[] = [""];
    const visited = new Set<string>();

    while (queue.length > 0) {
      const current = queue.shift()!;
      const visitKey = current.toLowerCase();
      if (visited.has(visitKey)) continue;
      visited.add(visitKey);

      let listing;
      try {
        listing = await adapter.list(current);
      } catch {
        continue;
      }

      for (const filePath of listing.files) {
        const norm = normalizeVaultPath(filePath);
        if (shouldIgnorePath(norm, filterOptions)) continue;
        try {
          const stat = await adapter.stat(filePath);
          if (stat && stat.type === "file") {
            results.push({
              path: norm,
              mtime: stat.mtime,
              size: stat.size,
            });
          }
        } catch {
          // Archivo eliminado o inaccesible durante el escaneo
        }
      }

      for (const folderPath of listing.folders) {
        const normFolder = normalizeVaultPath(folderPath);
        if (!normFolder) continue;
        if (shouldSkipDirectory(normFolder, filterOptions)) continue;
        queue.push(folderPath);
      }
    }

    return results;
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const norm = normalizeVaultPath(path);
    return await this.app.vault.adapter.readBinary(norm);
  }

  async writeBinary(
    path: string,
    data: ArrayBuffer,
    mtime?: number
  ): Promise<VaultWriteResult> {
    const norm = normalizeVaultPath(path);
    const writeKey = norm.toLowerCase();
    this.activeWrites.add(writeKey);

    try {
      const adapter = this.app.vault.adapter;
      const inConfig = isConfigPath(norm, this.configDir);
      const writeOpts = mtime && Number.isFinite(mtime) ? { mtime } : undefined;

      if (!inConfig) {
        const existing = this.app.vault.getAbstractFileByPath(norm);
        if (existing instanceof TFile) {
          await this.app.vault.modifyBinary(existing, data, writeOpts);
        } else {
          await this.ensureParentFolders(norm);
          await adapter.writeBinary(norm, data, writeOpts);
        }
      } else {
        await this.ensureParentFolders(norm);
        await adapter.writeBinary(norm, data, writeOpts);
      }

      // En Android el sistema de archivos puede ajustar o redondear el mtime; leemos el real.
      const stat = await adapter.stat(norm);
      return {
        mtime: stat?.mtime ?? mtime ?? Date.now(),
        size: stat?.size ?? data.byteLength,
      };
    } finally {
      // Pequeña ventana para que los watchers asíncronos de Obsidian ignoren nuestra escritura
      setTimeout(() => this.activeWrites.delete(writeKey), 500);
    }
  }

  async deleteFile(path: string, isConfigFile: boolean): Promise<void> {
    const norm = normalizeVaultPath(path);
    const writeKey = norm.toLowerCase();
    this.activeWrites.add(writeKey);

    try {
      const adapter = this.app.vault.adapter;
      const exists = await adapter.exists(norm);
      if (!exists) return;

      if (!isConfigFile && typeof adapter.trashLocal === "function") {
        await adapter.trashLocal(norm);
      } else {
        await adapter.remove(norm);
      }
      await this.pruneEmptyParents(norm);
    } finally {
      setTimeout(() => this.activeWrites.delete(writeKey), 500);
    }
  }

  async readSyncState(): Promise<SyncState> {
    const adapter = this.app.vault.adapter;
    try {
      const exists = await adapter.exists(this.statePath);
      if (!exists) {
        return createEmptySyncState();
      }
      const raw = await adapter.read(this.statePath);
      const parsed = JSON.parse(raw) as Partial<SyncState>;
      if (parsed && parsed.version === 1 && parsed.files && typeof parsed.files === "object") {
        return {
          version: 1,
          remoteRoot: typeof parsed.remoteRoot === "string" ? parsed.remoteRoot : "",
          lastSyncAt: typeof parsed.lastSyncAt === "number" ? parsed.lastSyncAt : null,
          files: parsed.files,
        };
      }
    } catch {
      // Si el índice se corrompe, empezamos limpio y emparejamos por content_hash sin borrar nada
    }
    return createEmptySyncState();
  }

  async writeSyncState(state: SyncState): Promise<void> {
    const adapter = this.app.vault.adapter;
    await this.ensureParentFolders(this.statePath);
    const tmpPath = `${this.statePath}.tmp`;
    const serialized = JSON.stringify(state);
    try {
      await adapter.write(tmpPath, serialized);
      if (await adapter.exists(this.statePath)) {
        await adapter.remove(this.statePath);
      }
      await adapter.rename(tmpPath, this.statePath);
    } catch {
      // Fallback directo si el adaptador móvil no permite rename atómico sobre .obsidian/
      await adapter.write(this.statePath, serialized);
    }
  }
}
