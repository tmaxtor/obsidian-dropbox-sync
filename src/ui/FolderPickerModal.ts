import { App, Modal, Notice } from "obsidian";
import { DropboxClient } from "../dropbox/client";
import { joinRemotePath, normalizeRemoteRoot } from "../dropbox/http";
import type { DropboxFolderMetadata } from "../types";

export interface FolderPickerOptions {
  client: DropboxClient;
  initialPath: string;
  onSelect: (selectedPath: string) => Promise<void> | void;
}

export class FolderPickerModal extends Modal {
  private readonly options: FolderPickerOptions;
  private currentPath: string;
  private listContainer!: HTMLElement;
  private breadcrumbEl!: HTMLElement;
  private statusEl!: HTMLElement;
  private newFolderInputEl!: HTMLInputElement;
  private showNewFolderRow = false;
  private newFolderRow!: HTMLElement;

  constructor(app: App, options: FolderPickerOptions) {
    super(app);
    this.options = options;
    this.currentPath = normalizeRemoteRoot(options.initialPath);
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("dvs-modal");

    contentEl.createEl("h2", { text: "Seleccionar carpeta en Dropbox" });

    this.breadcrumbEl = contentEl.createDiv({ cls: "dvs-breadcrumb" });

    const navBar = contentEl.createDiv({ cls: "dvs-btn-row" });
    const upBtn = navBar.createEl("button", {
      cls: "dvs-touch-btn",
      text: "Subir un nivel",
    });
    upBtn.addEventListener("click", () => {
      this.goUp();
    });

    const toggleNewBtn = navBar.createEl("button", {
      cls: "dvs-touch-btn",
      text: "Crear carpeta aquí",
    });
    toggleNewBtn.addEventListener("click", () => {
      this.showNewFolderRow = !this.showNewFolderRow;
      this.newFolderRow.toggleClass("dvs-hidden", !this.showNewFolderRow);
      if (this.showNewFolderRow) {
        this.newFolderInputEl.focus();
      }
    });

    this.newFolderRow = contentEl.createDiv({ cls: "dvs-new-folder-row dvs-hidden" });
    this.newFolderInputEl = this.newFolderRow.createEl("input", {
      type: "text",
      placeholder: "Nombre de la nueva carpeta",
      cls: "dvs-full-input",
    });
    const createBtn = this.newFolderRow.createEl("button", {
      cls: "mod-cta dvs-touch-btn",
      text: "Crear",
    });
    createBtn.addEventListener("click", () => {
      void this.createFolderHere();
    });

    this.statusEl = contentEl.createDiv({ cls: "dvs-status-msg" });
    this.listContainer = contentEl.createDiv({ cls: "dvs-folder-list" });

    const actions = contentEl.createDiv({ cls: "dvs-modal-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "dvs-touch-btn",
      text: "Cancelar",
    });
    cancelBtn.addEventListener("click", () => this.close());

    const selectBtn = actions.createEl("button", {
      cls: "mod-cta dvs-touch-btn",
      text: "Seleccionar esta carpeta",
    });
    selectBtn.addEventListener("click", async () => {
      await this.options.onSelect(this.currentPath);
      this.close();
    });

    void this.loadCurrentFolder();
  }

  private goUp(): void {
    if (!this.currentPath) return;
    const parts = this.currentPath.split("/").filter(Boolean);
    parts.pop();
    this.currentPath = parts.length > 0 ? "/" + parts.join("/") : "";
    void this.loadCurrentFolder();
  }

  private async createFolderHere(): Promise<void> {
    const name = this.newFolderInputEl.value.trim();
    if (!name || name.includes("/") || name.includes("\\")) {
      new Notice("Ingresa un nombre de carpeta válido (sin barras).");
      return;
    }
    const target = joinRemotePath(this.currentPath, name);
    try {
      await this.options.client.createFolder(target);
      this.newFolderInputEl.value = "";
      this.showNewFolderRow = false;
      this.newFolderRow.addClass("dvs-hidden");
      this.currentPath = target;
      new Notice(`Carpeta creada: ${target}`);
      await this.loadCurrentFolder();
    } catch (err) {
      new Notice(
        `No se pudo crear la carpeta: ${err instanceof Error ? err.message : String(err)}`
      );
    }
  }

  private async loadCurrentFolder(): Promise<void> {
    this.breadcrumbEl.setText(
      `Ruta actual: ${this.currentPath || "/ (raíz de Dropbox)"}`
    );
    this.listContainer.empty();
    this.statusEl.removeClass("dvs-error");
    this.statusEl.setText("Cargando carpetas...");

    let folders: DropboxFolderMetadata[];
    try {
      folders = await this.options.client.listSubfolders(this.currentPath);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (this.currentPath && msg.includes("path/not_found")) {
        this.currentPath = "";
        await this.loadCurrentFolder();
        return;
      }
      this.statusEl.addClass("dvs-error");
      this.statusEl.setText(`Error: ${msg}`);
      return;
    }

    if (folders.length === 0) {
      this.statusEl.setText("No hay subcarpetas aquí. Puedes seleccionar esta carpeta o crear una nueva.");
      return;
    }

    this.statusEl.setText(`${folders.length} carpeta(s) encontrada(s). Toca una para abrirla.`);
    for (const folder of folders) {
      const row = this.listContainer.createEl("button", {
        cls: "dvs-folder-item",
        text: `📁 ${folder.name}`,
      });
      row.addEventListener("click", () => {
        this.currentPath = normalizeRemoteRoot(folder.pathDisplay);
        void this.loadCurrentFolder();
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
