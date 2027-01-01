import { App, Modal, Notice, Setting } from "obsidian";
import { DropboxAuth, PkceSession } from "../dropbox/auth";
import { DropboxClient } from "../dropbox/client";

export const PKCE_TTL_MS = 30 * 60 * 1000;

export interface PendingPkceData {
  verifier: string;
  appKey: string;
  createdAt: number;
}

export interface AuthModalOptions {
  appKey: string;
  auth: DropboxAuth;
  pendingPkce?: PendingPkceData;
  onSavePendingPkce: (pkce: PendingPkceData) => Promise<void>;
  onClearPendingPkce: () => Promise<void>;
  onSuccess: (result: {
    accessToken: string;
    refreshToken: string;
    expiresAt: number;
    accountName: string;
    accountEmail: string;
  }) => Promise<void>;
}

export class AuthModal extends Modal {
  private readonly options: AuthModalOptions;
  private pkce: PkceSession | null = null;
  private codeInput = "";
  private isSubmitting = false;

  constructor(app: App, options: AuthModalOptions) {
    super(app);
    this.options = options;
  }

  async onOpen(): Promise<void> {
    const { contentEl } = this;
    contentEl.empty();
    contentEl.addClass("dvs-modal");

    contentEl.createEl("h2", { text: "Conectar cuenta de Dropbox" });

    const cleanKey = this.options.appKey.trim();
    const pending = this.options.pendingPkce;
    const canReuse =
      Boolean(pending?.verifier) &&
      pending?.appKey === cleanKey &&
      typeof pending?.createdAt === "number" &&
      Date.now() - pending.createdAt < PKCE_TTL_MS;

    try {
      if (canReuse && pending) {
        this.pkce = await this.options.auth.startPkceFlow(
          cleanKey,
          pending.verifier
        );
      } else {
        this.pkce = await this.options.auth.startPkceFlow(cleanKey);
        await this.options.onSavePendingPkce({
          verifier: this.pkce.codeVerifier,
          appKey: cleanKey,
          createdAt: Date.now(),
        });
      }
    } catch (err) {
      contentEl.createEl("p", {
        cls: "dvs-error",
        text: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const step1 = contentEl.createDiv({ cls: "dvs-step" });
    step1.createEl("h3", { text: "1. Abre el enlace de Dropbox y autoriza la app" });
    if (canReuse) {
      step1.createEl("p", {
        cls: "dvs-muted",
        text: "Sesión de autorización activa: si ya copiaste el código en tu navegador, pégalo abajo directamente.",
      });
    } else {
      step1.createEl("p", {
        cls: "dvs-muted",
        text: "Se abrirá tu navegador. Inicia sesión si es necesario y presiona «Permitir». Al terminar, Dropbox te mostrará un código de autorización.",
      });
    }

    const btnRow = step1.createDiv({ cls: "dvs-btn-row" });
    const openBtn = btnRow.createEl("button", {
      cls: "mod-cta dvs-touch-btn",
      text: "Abrir Dropbox",
    });
    openBtn.addEventListener("click", () => {
      if (this.pkce) {
        window.open(this.pkce.authUrl, "_blank", "noopener,noreferrer");
      }
    });

    const copyBtn = btnRow.createEl("button", {
      cls: "dvs-touch-btn",
      text: "Copiar enlace",
    });
    copyBtn.addEventListener("click", async () => {
      if (!this.pkce) return;
      try {
        await navigator.clipboard.writeText(this.pkce.authUrl);
        new Notice("Enlace de autorización copiado.");
      } catch {
        new Notice("No se pudo copiar automáticamente. Usa «Abrir Dropbox».");
      }
    });

    const regenerateBtn = btnRow.createEl("button", {
      cls: "dvs-touch-btn",
      text: "Generar nuevo enlace",
    });
    regenerateBtn.addEventListener("click", async () => {
      try {
        const fresh = await this.options.auth.startPkceFlow(cleanKey);
        this.pkce = fresh;
        await this.options.onSavePendingPkce({
          verifier: fresh.codeVerifier,
          appKey: cleanKey,
          createdAt: Date.now(),
        });
        new Notice(
          "Se generó un nuevo enlace de autorización. Ábrelo para obtener un código nuevo."
        );
      } catch (err) {
        new Notice(err instanceof Error ? err.message : String(err));
      }
    });

    const step2 = contentEl.createDiv({ cls: "dvs-step" });
    step2.createEl("h3", {
      text: "2. Copia el código que muestra Dropbox y pégalo aquí",
    });

    let codeEl: HTMLInputElement | null = null;
    new Setting(step2)
      .setName("Código de autorización")
      .addText((text) => {
        codeEl = text.inputEl;
        text
          .setPlaceholder("Pega el código aquí")
          .onChange((val) => {
            this.codeInput = val.trim();
          });
        text.inputEl.addClass("dvs-full-input");
        text.inputEl.setAttribute("autocapitalize", "none");
        text.inputEl.setAttribute("autocorrect", "off");
      });

    const statusEl = step2.createDiv({ cls: "dvs-status-msg" });

    const actions = contentEl.createDiv({ cls: "dvs-modal-actions" });
    const cancelBtn = actions.createEl("button", {
      cls: "dvs-touch-btn",
      text: "Cancelar",
    });
    cancelBtn.addEventListener("click", () => this.close());

    const connectBtn = actions.createEl("button", {
      cls: "mod-cta dvs-touch-btn",
      text: "Conectar",
    });

    const doConnect = async () => {
      if (this.isSubmitting || !this.pkce) return;
      const code = (this.codeInput || codeEl?.value || "").trim();
      if (!code) {
        statusEl.setText("Pega primero el código que te mostró Dropbox.");
        statusEl.addClass("dvs-error");
        return;
      }

      this.isSubmitting = true;
      connectBtn.disabled = true;
      connectBtn.setText("Conectando...");
      statusEl.removeClass("dvs-error");
      statusEl.setText("Intercambiando código con Dropbox...");

      try {
        const tokens = await this.options.auth.exchangeAuthCode(
          cleanKey,
          code,
          this.pkce.codeVerifier
        );

        let accountName = "Cuenta conectada";
        let accountEmail = "";
        try {
          const tempClient = new DropboxClient({
            transport: this.options.auth.getTransport(),
            auth: this.options.auth,
            getCredentials: () => ({
              appKey: cleanKey,
              accessToken: tokens.accessToken,
              refreshToken: tokens.refreshToken,
              accessTokenExpiresAt: tokens.expiresAt,
            }),
            onTokensUpdated: () => {},
          });
          const account = await tempClient.getCurrentAccount();
          accountName = account.name;
          accountEmail = account.email;
        } catch {
          // Si falla account_info.read no bloqueamos la conexión
        }

        await this.options.onClearPendingPkce();
        await this.options.onSuccess({
          accessToken: tokens.accessToken,
          refreshToken: tokens.refreshToken,
          expiresAt: tokens.expiresAt,
          accountName,
          accountEmail,
        });

        new Notice(`Dropbox conectado: ${accountName}`);
        this.close();
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        const lower = msg.toLowerCase();
        statusEl.addClass("dvs-error");
        if (
          lower.includes("invalid code verifier") ||
          lower.includes("expired") ||
          lower.includes("doesn't exist")
        ) {
          statusEl.setText(
            "El código no coincide con el enlace activo o ya caducó. Pulsa «Abrir Dropbox» para obtener un código nuevo y pégalo aquí sin generar otro enlace."
          );
        } else {
          statusEl.setText(`Error: ${msg}`);
        }
        connectBtn.disabled = false;
        connectBtn.setText("Conectar");
        this.isSubmitting = false;
      }
    };

    connectBtn.addEventListener("click", () => {
      void doConnect();
    });
  }

  onClose(): void {
    this.contentEl.empty();
  }
}
