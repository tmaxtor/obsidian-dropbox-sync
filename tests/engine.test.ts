import { describe, expect, it } from "vitest";
import { computeDropboxContentHash } from "../src/crypto/dropboxHash";
import { DropboxAuth } from "../src/dropbox/auth";
import { DropboxClient } from "../src/dropbox/client";
import {
  HttpResponse,
  HttpTransport,
} from "../src/dropbox/http";
import { SyncEngine } from "../src/sync/engine";
import {
  FilterOptions,
  normalizeVaultPath,
  shouldIgnorePath,
} from "../src/sync/filters";
import { VaultFileStat, VaultIO, VaultWriteResult } from "../src/sync/vaultIo";
import {
  createEmptySyncState,
  DEFAULT_SETTINGS,
  PluginSettings,
  SyncState,
} from "../src/types";

interface StoredFile {
  path: string;
  data: Uint8Array;
  mtime: number;
}

class MemoryVaultIO implements VaultIO {
  readonly configDir = ".obsidian";
  readonly activeWrites = new Set<string>();
  files = new Map<string, StoredFile>();
  syncState: SyncState = createEmptySyncState();

  setText(path: string, content: string, mtime: number): void {
    const norm = normalizeVaultPath(path);
    this.files.set(norm.toLowerCase(), {
      path: norm,
      data: new TextEncoder().encode(content),
      mtime,
    });
  }

  getText(path: string): string | undefined {
    const entry = this.files.get(normalizeVaultPath(path).toLowerCase());
    if (!entry) return undefined;
    return new TextDecoder().decode(entry.data);
  }

  async listAllFiles(filterOptions: FilterOptions): Promise<VaultFileStat[]> {
    const out: VaultFileStat[] = [];
    for (const f of this.files.values()) {
      if (shouldIgnorePath(f.path, filterOptions)) continue;
      out.push({ path: f.path, mtime: f.mtime, size: f.data.byteLength });
    }
    return out;
  }

  async readBinary(path: string): Promise<ArrayBuffer> {
    const f = this.files.get(normalizeVaultPath(path).toLowerCase());
    if (!f) throw new Error(`Missing local file: ${path}`);
    return f.data.slice().buffer;
  }

  async writeBinary(
    path: string,
    data: ArrayBuffer,
    mtime?: number
  ): Promise<VaultWriteResult> {
    const norm = normalizeVaultPath(path);
    const bytes = new Uint8Array(data.slice(0));
    const ts = mtime ?? Date.now();
    this.files.set(norm.toLowerCase(), { path: norm, data: bytes, mtime: ts });
    return { mtime: ts, size: bytes.byteLength };
  }

  async deleteFile(path: string): Promise<void> {
    this.files.delete(normalizeVaultPath(path).toLowerCase());
  }

  async readSyncState(): Promise<SyncState> {
    return JSON.parse(JSON.stringify(this.syncState)) as SyncState;
  }

  async writeSyncState(state: SyncState): Promise<void> {
    this.syncState = JSON.parse(JSON.stringify(state)) as SyncState;
  }
}

class MockDropboxServer implements HttpTransport {
  files = new Map<string, { pathDisplay: string; data: Uint8Array; rev: number; mtime: number }>();
  private revCounter = 1;

  async seedText(fullPath: string, content: string, mtime: number): Promise<void> {
    this.files.set(fullPath.toLowerCase(), {
      pathDisplay: fullPath,
      data: new TextEncoder().encode(content),
      rev: this.revCounter++,
      mtime,
    });
  }

  getText(fullPath: string): string | undefined {
    const f = this.files.get(fullPath.toLowerCase());
    return f ? new TextDecoder().decode(f.data) : undefined;
  }

  async request(params: {
    url: string;
    headers?: Record<string, string>;
    body?: string | ArrayBuffer;
  }): Promise<HttpResponse> {
    const makeJson = (status: number, obj: unknown, headers: Record<string, string> = {}): HttpResponse => {
      const text = JSON.stringify(obj);
      return {
        status,
        headers,
        text,
        json: obj,
        arrayBuffer: new TextEncoder().encode(text).buffer,
      };
    };

    if (params.url.endsWith("/files/create_folder_v2")) {
      return makeJson(200, { metadata: { ".tag": "folder", name: "root", path_display: "/Vault", path_lower: "/vault" } });
    }

    if (params.url.endsWith("/files/list_folder")) {
      const body = JSON.parse(String(params.body ?? "{}")) as { path: string };
      const prefix = body.path ? body.path.toLowerCase() + "/" : "/";
      const entries = [];
      for (const f of this.files.values()) {
        if (f.pathDisplay.toLowerCase().startsWith(prefix)) {
          const hash = await computeDropboxContentHash(f.data);
          entries.push({
            ".tag": "file",
            id: `id:${f.pathDisplay}`,
            name: f.pathDisplay.split("/").pop(),
            path_display: f.pathDisplay,
            path_lower: f.pathDisplay.toLowerCase(),
            rev: `rev-${f.rev}`,
            size: f.data.byteLength,
            content_hash: hash,
            client_modified: new Date(f.mtime).toISOString().replace(/\.\d{3}Z$/, "Z"),
            server_modified: new Date(f.mtime).toISOString().replace(/\.\d{3}Z$/, "Z"),
          });
        }
      }
      return makeJson(200, { entries, has_more: false, cursor: "" });
    }

    if (params.url.endsWith("/files/download")) {
      const arg = JSON.parse(params.headers?.["Dropbox-API-Arg"] ?? "{}") as { path: string };
      const f = this.files.get(arg.path.toLowerCase());
      if (!f) return makeJson(409, { error_summary: "path/not_found/" });
      const hash = await computeDropboxContentHash(f.data);
      const meta = {
        ".tag": "file",
        id: `id:${f.pathDisplay}`,
        name: f.pathDisplay.split("/").pop(),
        path_display: f.pathDisplay,
        path_lower: f.pathDisplay.toLowerCase(),
        rev: `rev-${f.rev}`,
        size: f.data.byteLength,
        content_hash: hash,
        client_modified: new Date(f.mtime).toISOString().replace(/\.\d{3}Z$/, "Z"),
        server_modified: new Date(f.mtime).toISOString().replace(/\.\d{3}Z$/, "Z"),
      };
      return {
        status: 200,
        headers: { "dropbox-api-result": JSON.stringify(meta) },
        text: "",
        json: null,
        arrayBuffer: f.data.slice().buffer,
      };
    }

    if (params.url.endsWith("/files/upload")) {
      const arg = JSON.parse(params.headers?.["Dropbox-API-Arg"] ?? "{}") as {
        path: string;
        client_modified: string;
      };
      const bytes = new Uint8Array((params.body as ArrayBuffer).slice(0));
      const mtime = Date.parse(arg.client_modified);
      const rev = this.revCounter++;
      this.files.set(arg.path.toLowerCase(), {
        pathDisplay: arg.path,
        data: bytes,
        rev,
        mtime,
      });
      const hash = await computeDropboxContentHash(bytes);
      return makeJson(200, {
        ".tag": "file",
        id: `id:${arg.path}`,
        name: arg.path.split("/").pop(),
        path_display: arg.path,
        path_lower: arg.path.toLowerCase(),
        rev: `rev-${rev}`,
        size: bytes.byteLength,
        content_hash: hash,
        client_modified: arg.client_modified,
        server_modified: arg.client_modified,
      });
    }

    if (params.url.endsWith("/files/delete_v2")) {
      const body = JSON.parse(String(params.body ?? "{}")) as { path: string };
      this.files.delete(body.path.toLowerCase());
      return makeJson(200, { metadata: { ".tag": "file" } });
    }

    throw new Error(`Unexpected mock request: ${params.url}`);
  }
}

function makeEngine(
  vaultIO: MemoryVaultIO,
  server: MockDropboxServer,
  remotePath = "/Obsidian/MiVault"
): SyncEngine {
  const settings: PluginSettings = {
    ...DEFAULT_SETTINGS,
    appKey: "test-key",
    accessToken: "tok",
    refreshToken: "ref",
    accessTokenExpiresAt: Date.now() + 3600_000,
    remotePath,
    syncConfigDir: true,
    conflictStrategy: "newest-wins",
  };
  const auth = new DropboxAuth(server);
  const client = new DropboxClient({
    transport: server,
    auth,
    getCredentials: () => ({
      appKey: settings.appKey,
      accessToken: settings.accessToken,
      refreshToken: settings.refreshToken,
      accessTokenExpiresAt: settings.accessTokenExpiresAt,
    }),
    onTokensUpdated: () => {},
  });
  return new SyncEngine({
    vaultIO,
    client,
    pluginId: "dropbox-vault-sync",
    getSettings: () => settings,
  });
}

describe("SyncEngine end-to-end two-device simulation", () => {
  it("syncs existing Dropbox vault + .obsidian config to Android and converges edits/conflicts/deletes", async () => {
    const server = new MockDropboxServer();
    const android = new MemoryVaultIO();
    const desktop = new MemoryVaultIO();

    // Notas y configuración ya existentes en Dropbox
    await server.seedText("/Obsidian/MiVault/Inicio.md", "Hola desde Dropbox", Date.UTC(2027, 0, 1, 10, 0, 0));
    await server.seedText("/Obsidian/MiVault/Reunión.md", "Notas con acento ñ", Date.UTC(2027, 0, 1, 10, 0, 0));
    await server.seedText("/Obsidian/MiVault/.obsidian/appearance.json", '{"theme":"obsidian"}', Date.UTC(2027, 0, 1, 10, 0, 0));
    await server.seedText("/Obsidian/MiVault/.obsidian/snippets/custom.css", "body { color: red; }", Date.UTC(2027, 0, 1, 10, 0, 0));
    // Archivo protegido remoto que Android NO debe sobrescribir localmente
    await server.seedText("/Obsidian/MiVault/.obsidian/plugins/dropbox-vault-sync/data.json", '{"appKey":"remote-secret"}', Date.UTC(2027, 0, 1, 10, 0, 0));
    await server.seedText("/Obsidian/MiVault/.obsidian/workspace.json", '{"layout":"desktop"}', Date.UTC(2027, 0, 1, 10, 0, 0));

    // Datos locales propios de Android
    android.setText(".obsidian/plugins/dropbox-vault-sync/data.json", '{"appKey":"android-key"}', Date.UTC(2027, 0, 1, 9, 0, 0));

    const androidEngine = makeEngine(android, server);
    const desktopEngine = makeEngine(desktop, server);

    // 1) Primera sincronización en Android y escritorio
    const r1 = await androidEngine.runSync({ trigger: "manual" });
    expect(r1.summary.errors).toBe(0);
    expect(r1.summary.downloaded).toBe(4);
    expect(r1.summary.configUpdated).toBe(true);
    expect(android.getText("Inicio.md")).toBe("Hola desde Dropbox");
    expect(android.getText("Reunión.md")).toBe("Notas con acento ñ");
    expect(android.getText(".obsidian/appearance.json")).toBe('{"theme":"obsidian"}');
    expect(android.getText(".obsidian/snippets/custom.css")).toBe("body { color: red; }");
    // Protegidos y workspace no se sobrescriben
    expect(android.getText(".obsidian/plugins/dropbox-vault-sync/data.json")).toBe('{"appKey":"android-key"}');
    expect(android.getText(".obsidian/workspace.json")).toBeUndefined();

    await desktopEngine.runSync({ trigger: "manual" });
    expect(desktop.getText("Inicio.md")).toBe("Hola desde Dropbox");

    // 2) Android edita Inicio.md y escritorio descarga el cambio
    android.setText("Inicio.md", "Actualizado en Android", Date.UTC(2027, 0, 1, 11, 0, 0));
    const r2 = await androidEngine.runSync({ trigger: "save" });
    expect(r2.summary.uploaded).toBe(1);

    const r3 = await desktopEngine.runSync({ trigger: "manual" });
    expect(r3.summary.downloaded).toBe(1);
    expect(desktop.getText("Inicio.md")).toBe("Actualizado en Android");

    // 3) Conflicto simultáneo -> newest-wins conserva la versión más reciente
    android.setText("Reunión.md", "Versión vieja Android", Date.UTC(2027, 0, 1, 12, 0, 0));
    desktop.setText("Reunión.md", "Versión nueva Escritorio", Date.UTC(2027, 0, 1, 13, 0, 0));
    await androidEngine.runSync({ trigger: "manual" });
    await desktopEngine.runSync({ trigger: "manual" }); // desktop más nuevo gana y sube
    await androidEngine.runSync({ trigger: "manual" }); // android recibe la versión ganadora
    expect(android.getText("Reunión.md")).toBe("Versión nueva Escritorio");
    expect(desktop.getText("Reunión.md")).toBe("Versión nueva Escritorio");

    // 4) Escritorio elimina un archivo sin cambios -> Android lo elimina; si Android lo editó, la edición gana
    desktop.files.delete("inicio.md");
    await desktopEngine.runSync({ trigger: "manual" });
    expect(server.getText("/Obsidian/MiVault/Inicio.md")).toBeUndefined();
    await androidEngine.runSync({ trigger: "manual" });
    expect(android.getText("Inicio.md")).toBeUndefined();

    desktop.files.delete("reunión.md");
    await desktopEngine.runSync({ trigger: "manual" });
    android.setText("Reunión.md", "Editada mientras fue borrada", Date.UTC(2027, 0, 1, 14, 0, 0));
    await androidEngine.runSync({ trigger: "manual" });
    expect(server.getText("/Obsidian/MiVault/Reunión.md")).toBe("Editada mientras fue borrada");
  });
});
