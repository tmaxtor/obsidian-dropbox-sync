import { Notice, Plugin, TAbstractFile } from "obsidian";
import { DropboxAuth } from "./dropbox/auth";
import { DropboxClient } from "./dropbox/client";
import { ObsidianHttpTransport } from "./dropbox/http";
import { SyncEngine } from "./sync/engine";
import { normalizeVaultPath, shouldIgnorePath } from "./sync/filters";
import { ObsidianVaultIO } from "./sync/vaultIo";
import {
  DEFAULT_SETTINGS,
  PluginSettings,
  SyncRunSummary,
} from "./types";
import { DropboxSyncSettingTab } from "./ui/SettingsTab";
import { SyncLogModal } from "./ui/SyncLogModal";
import { SyncPreviewModal } from "./ui/SyncPreviewModal";

const MIN_FOREGROUND_INTERVAL_MS = 15_000;

interface NetworkConnectionLike {
  type?: string;
  saveData?: boolean;
}

export default class DropboxVaultSyncPlugin extends Plugin {
  settings: PluginSettings = { ...DEFAULT_SETTINGS };
  auth!: DropboxAuth;
  client!: DropboxClient;
  vaultIO!: ObsidianVaultIO;
  engine!: SyncEngine;

  private ribbonIconEl: HTMLElement | null = null;
  private statusBarEl: HTMLElement | null = null;
  private saveDebounceTimer: number | null = null;
  private startupTimer: number | null = null;
  private intervalId: number | null = null;
  private lastForegroundSyncAt = 0;

  async onload(): Promise<void> {
    await this.loadSettings();

    const transport = new ObsidianHttpTransport();
    this.auth = new DropboxAuth(transport);
    this.client = new DropboxClient({
      transport,
      auth: this.auth,
      getCredentials: () => ({
        appKey: this.settings.appKey,
        accessToken: this.settings.accessToken,
        refreshToken: this.settings.refreshToken,
        accessTokenExpiresAt: this.settings.accessTokenExpiresAt,
      }),
      onTokensUpdated: async (tokens) => {
        this.settings.accessToken = tokens.accessToken;
        this.settings.refreshToken = tokens.refreshToken;
        this.settings.accessTokenExpiresAt = tokens.expiresAt;
        await this.saveSettings();
      },
    });

    this.vaultIO = new ObsidianVaultIO(this.app, this.manifest.id);
    this.engine = new SyncEngine({
      vaultIO: this.vaultIO,
      client: this.client,
      pluginId: this.manifest.id,
      getSettings: () => this.settings,
    });

    // Icono de sincronización en la barra lateral (visible también en móvil)
    this.ribbonIconEl = this.addRibbonIcon(
      "refresh-cw",
      "Sincronizar vault con Dropbox",
      () => {
        void this.triggerSync("manual");
      }
    );

    // Barra de estado (Obsidian solo la muestra en escritorio)
    this.statusBarEl = this.addStatusBarItem();
    this.setStatusText("Dropbox: listo");

    // Comandos en español
    this.addCommand({
      id: "sync-now",
      name: "Sincronizar ahora",
      callback: () => {
        void this.triggerSync("manual");
      },
    });

    this.addCommand({
      id: "preview-sync",
      name: "Vista previa de sincronización",
      callback: () => {
        void this.openPreview();
      },
    });

    this.addCommand({
      id: "show-sync-log",
      name: "Ver historial de sincronización",
      callback: () => {
        new SyncLogModal(this.app, this.engine.history).open();
      },
    });

    this.addCommand({
      id: "reset-local-index",
      name: "Reiniciar índice local",
      callback: async () => {
        await this.engine.resetLocalIndex();
        new Notice(
          "Índice local reiniciado. La próxima sincronización emparejará por contenido."
        );
      },
    });

    this.addSettingTab(new DropboxSyncSettingTab(this.app, this));

    // Watchers de cambios locales para auto-sync al guardar notas
    const scheduleForFile = (file: TAbstractFile) => {
      this.onLocalFileChanged(file.path);
    };
    this.registerEvent(this.app.vault.on("create", scheduleForFile));
    this.registerEvent(this.app.vault.on("modify", scheduleForFile));
    this.registerEvent(this.app.vault.on("delete", scheduleForFile));
    this.registerEvent(
      this.app.vault.on("rename", (file, oldPath) => {
        this.onLocalFileChanged(file.path);
        this.onLocalFileChanged(oldPath);
      })
    );

    // Auto-sync al regresar a Obsidian en Android / cambiar de pestaña
    this.registerDomEvent(document, "visibilitychange", () => {
      if (document.visibilityState === "visible" && this.settings.syncOnForeground) {
        const now = Date.now();
        if (now - this.lastForegroundSyncAt >= MIN_FOREGROUND_INTERVAL_MS) {
          this.lastForegroundSyncAt = now;
          void this.triggerSync("foreground");
        }
      }
    });

    this.reconfigureScheduler();

    // Sincronización inicial tras cargar el workspace
    this.app.workspace.onLayoutReady(() => {
      if (this.settings.syncOnStartup && this.isConnected()) {
        this.startupTimer = window.setTimeout(() => {
          this.startupTimer = null;
          void this.triggerSync("startup");
        }, 3000);
      }
    });
  }

  onunload(): void {
    if (this.saveDebounceTimer !== null) {
      window.clearTimeout(this.saveDebounceTimer);
      this.saveDebounceTimer = null;
    }
    if (this.startupTimer !== null) {
      window.clearTimeout(this.startupTimer);
      this.startupTimer = null;
    }
    if (this.intervalId !== null) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  async loadSettings(): Promise<void> {
    const saved = (await this.loadData()) as Partial<PluginSettings> | null;
    this.settings = Object.assign({}, DEFAULT_SETTINGS, saved ?? {});
    if (!Array.isArray(this.settings.excludePatterns)) {
      this.settings.excludePatterns = [...DEFAULT_SETTINGS.excludePatterns];
    }
  }

  async saveSettings(): Promise<void> {
    await this.saveData(this.settings);
  }

  isConnected(): boolean {
    return Boolean(this.settings.refreshToken || this.settings.accessToken);
  }

  async disconnectDropbox(): Promise<void> {
    if (this.settings.accessToken) {
      await this.auth.revokeToken(this.settings.accessToken);
    }
    this.settings.accessToken = "";
    this.settings.refreshToken = "";
    this.settings.accessTokenExpiresAt = 0;
    this.settings.accountName = "";
    this.settings.accountEmail = "";
    this.settings.pendingPkceVerifier = "";
    this.settings.pendingPkceAppKey = "";
    this.settings.pendingPkceCreatedAt = 0;
    await this.saveSettings();
    this.setStatusText("Dropbox: desconectado");
  }

  reconfigureScheduler(): void {
    if (this.intervalId !== null) {
      window.clearInterval(this.intervalId);
      this.intervalId = null;
    }
    const minutes = this.settings.autoSyncIntervalMin;
    if (minutes > 0) {
      const ms = minutes * 60 * 1000;
      this.intervalId = this.registerInterval(
        window.setInterval(() => {
          void this.triggerSync("interval");
        }, ms)
      );
    }
  }

  private onLocalFileChanged(rawPath: string): void {
    if (!this.settings.autoSyncOnSave || !this.isConnected()) return;
    const norm = normalizeVaultPath(rawPath);
    if (!norm) return;
    if (this.vaultIO.activeWrites.has(norm.toLowerCase())) return;
    if (shouldIgnorePath(norm, this.engine.getFilterOptions())) return;

    if (this.saveDebounceTimer !== null) {
      window.clearTimeout(this.saveDebounceTimer);
    }
    const delayMs = Math.max(3, this.settings.autoSyncDebounceSec) * 1000;
    this.saveDebounceTimer = window.setTimeout(() => {
      this.saveDebounceTimer = null;
      void this.triggerSync("save");
    }, delayMs);
  }

  private shouldSkipForNetwork(): boolean {
    if (!this.settings.wifiOnlyAutoSync) return false;
    const nav = navigator as unknown as { connection?: NetworkConnectionLike };
    const conn = nav.connection;
    if (!conn) return false;
    if (conn.saveData === true) return true;
    if (conn.type === "cellular") return true;
    return false;
  }

  private setSyncingVisual(active: boolean): void {
    if (this.ribbonIconEl) {
      this.ribbonIconEl.toggleClass("dvs-spinning", active);
    }
  }

  private setStatusText(text: string): void {
    if (this.statusBarEl) {
      this.statusBarEl.setText(text);
    }
  }

  async openPreview(): Promise<void> {
    if (!this.isConnected()) {
      new Notice("Conecta tu cuenta de Dropbox en los ajustes del plugin.");
      return;
    }
    if (this.engine.isRunning) {
      new Notice("Ya hay una sincronización en curso.");
      return;
    }

    this.setSyncingVisual(true);
    this.setStatusText("Dropbox: analizando...");
    try {
      const plan = await this.engine.previewSync((p) => {
        this.setStatusText(`Dropbox: ${p.message}`);
      });
      new SyncPreviewModal(this.app, {
        plan,
        isMassDeleteWarning: plan.requiresMassDeleteConfirmation,
        onConfirm: () => {
          void this.triggerSync("preview-confirm", true);
        },
      }).open();
    } catch (err) {
      new Notice(
        `No se pudo generar la vista previa: ${
          err instanceof Error ? err.message : String(err)
        }`
      );
    } finally {
      this.setSyncingVisual(false);
      this.setStatusText("Dropbox: listo");
    }
  }

  async triggerSync(
    trigger: SyncRunSummary["trigger"],
    allowMassDelete = false
  ): Promise<void> {
    const isAuto =
      trigger === "startup" ||
      trigger === "foreground" ||
      trigger === "save" ||
      trigger === "interval";

    if (!this.isConnected()) {
      if (!isAuto) {
        new Notice("Conecta tu cuenta de Dropbox en los ajustes del plugin.");
      }
      return;
    }

    if (isAuto && this.shouldSkipForNetwork()) {
      this.setStatusText("Dropbox: esperando Wi-Fi");
      return;
    }

    if (this.engine.isRunning) {
      if (!isAuto) {
        new Notice("Ya hay una sincronización en curso.");
      }
      return;
    }

    this.setSyncingVisual(true);
    this.setStatusText("Dropbox: sincronizando...");

    try {
      const { plan, summary } = await this.engine.runSync({
        trigger,
        allowMassDelete,
        onProgress: (p) => {
          const suffix =
            p.total && p.completed !== undefined ? ` (${p.completed}/${p.total})` : "";
          this.setStatusText(`Dropbox: ${p.message}${suffix}`);
        },
      });

      if (summary.aborted && plan.requiresMassDeleteConfirmation) {
        new SyncPreviewModal(this.app, {
          plan,
          isMassDeleteWarning: true,
          onConfirm: () => {
            void this.triggerSync("preview-confirm", true);
          },
        }).open();
        this.setStatusText("Dropbox: esperando confirmación");
        return;
      }

      const timeStr = new Date(summary.finishedAt).toLocaleTimeString("es", {
        hour: "2-digit",
        minute: "2-digit",
      });
      const totalChanges =
        summary.downloaded +
        summary.uploaded +
        summary.deletedLocal +
        summary.deletedRemote;

      this.setStatusText(
        summary.errors > 0
          ? `Dropbox: ${summary.errors} error(es) (${timeStr})`
          : `Dropbox: sincronizado ${timeStr}`
      );

      if (summary.errors > 0) {
        new Notice(
          `Sincronización completada con ${summary.errors} error(es). Revisa el historial.`
        );
      } else if (!isAuto || !this.settings.quietAutoSyncNotices || totalChanges > 0) {
        if (totalChanges === 0) {
          new Notice("Dropbox: todo está al día.");
        } else {
          new Notice(
            `Dropbox: ↓${summary.downloaded} ↑${summary.uploaded} 🗑${
              summary.deletedLocal + summary.deletedRemote
            }${summary.conflicts > 0 ? ` (⚠${summary.conflicts})` : ""}`
          );
        }
      }

      if (summary.configUpdated) {
        new Notice(
          "Se actualizaron archivos de configuración (.obsidian/). Si cambiaste temas o plugins, recarga Obsidian para verlos."
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.setStatusText("Dropbox: error");
      new Notice(`Error al sincronizar con Dropbox: ${msg}`);
    } finally {
      this.setSyncingVisual(false);
    }
  }
}
