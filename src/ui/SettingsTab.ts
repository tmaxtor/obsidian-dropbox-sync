import { App, Notice, PluginSettingTab, Setting } from "obsidian";
import type DropboxVaultSyncPlugin from "../main";
import { validateAppKey } from "../dropbox/auth";
import { normalizeRemoteRoot } from "../dropbox/http";
import type { ConflictStrategy } from "../types";
import { AuthModal, PKCE_TTL_MS } from "./AuthModal";
import { FolderPickerModal } from "./FolderPickerModal";
import { SyncLogModal } from "./SyncLogModal";

export class DropboxSyncSettingTab extends PluginSettingTab {
  private readonly plugin: DropboxVaultSyncPlugin;

  constructor(app: App, plugin: DropboxVaultSyncPlugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display(): void {
    const { containerEl } = this;
    containerEl.empty();
    containerEl.addClass("dvs-settings");

    const settings = this.plugin.settings;
    const isConnected = Boolean(settings.refreshToken || settings.accessToken);

    containerEl.createEl("h1", { text: "Dropbox Vault Sync" });

    // --- 1. Conexión con Dropbox ---
    containerEl.createEl("h2", { text: "1. Conexión con Dropbox" });

    const guide = containerEl.createEl("details", { cls: "dvs-guide" });
    guide.createEl("summary", {
      text: "Guía rápida: cómo crear tu App en Dropbox Console",
    });
    const list = guide.createEl("ol");
    list.createEl("li", {
      text: "Abre https://www.dropbox.com/developers/apps y pulsa «Create app».",
    });
    list.createEl("li", {
      text: "Elige «Scoped access» y luego «Full Dropbox» (necesario para sincronizar una carpeta que ya existe en tu Dropbox).",
    });
    list.createEl("li", {
      text: "Ponle un nombre único (por ejemplo, MiObsidianVaultSync) y crea la app.",
    });
    list.createEl("li", {
      text: "En la pestaña «Permissions», activa: account_info.read, files.metadata.read, files.metadata.write, files.content.read y files.content.write. Pulsa «Submit».",
    });
    list.createEl("li", {
      text: "En la pestaña «Settings», verifica que «Allow public clients (Implicit Grant & PKCE)» esté en Allow y copia tu «App key» (NO uses App secret).",
    });

    new Setting(containerEl)
      .setName("App Key de Dropbox")
      .setDesc("Clave pública de tu aplicación en Dropbox Developer Console (sin App Secret).")
      .addText((text) => {
        text
          .setPlaceholder("ej. abcd1234efgh5678")
          .setValue(settings.appKey)
          .onChange(async (value) => {
            const nextKey = value.trim();
            settings.appKey = nextKey;
            if (settings.pendingPkceAppKey !== nextKey) {
              settings.pendingPkceVerifier = "";
              settings.pendingPkceAppKey = "";
              settings.pendingPkceCreatedAt = 0;
            }
            await this.plugin.saveSettings();
          });
        text.inputEl.setAttribute("autocapitalize", "none");
        text.inputEl.setAttribute("autocorrect", "off");
      });

    const hasPendingPkce =
      Boolean(settings.pendingPkceVerifier) &&
      settings.pendingPkceAppKey === settings.appKey.trim() &&
      settings.pendingPkceCreatedAt > 0 &&
      Date.now() - settings.pendingPkceCreatedAt < PKCE_TTL_MS;

    const statusText = isConnected
      ? `Conectado como ${settings.accountName || "usuario"}${
          settings.accountEmail ? ` (${settings.accountEmail})` : ""
        }`
      : hasPendingPkce
      ? "Autorización pendiente: pulsa «Conectar con Dropbox» para pegar el código copiado."
      : "No conectado";

    const connSetting = new Setting(containerEl)
      .setName("Estado de la cuenta")
      .setDesc(statusText);

    if (!isConnected) {
      connSetting.addButton((btn) =>
        btn
          .setButtonText("Conectar con Dropbox")
          .setCta()
          .onClick(() => {
            let validKey: string;
            try {
              validKey = validateAppKey(settings.appKey);
            } catch (err) {
              new Notice(err instanceof Error ? err.message : String(err));
              return;
            }
            new AuthModal(this.app, {
              appKey: validKey,
              auth: this.plugin.auth,
              pendingPkce: settings.pendingPkceVerifier
                ? {
                    verifier: settings.pendingPkceVerifier,
                    appKey: settings.pendingPkceAppKey,
                    createdAt: settings.pendingPkceCreatedAt,
                  }
                : undefined,
              onSavePendingPkce: async (pkce) => {
                settings.pendingPkceVerifier = pkce.verifier;
                settings.pendingPkceAppKey = pkce.appKey;
                settings.pendingPkceCreatedAt = pkce.createdAt;
                await this.plugin.saveSettings();
              },
              onClearPendingPkce: async () => {
                settings.pendingPkceVerifier = "";
                settings.pendingPkceAppKey = "";
                settings.pendingPkceCreatedAt = 0;
                await this.plugin.saveSettings();
              },
              onSuccess: async (res) => {
                settings.accessToken = res.accessToken;
                settings.refreshToken = res.refreshToken;
                settings.accessTokenExpiresAt = res.expiresAt;
                settings.accountName = res.accountName;
                settings.accountEmail = res.accountEmail;
                await this.plugin.saveSettings();
                this.display();
              },
            }).open();
          })
      );
    } else {
      connSetting.addButton((btn) =>
        btn.setButtonText("Probar conexión").onClick(async () => {
          btn.setDisabled(true);
          try {
            const info = await this.plugin.client.getCurrentAccount();
            settings.accountName = info.name;
            settings.accountEmail = info.email;
            await this.plugin.saveSettings();
            new Notice(`Conexión correcta: ${info.name} (${info.email})`);
            this.display();
          } catch (err) {
            new Notice(
              `Error de conexión: ${err instanceof Error ? err.message : String(err)}`
            );
          } finally {
            btn.setDisabled(false);
          }
        })
      );
      connSetting.addButton((btn) =>
        btn
          .setButtonText("Desconectar")
          .setWarning()
          .onClick(async () => {
            await this.plugin.disconnectDropbox();
            new Notice("Cuenta de Dropbox desconectada.");
            this.display();
          })
      );
    }

    // --- 2. Carpeta del Vault en Dropbox ---
    containerEl.createEl("h2", { text: "2. Carpeta del Vault en Dropbox" });

    new Setting(containerEl)
      .setName("Ruta en Dropbox")
      .setDesc(
        "Carpeta donde ya viven tus notas (ej. /Obsidian/MiVault). Déjalo vacío para la raíz."
      )
      .addText((text) => {
        text
          .setPlaceholder("/Obsidian/MiVault")
          .setValue(settings.remotePath)
          .onChange(async (value) => {
            settings.remotePath = normalizeRemoteRoot(value);
            await this.plugin.saveSettings();
          });
      })
      .addButton((btn) =>
        btn.setButtonText("Explorar Dropbox").onClick(() => {
          if (!isConnected) {
            new Notice("Conecta tu cuenta de Dropbox primero.");
            return;
          }
          new FolderPickerModal(this.app, {
            client: this.plugin.client,
            initialPath: settings.remotePath,
            onSelect: async (selectedPath) => {
              settings.remotePath = normalizeRemoteRoot(selectedPath);
              await this.plugin.saveSettings();
              new Notice(
                `Carpeta seleccionada: ${settings.remotePath || "/ (raíz)"}`
              );
              this.display();
            },
          }).open();
        })
      );

    // --- 3. Sincronización y Conflictos ---
    containerEl.createEl("h2", { text: "3. Sincronización y conflictos" });

    new Setting(containerEl)
      .setName("Resolución de conflictos")
      .setDesc(
        "Qué hacer si una nota se modificó en dos dispositivos desde la última sincronización."
      )
      .addDropdown((dd) => {
        dd.addOption("newest-wins", "Sobrescribir con la versión más reciente");
        dd.addOption("keep-both", "Conservar ambas versiones (copia de conflicto)");
        dd.addOption("local-wins", "Dar prioridad al dispositivo local");
        dd.addOption("remote-wins", "Dar prioridad a Dropbox");
        dd.setValue(settings.conflictStrategy).onChange(async (val) => {
          settings.conflictStrategy = val as ConflictStrategy;
          await this.plugin.saveSettings();
        });
      });

    new Setting(containerEl)
      .setName(`Sincronizar configuración (${this.app.vault.configDir}/)`)
      .setDesc(
        "Incluye temas, snippets, plugins y ajustes de Obsidian. Los archivos de sesión (workspace.json) y los datos/estado de este plugin siempre quedan protegidos localmente."
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.syncConfigDir).onChange(async (val) => {
          settings.syncConfigDir = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Tamaño máximo por archivo (MB)")
      .setDesc("Archivos más grandes se omiten sin eliminarse. Usa 0 para no imponer límite.")
      .addText((text) => {
        text
          .setValue(String(settings.maxFileSizeMB))
          .onChange(async (val) => {
            const parsed = Number(val);
            if (Number.isFinite(parsed) && parsed >= 0) {
              settings.maxFileSizeMB = parsed;
              await this.plugin.saveSettings();
            }
          });
        text.inputEl.type = "number";
        text.inputEl.min = "0";
      });

    new Setting(containerEl)
      .setName("Patrones excluidos")
      .setDesc(
        "Un patrón por línea (admite * y **). Se aplican tanto a la raíz como dentro de .obsidian/."
      )
      .addTextArea((area) => {
        area
          .setValue(settings.excludePatterns.join("\n"))
          .onChange(async (val) => {
            settings.excludePatterns = val
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter((line) => line.length > 0);
            await this.plugin.saveSettings();
          });
        area.inputEl.rows = 6;
        area.inputEl.addClass("dvs-textarea");
      });

    // --- 4. Automatización ---
    containerEl.createEl("h2", { text: "4. Automatización" });

    new Setting(containerEl)
      .setName("Sincronizar al iniciar Obsidian")
      .setDesc("Ejecuta una sincronización automática pocos segundos después de abrir el vault.")
      .addToggle((toggle) =>
        toggle.setValue(settings.syncOnStartup).onChange(async (val) => {
          settings.syncOnStartup = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Sincronizar al volver a la app (Android)")
      .setDesc("Comprueba cambios cuando regresas a Obsidian desde otra aplicación.")
      .addToggle((toggle) =>
        toggle.setValue(settings.syncOnForeground).onChange(async (val) => {
          settings.syncOnForeground = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Sincronizar automáticamente al guardar notas")
      .setDesc("Agrupa tus ediciones y sincroniza tras unos segundos sin cambios.")
      .addToggle((toggle) =>
        toggle.setValue(settings.autoSyncOnSave).onChange(async (val) => {
          settings.autoSyncOnSave = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Espera tras guardar (segundos)")
      .addText((text) => {
        text
          .setValue(String(settings.autoSyncDebounceSec))
          .onChange(async (val) => {
            const parsed = Number(val);
            if (Number.isFinite(parsed) && parsed >= 3) {
              settings.autoSyncDebounceSec = Math.round(parsed);
              await this.plugin.saveSettings();
            }
          });
        text.inputEl.type = "number";
        text.inputEl.min = "3";
      });

    new Setting(containerEl)
      .setName("Intervalo automático (minutos)")
      .setDesc("Frecuencia de sincronización periódica. Usa 0 para desactivar.")
      .addText((text) => {
        text
          .setValue(String(settings.autoSyncIntervalMin))
          .onChange(async (val) => {
            const parsed = Number(val);
            if (Number.isFinite(parsed) && parsed >= 0) {
              settings.autoSyncIntervalMin = Math.round(parsed);
              await this.plugin.saveSettings();
              this.plugin.reconfigureScheduler();
            }
          });
        text.inputEl.type = "number";
        text.inputEl.min = "0";
      });

    new Setting(containerEl)
      .setName("Solo Wi-Fi para sincronización automática")
      .setDesc(
        "Evita consumos en datos móviles cuando Android reporta conexión celular o ahorro de datos. La sincronización manual siempre funciona."
      )
      .addToggle((toggle) =>
        toggle.setValue(settings.wifiOnlyAutoSync).onChange(async (val) => {
          settings.wifiOnlyAutoSync = val;
          await this.plugin.saveSettings();
        })
      );

    new Setting(containerEl)
      .setName("Notificaciones discretas")
      .setDesc("Oculta los avisos de sincronizaciones automáticas cuando no hubo errores ni cambios.")
      .addToggle((toggle) =>
        toggle.setValue(settings.quietAutoSyncNotices).onChange(async (val) => {
          settings.quietAutoSyncNotices = val;
          await this.plugin.saveSettings();
        })
      );

    // --- 5. Acciones y Diagnóstico ---
    containerEl.createEl("h2", { text: "5. Acciones y diagnóstico" });

    new Setting(containerEl)
      .setName("Sincronización manual")
      .setDesc("Ejecuta una sincronización ahora o revisa primero qué archivos cambiarán.")
      .addButton((btn) =>
        btn
          .setButtonText("Sincronizar ahora")
          .setCta()
          .onClick(() => {
            void this.plugin.triggerSync("manual");
          })
      )
      .addButton((btn) =>
        btn.setButtonText("Vista previa").onClick(() => {
          void this.plugin.openPreview();
        })
      );

    new Setting(containerEl)
      .setName("Historial y mantenimiento")
      .setDesc(
        "Consulta los registros de esta sesión o reinicia el índice local para volver a emparejar todo por hash sin borrar archivos."
      )
      .addButton((btn) =>
        btn.setButtonText("Ver historial").onClick(() => {
          new SyncLogModal(this.app, this.plugin.engine.history).open();
        })
      )
      .addButton((btn) =>
        btn
          .setButtonText("Reiniciar índice local")
          .setWarning()
          .onClick(async () => {
            await this.plugin.engine.resetLocalIndex();
            new Notice(
              "Índice local reiniciado. La próxima sincronización emparejará los archivos por contenido sin eliminar nada."
            );
          })
      );
  }
}
