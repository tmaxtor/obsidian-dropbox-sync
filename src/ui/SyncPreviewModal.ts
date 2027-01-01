import { App, Modal } from "obsidian";
import type { SyncAction, SyncActionReason, SyncPlan } from "../types";

export interface SyncPreviewModalOptions {
  plan: SyncPlan;
  isMassDeleteWarning?: boolean;
  onConfirm: () => Promise<void> | void;
}

const REASON_LABELS: Record<SyncActionReason, string> = {
  "identical-content": "Contenido idéntico",
  "local-only-new": "Nuevo local",
  "local-modified": "Modificado local",
  "local-edit-beats-delete": "Edición local conserva archivo",
  "remote-only-new": "Nuevo en Dropbox",
  "remote-modified": "Modificado en Dropbox",
  "remote-edit-beats-delete": "Edición remota conserva archivo",
  "conflict-local-newer": "Conflicto: gana local (más reciente)",
  "conflict-remote-newer": "Conflicto: gana Dropbox (más reciente)",
  "conflict-local-wins": "Conflicto: gana local",
  "conflict-remote-wins": "Conflicto: gana Dropbox",
  "conflict-keep-both": "Conflicto: guardar ambas versiones",
  "deleted-remotely": "Eliminado en Dropbox",
  "deleted-locally": "Eliminado localmente",
  "missing-both": "Ausente en ambos lados",
  "exceeds-max-size": "Supera el límite de tamaño",
};

export class SyncPreviewModal extends Modal {
  private readonly options: SyncPreviewModalOptions;

  constructor(app: App, options: SyncPreviewModalOptions) {
    super(app);
    this.options = options;
  }

  onOpen(): void {
    const { contentEl } = this;
    const { plan, isMassDeleteWarning } = this.options;
    contentEl.empty();
    contentEl.addClass("dvs-modal");

    contentEl.createEl("h2", {
      text: isMassDeleteWarning
        ? "Confirmar eliminaciones masivas"
        : "Vista previa de sincronización",
    });

    if (isMassDeleteWarning) {
      contentEl.createEl("p", {
        cls: "dvs-warning-box",
        text: `Se detectaron ${
          plan.counts.deleteLocal + plan.counts.deleteRemote
        } eliminaciones de ${
          plan.totalIndexed
        } archivos indexados. Revisa cuidadosamente antes de continuar.`,
      });
    }

    const summary = contentEl.createDiv({ cls: "dvs-summary-grid" });
    this.addPill(summary, `↓ Descargas: ${plan.counts.download}`, "download");
    this.addPill(summary, `↑ Subidas: ${plan.counts.upload}`, "upload");
    this.addPill(summary, `⚠ Conflictos: ${plan.counts.conflict}`, "conflict");
    this.addPill(
      summary,
      `🗑 Eliminaciones: ${plan.counts.deleteLocal + plan.counts.deleteRemote}`,
      "delete"
    );
    this.addPill(summary, `✓ Emparejados: ${plan.counts.pair}`, "pair");
    if (plan.counts.skip > 0) {
      this.addPill(summary, `⊘ Omitidos: ${plan.counts.skip}`, "skip");
    }

    const downloads = plan.actions.filter((a) => a.type === "download");
    const uploads = plan.actions.filter((a) => a.type === "upload");
    const conflicts = plan.actions.filter(
      (a) => a.type === "conflict-keep-both" || a.reason.startsWith("conflict-")
    );
    const deletes = plan.actions.filter(
      (a) => a.type === "delete-local" || a.type === "delete-remote"
    );
    const skipped = plan.actions.filter((a) => a.type === "skip");

    const hasChanges =
      downloads.length + uploads.length + conflicts.length + deletes.length > 0;

    if (!hasChanges && skipped.length === 0) {
      contentEl.createEl("p", {
        cls: "dvs-muted",
        text: "Tu vault ya está sincronizado con Dropbox. No hay cambios pendientes.",
      });
    } else {
      const list = contentEl.createDiv({ cls: "dvs-preview-scroll" });
      this.renderSection(list, "Conflictos", conflicts);
      this.renderSection(list, "Descargas desde Dropbox", downloads);
      this.renderSection(list, "Subidas hacia Dropbox", uploads);
      this.renderSection(list, "Eliminaciones", deletes);
      this.renderSection(list, "Omitidos", skipped);
    }

    const actions = contentEl.createDiv({ cls: "dvs-modal-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "dvs-touch-btn",
      text: "Cancelar",
    });
    cancelBtn.addEventListener("click", () => this.close());

    if (hasChanges || plan.counts.pair > 0 || plan.counts.pruneIndex > 0) {
      const confirmBtn = actions.createEl("button", {
        cls: isMassDeleteWarning ? "mod-warning dvs-touch-btn" : "mod-cta dvs-touch-btn",
        text: "Ejecutar sincronización",
      });
      confirmBtn.addEventListener("click", () => {
        this.close();
        void this.options.onConfirm();
      });
    }
  }

  private addPill(parent: HTMLElement, text: string, variant: string): void {
    parent.createSpan({ cls: `dvs-pill dvs-pill-${variant}`, text });
  }

  private renderSection(parent: HTMLElement, title: string, items: SyncAction[]): void {
    if (items.length === 0) return;
    const section = parent.createDiv({ cls: "dvs-preview-section" });
    section.createEl("h4", { text: `${title} (${items.length})` });

    const limit = 100;
    const slice = items.slice(0, limit);
    for (const item of slice) {
      const row = section.createDiv({ cls: "dvs-preview-row" });
      row.createSpan({ cls: "dvs-preview-path", text: item.path });
      const label = item.conflictCopyPath
        ? `${REASON_LABELS[item.reason]} → ${item.conflictCopyPath}`
        : REASON_LABELS[item.reason];
      row.createSpan({ cls: "dvs-preview-reason", text: label });
    }
    if (items.length > limit) {
      section.createEl("p", {
        cls: "dvs-muted",
        text: `... y ${items.length - limit} archivo(s) más.`,
      });
    }
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
