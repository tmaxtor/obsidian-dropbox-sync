import {
  bytesToBase64Url,
  generateRandomVerifier,
  sha256,
} from "../crypto/sha256";
import { extractDropboxErrorMessage, HttpTransport } from "./http";

const AUTHORIZE_URL = "https://www.dropbox.com/oauth2/authorize";
const TOKEN_URL = "https://api.dropboxapi.com/oauth2/token";
const REVOKE_URL = "https://api.dropboxapi.com/2/auth/token/revoke";

export interface PkceSession {
  authUrl: string;
  codeVerifier: string;
  codeChallenge: string;
}

export interface TokenResult {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  accountId?: string;
}

function encodeFormBody(params: Record<string, string>): string {
  return Object.entries(params)
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
    .join("&");
}

const VALID_VERIFIER_RE = /^[A-Za-z0-9\-._~]{43,128}$/;

export function validateAppKey(appKey: string): string {
  const cleanKey = appKey.trim();
  if (!cleanKey) {
    throw new Error("Debes ingresar tu App Key de Dropbox.");
  }
  if (cleanKey.startsWith("sl.") || cleanKey.length > 40) {
    throw new Error(
      "El valor ingresado parece un Access Token o es demasiado largo. Usa la «App key» corta (~15 caracteres) de la pestaña Settings en Dropbox Developer Console."
    );
  }
  if (/\s/.test(cleanKey)) {
    throw new Error("La App Key no debe contener espacios.");
  }
  return cleanKey;
}

export class DropboxAuth {
  private readonly transport: HttpTransport;
  private inflightRefresh: Promise<TokenResult> | null = null;

  constructor(transport: HttpTransport) {
    this.transport = transport;
  }

  getTransport(): HttpTransport {
    return this.transport;
  }

  /**
   * Inicia el flujo OAuth 2.0 PKCE sin redirect_uri para que Dropbox muestre
   * el código directamente en el navegador del dispositivo Android o escritorio.
   */
  async startPkceFlow(
    appKey: string,
    existingVerifier?: string
  ): Promise<PkceSession> {
    const cleanKey = validateAppKey(appKey);
    const codeVerifier =
      existingVerifier && VALID_VERIFIER_RE.test(existingVerifier)
        ? existingVerifier
        : generateRandomVerifier(64);
    const verifierBytes = new TextEncoder().encode(codeVerifier);
    const digest = await sha256(verifierBytes);
    const codeChallenge = bytesToBase64Url(digest);

    const query = [
      `client_id=${encodeURIComponent(cleanKey)}`,
      "response_type=code",
      "token_access_type=offline",
      `code_challenge=${encodeURIComponent(codeChallenge)}`,
      "code_challenge_method=S256",
    ].join("&");

    return {
      authUrl: `${AUTHORIZE_URL}?${query}`,
      codeVerifier,
      codeChallenge,
    };
  }

  async exchangeAuthCode(
    appKey: string,
    code: string,
    codeVerifier: string
  ): Promise<TokenResult> {
    const cleanKey = appKey.trim();
    const cleanCode = code.trim();
    if (!cleanKey || !cleanCode || !codeVerifier) {
      throw new Error("Faltan datos para completar la autorización con Dropbox.");
    }

    const res = await this.transport.request({
      url: TOKEN_URL,
      method: "POST",
      contentType: "application/x-www-form-urlencoded",
      body: encodeFormBody({
        code: cleanCode,
        grant_type: "authorization_code",
        client_id: cleanKey,
        code_verifier: codeVerifier,
      }),
    });

    if (res.status < 200 || res.status >= 300) {
      throw new Error(
        extractDropboxErrorMessage(res.status, res.text, res.json)
      );
    }

    const data = (res.json ?? JSON.parse(res.text)) as Record<string, unknown>;
    const accessToken = String(data.access_token ?? "");
    const refreshToken = String(data.refresh_token ?? "");
    const expiresIn = Number(data.expires_in ?? 14400);

    if (!accessToken) {
      throw new Error("Dropbox no devolvió un access_token válido.");
    }

    return {
      accessToken,
      refreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
      accountId: typeof data.account_id === "string" ? data.account_id : undefined,
    };
  }

  async refreshAccessToken(
    appKey: string,
    refreshToken: string
  ): Promise<TokenResult> {
    if (this.inflightRefresh) {
      return this.inflightRefresh;
    }

    const task = (async (): Promise<TokenResult> => {
      const cleanKey = appKey.trim();
      const cleanRefresh = refreshToken.trim();
      if (!cleanKey || !cleanRefresh) {
        throw new Error(
          "La sesión de Dropbox expiró y no hay refresh token disponible. Vuelve a conectar tu cuenta."
        );
      }

      const res = await this.transport.request({
        url: TOKEN_URL,
        method: "POST",
        contentType: "application/x-www-form-urlencoded",
        body: encodeFormBody({
          grant_type: "refresh_token",
          refresh_token: cleanRefresh,
          client_id: cleanKey,
        }),
      });

      if (res.status < 200 || res.status >= 300) {
        throw new Error(
          extractDropboxErrorMessage(res.status, res.text, res.json)
        );
      }

      const data = (res.json ?? JSON.parse(res.text)) as Record<string, unknown>;
      const accessToken = String(data.access_token ?? "");
      const expiresIn = Number(data.expires_in ?? 14400);
      if (!accessToken) {
        throw new Error("No se pudo renovar el token de acceso de Dropbox.");
      }

      return {
        accessToken,
        refreshToken:
          typeof data.refresh_token === "string" && data.refresh_token
            ? data.refresh_token
            : cleanRefresh,
        expiresAt: Date.now() + expiresIn * 1000,
      };
    })();

    this.inflightRefresh = task;
    try {
      return await task;
    } finally {
      this.inflightRefresh = null;
    }
  }

  async revokeToken(accessToken: string): Promise<void> {
    if (!accessToken) return;
    try {
      await this.transport.request({
        url: REVOKE_URL,
        method: "POST",
        headers: {
          Authorization: `Bearer ${accessToken}`,
        },
      });
    } catch {
      // Revocación de mejor esfuerzo al desconectar
    }
  }
}
