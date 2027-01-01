import { App, Modal } from "obsidian";
import type { SyncRunSummary } from "../types";

const TRIGGER_LABELS: Record<SyncRunSummary["trigger"], string> = {
  manual: "Manual",
  startup: "Inicio",
  foreground: "Al volver a la app",
  save: "Al guardar",
  interval: "Automática",
  "preview-confirm": "Desde vista previa",
};

export class SyncLogModal extends Modal {
  private readonly history: SyncRunSummary[];

  constructor(app: App, history: SyncRunSummary[]) {
    super(app);
    this.history = history;
  }

  onOpen(): void {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("dvs-modal");

    contentEl.createEl("h2", { text: "Historial de sincronización" });

    if (this.history.length === 0) {
      contentEl.createEl("p", {
        cls: "dvs-muted",
        text: "Aún no se ha ejecutado ninguna sincronización en esta sesión.",
      });
    } else {
      const container = contentEl.createDiv({ cls: "dvs-log-scroll" });
      for (const run of this.history) {
        const card = container.createEl("details", { cls: "dvs-log-card" });
        const timeStr = new Date(run.startedAt).toLocaleString("es", {
          dateStyle: "short",
          timeStyle: "medium",
        });
        const durationSec = ((run.finishedAt - run.startedAt) / 1000).toFixed(1);
        const summary = card.createEl("summary", { cls: "dvs-log-summary" });
        summary.createSpan({
          cls: "dvs-log-title",
          text: `${timeStr} · ${TRIGGER_LABELS[run.trigger]} (${durationSec}s)`,
        });
        summary.createSpan({
          cls: run.errors > 0 ? "dvs-error" : "dvs-muted",
          text: ` ↓${run.downloaded} ↑${run.uploaded} 🗑${
            run.deletedLocal + run.deletedRemote
          } ⚠${run.conflicts} ✗${run.errors}`,
        });

        const body = card.createDiv({ cls: "dvs-log-details" });
        if (run.aborted) {
          body.createEl("p", {
            cls: "dvs-warning-box",
            text: run.abortReason ?? "Sincronización cancelada.",
          });
        }
        if (run.entries.length === 0) {
          body.createEl("p", {
            cls: "dvs-muted",
            text: `Sin transferencias (${run.paired} archivo(s) emparejados).`,
          });
        } else {
          for (const entry of run.entries.slice(0, 150)) {
            const row = body.createDiv({ cls: "dvs-log-entry" });
            row.createSpan({
              cls: entry.ok ? "dvs-log-ok" : "dvs-error",
              text: entry.ok ? "✓" : "✗",
            });
            row.createSpan({
              cls: "dvs-preview-path",
              text: `${entry.action}: ${entry.path}`,
            });
            if (entry.message) {
              row.createSpan({ cls: "dvs-muted", text: entry.message });
            }
          }
          if (run.entries.length > 150) {
            body.createEl("p", {
              cls: "dvs-muted",
              text: `... y ${run.entries.length - 150} entrada(s) más.`,
            });
          }
        }
      }
    }

    const actions = contentEl.createDiv({ cls: "dvs-modal-actions" });
    const closeBtn = actions.createEl("button", {
      cls: "mod-cta dvs-touch-btn",
      text: "Cerrar",
    });
    closeBtn.addEventListener("click", () => this.close());
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
