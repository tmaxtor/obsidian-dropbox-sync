import { App, Modal, Notice, Setting } from "obsidian";
import { DropboxAuth, PkceSession } from "../dropbox/auth";
import { DropboxClient } from "../dropbox/client";

export interface AuthModalOptions {
  appKey: string;
  auth: DropboxAuth;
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

    try {
      this.pkce = await this.options.auth.startPkceFlow(this.options.appKey);
    } catch (err) {
      contentEl.createEl("p", {
        cls: "dvs-error",
        text: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const step1 = contentEl.createDiv({ cls: "dvs-step" });
    step1.createEl("h3", { text: "1. Abre el enlace de Dropbox y autoriza la app" });
    step1.createEl("p", {
      cls: "dvs-muted",
      text: "Se abrirá tu navegador. Inicia sesión si es necesario y presiona «Permitir». Al terminar, Dropbox te mostrará un código de autorización.",
    });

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
          this.options.appKey,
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
              appKey: this.options.appKey,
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
        statusEl.addClass("dvs-error");
        statusEl.setText(`Error: ${msg}`);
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
