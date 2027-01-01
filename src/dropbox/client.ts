import type {
  DropboxFileMetadata,
  DropboxFolderMetadata,
} from "../types";
import { DropboxAuth, TokenResult } from "./auth";
import {
  encodeDropboxApiArg,
  extractDropboxErrorMessage,
  formatDropboxTimestamp,
  HttpRequest,
  HttpResponse,
  HttpTransport,
  normalizeRemoteRoot,
  sleep,
} from "./http";

const API_BASE = "https://api.dropboxapi.com/2";
const CONTENT_BASE = "https://content.dropboxapi.com/2";

/**
 * Fragmento de 4 MB para evitar límites de memoria/base64 de requestUrl en Android.
 */
export const UPLOAD_CHUNK_SIZE = 4 * 1024 * 1024;
const TOKEN_REFRESH_MARGIN_MS = 60_000;
const MAX_RETRY_ATTEMPTS = 4;

export interface DropboxCredentials {
  appKey: string;
  accessToken: string;
  refreshToken: string;
  accessTokenExpiresAt: number;
}

export interface DropboxAccountInfo {
  accountId: string;
  name: string;
  email: string;
}

export interface ListAllFilesResult {
  rootExists: boolean;
  files: DropboxFileMetadata[];
}

export interface DownloadResult {
  data: ArrayBuffer;
  metadata: DropboxFileMetadata;
}

interface RawDropboxEntry {
  ".tag": string;
  id?: string;
  name: string;
  path_display?: string;
  path_lower?: string;
  rev?: string;
  size?: number;
  content_hash?: string;
  client_modified?: string;
  server_modified?: string;
  is_downloadable?: boolean;
}

function parseTimestamp(value: string | undefined): number {
  if (!value) return 0;
  const ms = Date.parse(value);
  return Number.isFinite(ms) ? ms : 0;
}

function toFileMetadata(entry: RawDropboxEntry): DropboxFileMetadata {
  const pathDisplay = (entry.path_display ?? `/${entry.name}`).normalize("NFC");
  const pathLower = (entry.path_lower ?? pathDisplay.toLowerCase()).normalize("NFC");
  const serverModifiedMs = parseTimestamp(entry.server_modified);
  const clientModifiedMs = parseTimestamp(entry.client_modified) || serverModifiedMs;
  return {
    id: entry.id ?? "",
    name: entry.name.normalize("NFC"),
    pathDisplay,
    pathLower,
    rev: entry.rev ?? "",
    size: typeof entry.size === "number" ? entry.size : 0,
    contentHash: entry.content_hash ?? "",
    clientModifiedMs,
    serverModifiedMs,
  };
}

function toFolderMetadata(entry: RawDropboxEntry): DropboxFolderMetadata {
  const pathDisplay = (entry.path_display ?? `/${entry.name}`).normalize("NFC");
  const pathLower = (entry.path_lower ?? pathDisplay.toLowerCase()).normalize("NFC");
  return {
    id: entry.id ?? "",
    name: entry.name.normalize("NFC"),
    pathDisplay,
    pathLower,
  };
}

function isErrorTag(res: HttpResponse, substring: string): boolean {
  const json = res.json as Record<string, unknown> | null;
  if (json && typeof json.error_summary === "string") {
    return json.error_summary.includes(substring);
  }
  return res.text.includes(substring);
}

function parseRetryAfterMs(headers: Record<string, string>, attempt: number): number {
  const retryAfter = headers["retry-after"];
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, 30_000);
    }
  }
  return Math.min(500 * Math.pow(2, attempt), 10_000);
}

function sliceExactArrayBuffer(source: ArrayBuffer, start: number, end: number): ArrayBuffer {
  const view = new Uint8Array(source, start, end - start);
  const copy = new Uint8Array(view.byteLength);
  copy.set(view);
  return copy.buffer;
}

export class DropboxApiError extends Error {
  readonly status: number;
  readonly summary: string;

  constructor(status: number, message: string, summary = "") {
    super(message);
    this.name = "DropboxApiError";
    this.status = status;
    this.summary = summary;
  }
}

export class DropboxClient {
  private readonly transport: HttpTransport;
  private readonly auth: DropboxAuth;
  private readonly getCredentials: () => DropboxCredentials;
  private readonly onTokensUpdated: (tokens: TokenResult) => Promise<void> | void;
  private readonly delayFn: (ms: number) => Promise<void>;

  constructor(options: {
    transport: HttpTransport;
    auth: DropboxAuth;
    getCredentials: () => DropboxCredentials;
    onTokensUpdated: (tokens: TokenResult) => Promise<void> | void;
    delayFn?: (ms: number) => Promise<void>;
  }) {
    this.transport = options.transport;
    this.auth = options.auth;
    this.getCredentials = options.getCredentials;
    this.onTokensUpdated = options.onTokensUpdated;
    this.delayFn = options.delayFn ?? sleep;
  }

  private async ensureAccessToken(forceRefresh = false): Promise<string> {
    const creds = this.getCredentials();
    if (!creds.accessToken && !creds.refreshToken) {
      throw new Error(
        "No hay una cuenta de Dropbox conectada. Abre los ajustes del plugin y conecta tu cuenta."
      );
    }

    const isExpiring =
      creds.accessTokenExpiresAt > 0 &&
      Date.now() + TOKEN_REFRESH_MARGIN_MS >= creds.accessTokenExpiresAt;

    if (forceRefresh || !creds.accessToken || (isExpiring && creds.refreshToken)) {
      if (!creds.refreshToken) {
        if (!forceRefresh && creds.accessToken) return creds.accessToken;
        throw new Error(
          "Tu sesión de Dropbox expiró y no hay refresh token. Vuelve a conectar tu cuenta."
        );
      }
      const updated = await this.auth.refreshAccessToken(
        creds.appKey,
        creds.refreshToken
      );
      await this.onTokensUpdated(updated);
      return updated.accessToken;
    }

    return creds.accessToken;
  }

  private async requestWithAuth(
    buildRequest: (token: string) => HttpRequest
  ): Promise<HttpResponse> {
    let refreshedOnce = false;

    for (let attempt = 0; attempt < MAX_RETRY_ATTEMPTS; attempt++) {
      const token = await this.ensureAccessToken(false);
      const res = await this.transport.request(buildRequest(token));

      if (res.status === 401 && !refreshedOnce) {
        const creds = this.getCredentials();
        if (creds.refreshToken) {
          refreshedOnce = true;
          await this.ensureAccessToken(true);
          continue;
        }
      }

      if (res.status === 429 || (res.status >= 500 && res.status <= 504)) {
        if (attempt < MAX_RETRY_ATTEMPTS - 1) {
          const waitMs = parseRetryAfterMs(res.headers, attempt);
          await this.delayFn(waitMs);
          continue;
        }
      }

      return res;
    }

    throw new Error("Se alcanzó el límite de reintentos al comunicarse con Dropbox.");
  }

  private throwForError(res: HttpResponse): never {
    const json = res.json as Record<string, unknown> | null;
    const summary =
      json && typeof json.error_summary === "string" ? json.error_summary : "";
    throw new DropboxApiError(
      res.status,
      extractDropboxErrorMessage(res.status, res.text, res.json),
      summary
    );
  }

  async getCurrentAccount(): Promise<DropboxAccountInfo> {
    // No enviar Content-Type ni body en users/get_current_account (Dropbox responde HTTP 400).
    const res = await this.requestWithAuth((token) => ({
      url: `${API_BASE}/users/get_current_account`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
      },
    }));

    if (res.status < 200 || res.status >= 300) {
      this.throwForError(res);
    }

    const data = (res.json ?? JSON.parse(res.text)) as Record<string, unknown>;
    const nameObj = (data.name ?? {}) as Record<string, unknown>;
    return {
      accountId: String(data.account_id ?? ""),
      name: String(nameObj.display_name ?? data.email ?? "Usuario de Dropbox"),
      email: String(data.email ?? ""),
    };
  }

  async listSubfolders(folderPath: string): Promise<DropboxFolderMetadata[]> {
    const norm = normalizeRemoteRoot(folderPath);
    const folders: DropboxFolderMetadata[] = [];

    let res = await this.requestWithAuth((token) => ({
      url: `${API_BASE}/files/list_folder`,
      method: "POST",
      contentType: "application/json",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        path: norm,
        recursive: false,
        include_deleted: false,
        include_mounted_folders: true,
        limit: 500,
      }),
    }));

    if (res.status < 200 || res.status >= 300) {
      this.throwForError(res);
    }

    let payload = (res.json ?? JSON.parse(res.text)) as {
      entries: RawDropboxEntry[];
      has_more: boolean;
      cursor: string;
    };

    for (const entry of payload.entries) {
      if (entry[".tag"] === "folder") {
        folders.push(toFolderMetadata(entry));
      }
    }

    while (payload.has_more) {
      res = await this.requestWithAuth((token) => ({
        url: `${API_BASE}/files/list_folder/continue`,
        method: "POST",
        contentType: "application/json",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ cursor: payload.cursor }),
      }));
      if (res.status < 200 || res.status >= 300) {
        this.throwForError(res);
      }
      payload = (res.json ?? JSON.parse(res.text)) as {
        entries: RawDropboxEntry[];
        has_more: boolean;
        cursor: string;
      };
      for (const entry of payload.entries) {
        if (entry[".tag"] === "folder") {
          folders.push(toFolderMetadata(entry));
        }
      }
    }

    return folders.sort((a, b) =>
      a.name.localeCompare(b.name, "es", { sensitivity: "base" })
    );
  }

  async listAllFiles(remoteRoot: string): Promise<ListAllFilesResult> {
    const norm = normalizeRemoteRoot(remoteRoot);
    const files: DropboxFileMetadata[] = [];

    let res = await this.requestWithAuth((token) => ({
      url: `${API_BASE}/files/list_folder`,
      method: "POST",
      contentType: "application/json",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        path: norm,
        recursive: true,
        include_deleted: false,
        include_non_downloadable_files: false,
        include_mounted_folders: true,
        limit: 2000,
      }),
    }));

    if (res.status === 409 && isErrorTag(res, "path/not_found")) {
      return { rootExists: false, files: [] };
    }
    if (res.status < 200 || res.status >= 300) {
      this.throwForError(res);
    }

    let payload = (res.json ?? JSON.parse(res.text)) as {
      entries: RawDropboxEntry[];
      has_more: boolean;
      cursor: string;
    };

    for (const entry of payload.entries) {
      if (entry[".tag"] === "file") {
        files.push(toFileMetadata(entry));
      }
    }

    while (payload.has_more) {
      res = await this.requestWithAuth((token) => ({
        url: `${API_BASE}/files/list_folder/continue`,
        method: "POST",
        contentType: "application/json",
        headers: { Authorization: `Bearer ${token}` },
        body: JSON.stringify({ cursor: payload.cursor }),
      }));
      if (res.status < 200 || res.status >= 300) {
        this.throwForError(res);
      }
      payload = (res.json ?? JSON.parse(res.text)) as {
        entries: RawDropboxEntry[];
        has_more: boolean;
        cursor: string;
      };
      for (const entry of payload.entries) {
        if (entry[".tag"] === "file") {
          files.push(toFileMetadata(entry));
        }
      }
    }

    return { rootExists: true, files };
  }

  async downloadFile(remotePath: string): Promise<DownloadResult> {
    // No enviar Content-Type ni body en files/download.
    const apiArg = encodeDropboxApiArg({ path: remotePath });
    const res = await this.requestWithAuth((token) => ({
      url: `${CONTENT_BASE}/files/download`,
      method: "POST",
      headers: {
        Authorization: `Bearer ${token}`,
        "Dropbox-API-Arg": apiArg,
      },
    }));

    if (res.status < 200 || res.status >= 300) {
      this.throwForError(res);
    }

    const resultHeader = res.headers["dropbox-api-result"];
    if (!resultHeader) {
      throw new Error(
        `Dropbox no incluyó metadatos (dropbox-api-result) al descargar "${remotePath}".`
      );
    }
    const rawMeta = JSON.parse(resultHeader) as RawDropboxEntry;
    return {
      data: res.arrayBuffer,
      metadata: toFileMetadata(rawMeta),
    };
  }

  async uploadFile(
    remotePath: string,
    data: ArrayBuffer,
    clientModifiedMs: number
  ): Promise<DropboxFileMetadata> {
    const clientModified = formatDropboxTimestamp(clientModifiedMs);
    const totalSize = data.byteLength;

    if (totalSize <= UPLOAD_CHUNK_SIZE) {
      const apiArg = encodeDropboxApiArg({
        path: remotePath,
        mode: { ".tag": "overwrite" },
        autorename: false,
        mute: true,
        client_modified: clientModified,
      });

      const body = sliceExactArrayBuffer(data, 0, totalSize);
      const res = await this.requestWithAuth((token) => ({
        url: `${CONTENT_BASE}/files/upload`,
        method: "POST",
        contentType: "application/octet-stream",
        headers: {
          Authorization: `Bearer ${token}`,
          "Dropbox-API-Arg": apiArg,
        },
        body,
      }));

      if (res.status < 200 || res.status >= 300) {
        this.throwForError(res);
      }

      const rawMeta = (res.json ?? JSON.parse(res.text)) as RawDropboxEntry;
      return toFileMetadata(rawMeta);
    }

    // Subida por fragmentos de 4 MB para archivos grandes en Android
    let offset = 0;
    const firstEnd = Math.min(UPLOAD_CHUNK_SIZE, totalSize);
    const firstChunk = sliceExactArrayBuffer(data, offset, firstEnd);

    const startRes = await this.requestWithAuth((token) => ({
      url: `${CONTENT_BASE}/files/upload_session/start`,
      method: "POST",
      contentType: "application/octet-stream",
      headers: {
        Authorization: `Bearer ${token}`,
        "Dropbox-API-Arg": encodeDropboxApiArg({ close: false }),
      },
      body: firstChunk,
    }));

    if (startRes.status < 200 || startRes.status >= 300) {
      this.throwForError(startRes);
    }
    const startPayload = (startRes.json ?? JSON.parse(startRes.text)) as {
      session_id: string;
    };
    const sessionId = startPayload.session_id;
    offset = firstEnd;

    while (offset + UPLOAD_CHUNK_SIZE < totalSize) {
      const nextEnd = offset + UPLOAD_CHUNK_SIZE;
      const chunk = sliceExactArrayBuffer(data, offset, nextEnd);
      const currentOffset = offset;

      const appendRes = await this.requestWithAuth((token) => ({
        url: `${CONTENT_BASE}/files/upload_session/append_v2`,
        method: "POST",
        contentType: "application/octet-stream",
        headers: {
          Authorization: `Bearer ${token}`,
          "Dropbox-API-Arg": encodeDropboxApiArg({
            cursor: {
              session_id: sessionId,
              offset: currentOffset,
            },
            close: false,
          }),
        },
        body: chunk,
      }));

      if (appendRes.status < 200 || appendRes.status >= 300) {
        this.throwForError(appendRes);
      }
      offset = nextEnd;
    }

    const lastChunk = sliceExactArrayBuffer(data, offset, totalSize);
    const finishRes = await this.requestWithAuth((token) => ({
      url: `${CONTENT_BASE}/files/upload_session/finish`,
      method: "POST",
      contentType: "application/octet-stream",
      headers: {
        Authorization: `Bearer ${token}`,
        "Dropbox-API-Arg": encodeDropboxApiArg({
          cursor: {
            session_id: sessionId,
            offset,
          },
          commit: {
            path: remotePath,
            mode: { ".tag": "overwrite" },
            autorename: false,
            mute: true,
            client_modified: clientModified,
          },
        }),
      },
      body: lastChunk,
    }));

    if (finishRes.status < 200 || finishRes.status >= 300) {
      this.throwForError(finishRes);
    }
    const rawMeta = (finishRes.json ?? JSON.parse(finishRes.text)) as RawDropboxEntry;
    return toFileMetadata(rawMeta);
  }

  async deletePath(remotePath: string): Promise<void> {
    const res = await this.requestWithAuth((token) => ({
      url: `${API_BASE}/files/delete_v2`,
      method: "POST",
      contentType: "application/json",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({ path: remotePath }),
    }));

    if (res.status === 409 && isErrorTag(res, "path_lookup/not_found")) {
      return;
    }
    if (res.status < 200 || res.status >= 300) {
      this.throwForError(res);
    }
  }

  async createFolder(remotePath: string): Promise<DropboxFolderMetadata | null> {
    const norm = normalizeRemoteRoot(remotePath);
    if (!norm) return null;

    const res = await this.requestWithAuth((token) => ({
      url: `${API_BASE}/files/create_folder_v2`,
      method: "POST",
      contentType: "application/json",
      headers: { Authorization: `Bearer ${token}` },
      body: JSON.stringify({
        path: norm,
        autorename: false,
      }),
    }));

    if (res.status === 409 && isErrorTag(res, "path/conflict/folder")) {
      return null;
    }
    if (res.status < 200 || res.status >= 300) {
      this.throwForError(res);
    }

    const payload = (res.json ?? JSON.parse(res.text)) as {
      metadata?: RawDropboxEntry;
    };
    return payload.metadata ? toFolderMetadata(payload.metadata) : null;
  }
}
