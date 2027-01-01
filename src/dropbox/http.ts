import { requestUrl } from "obsidian";

export interface HttpRequest {
  url: string;
  method: "GET" | "POST" | "PUT" | "DELETE";
  headers?: Record<string, string>;
  body?: string | ArrayBuffer;
  contentType?: string;
}

export interface HttpResponse {
  status: number;
  headers: Record<string, string>;
  text: string;
  json: unknown;
  arrayBuffer: ArrayBuffer;
}

export interface HttpTransport {
  request(params: HttpRequest): Promise<HttpResponse>;
}

function normalizeHeaders(
  headers: Record<string, string> | undefined
): Record<string, string> {
  const normalized: Record<string, string> = {};
  if (!headers) return normalized;
  for (const [key, value] of Object.entries(headers)) {
    normalized[key.toLowerCase()] = value;
  }
  return normalized;
}

export class ObsidianHttpTransport implements HttpTransport {
  async request(params: HttpRequest): Promise<HttpResponse> {
    const req: Parameters<typeof requestUrl>[0] = {
      url: params.url,
      method: params.method,
      headers: params.headers,
      body: params.body,
      throw: false,
    };
    if (params.contentType !== undefined) {
      req.contentType = params.contentType;
    }
    const res = await requestUrl(req);
    return {
      status: res.status,
      headers: normalizeHeaders(res.headers),
      get text(): string {
        return res.text;
      },
      get json(): unknown {
        try {
          return res.json;
        } catch {
          return null;
        }
      },
      get arrayBuffer(): ArrayBuffer {
        return res.arrayBuffer;
      },
    };
  }
}

/**
 * Codifica argumentos JSON para el encabezado Dropbox-API-Arg escapando
 * todos los caracteres no ASCII (acentos, eñes, emojis) como \uXXXX.
 */
export function encodeDropboxApiArg(obj: unknown): string {
  return JSON.stringify(obj).replace(/[\u007f-\uffff]/g, (ch) => {
    return "\\u" + ("0000" + ch.charCodeAt(0).toString(16)).slice(-4);
  });
}

/**
 * Formatea una fecha en milisegundos al formato ISO-8601 sin milisegundos
 * que exige Dropbox en client_modified (YYYY-MM-DDTHH:MM:SSZ).
 */
export function formatDropboxTimestamp(ms: number): string {
  const safeMs = Number.isFinite(ms) && ms > 0 ? ms : Date.now();
  return new Date(safeMs).toISOString().replace(/\.\d{3}Z$/, "Z");
}

/**
 * Normaliza la ruta remota raíz de Dropbox.
 * Raíz de Dropbox se representa como "" (nunca "/").
 */
export function normalizeRemoteRoot(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/");
  if (trimmed === "" || trimmed === "/") {
    return "";
  }
  const collapsed = trimmed.replace(/\/+/g, "/").replace(/\/$/, "");
  const withLeading = collapsed.startsWith("/") ? collapsed : "/" + collapsed;
  return withLeading === "/" ? "" : withLeading.normalize("NFC");
}

/**
 * Combina la carpeta raíz de Dropbox y una ruta relativa del vault.
 */
export function joinRemotePath(root: string, relPath: string): string {
  const normRoot = normalizeRemoteRoot(root);
  const normRel = relPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .normalize("NFC");

  if (!normRel) return normRoot;
  return `${normRoot}/${normRel}`;
}

/**
 * Convierte una ruta remota de Dropbox en ruta relativa dentro del vault,
 * preservando las mayúsculas de path_display y normalizando a Unicode NFC.
 */
export function remoteToRelativePath(
  remoteRoot: string,
  pathDisplay: string,
  pathLower: string
): string | null {
  const normRoot = normalizeRemoteRoot(remoteRoot);
  const cleanDisplay = pathDisplay.normalize("NFC");
  const cleanLower = pathLower.normalize("NFC").toLowerCase();

  if (!normRoot) {
    const stripped = cleanDisplay.replace(/^\/+/, "");
    return stripped ? stripped : null;
  }

  const rootLower = normRoot.toLowerCase();
  const prefix = rootLower + "/";
  if (!cleanLower.startsWith(prefix)) {
    return null;
  }

  // Encontrar el desplazamiento respetando la longitud real de segmentos
  const rootSegments = normRoot.split("/").filter(Boolean).length;
  const displaySegments = cleanDisplay.split("/").filter(Boolean);
  if (displaySegments.length <= rootSegments) {
    return null;
  }
  return displaySegments.slice(rootSegments).join("/").normalize("NFC");
}

export function extractDropboxErrorMessage(
  status: number,
  bodyText: string,
  jsonBody: unknown
): string {
  if (jsonBody && typeof jsonBody === "object") {
    const record = jsonBody as Record<string, unknown>;
    if (typeof record.error_summary === "string" && record.error_summary) {
      return `Dropbox HTTP ${status}: ${record.error_summary}`;
    }
    if (typeof record.error_description === "string" && record.error_description) {
      return `Dropbox HTTP ${status}: ${record.error_description}`;
    }
    if (typeof record.error === "string" && record.error) {
      return `Dropbox HTTP ${status}: ${record.error}`;
    }
  }
  const snippet = bodyText ? bodyText.slice(0, 240) : "sin detalles";
  return `Dropbox HTTP ${status}: ${snippet}`;
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
