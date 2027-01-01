import { describe, expect, it, vi } from "vitest";
import { DropboxAuth } from "../src/dropbox/auth";
import { DropboxClient, UPLOAD_CHUNK_SIZE } from "../src/dropbox/client";
import {
  encodeDropboxApiArg,
  formatDropboxTimestamp,
  HttpRequest,
  HttpResponse,
  HttpTransport,
  joinRemotePath,
  normalizeRemoteRoot,
  remoteToRelativePath,
} from "../src/dropbox/http";

function jsonRes(status: number, body: unknown, headers: Record<string, string> = {}): HttpResponse {
  const text = JSON.stringify(body);
  return {
    status,
    headers,
    text,
    json: body,
    arrayBuffer: new TextEncoder().encode(text).buffer,
  };
}

describe("Dropbox HTTP helpers", () => {
  it("escapes Spanish accents and emojis as ASCII \\uXXXX in Dropbox-API-Arg", () => {
    const encoded = encodeDropboxApiArg({ path: "/Notas/Reunión_Diseño_Ñandú_🚀.md" });
    expect(/^[\x00-\x7f]*$/.test(encoded)).toBe(true);
    expect(JSON.parse(encoded)).toEqual({ path: "/Notas/Reunión_Diseño_Ñandú_🚀.md" });
  });

  it("formats timestamps without milliseconds", () => {
    expect(formatDropboxTimestamp(Date.UTC(2027, 0, 1, 15, 30, 45, 789))).toBe(
      "2027-01-01T15:30:45Z"
    );
  });

  it("normalizes root paths and maps remote paths back to relative paths", () => {
    expect(normalizeRemoteRoot("")).toBe("");
    expect(normalizeRemoteRoot("/")).toBe("");
    expect(normalizeRemoteRoot("Obsidian/MiVault/")).toBe("/Obsidian/MiVault");
    expect(joinRemotePath("", "nota.md")).toBe("/nota.md");
    expect(joinRemotePath("/Obsidian/MiVault", "Sub/Nota.md")).toBe(
      "/Obsidian/MiVault/Sub/Nota.md"
    );
    expect(
      remoteToRelativePath(
        "/Obsidian/MiVault",
        "/Obsidian/MiVault/Sub/Nota.md",
        "/obsidian/mivault/sub/nota.md"
      )
    ).toBe("Sub/Nota.md");
  });
});

describe("DropboxClient", () => {
  it("uses chunked upload session for files larger than 4 MB", async () => {
    const requests: HttpRequest[] = [];
    const transport: HttpTransport = {
      async request(params) {
        requests.push(params);
        if (params.url.endsWith("/upload_session/start")) {
          return jsonRes(200, { session_id: "sess-1" });
        }
        if (params.url.endsWith("/upload_session/append_v2")) {
          return jsonRes(200, null);
        }
        if (params.url.endsWith("/upload_session/finish")) {
          return jsonRes(200, {
            ".tag": "file",
            id: "id:big",
            name: "video.bin",
            path_display: "/Vault/video.bin",
            path_lower: "/vault/video.bin",
            rev: "rev-big",
            size: UPLOAD_CHUNK_SIZE * 2 + 50,
            content_hash: "hash-big",
            client_modified: "2027-01-01T12:00:00Z",
            server_modified: "2027-01-01T12:00:00Z",
          });
        }
        throw new Error(`Unexpected URL: ${params.url}`);
      },
    };

    const auth = new DropboxAuth(transport);
    const client = new DropboxClient({
      transport,
      auth,
      getCredentials: () => ({
        appKey: "key",
        accessToken: "tok",
        refreshToken: "ref",
        accessTokenExpiresAt: Date.now() + 3600_000,
      }),
      onTokensUpdated: () => {},
    });

    const data = new Uint8Array(UPLOAD_CHUNK_SIZE * 2 + 50).buffer;
    const meta = await client.uploadFile("/Vault/video.bin", data, Date.UTC(2027, 0, 1, 12, 0, 0));

    expect(meta.id).toBe("id:big");
    expect(requests.map((r) => r.url.split("/").pop())).toEqual([
      "start",
      "append_v2",
      "finish",
    ]);
    expect((requests[0].body as ArrayBuffer).byteLength).toBe(UPLOAD_CHUNK_SIZE);
    expect((requests[1].body as ArrayBuffer).byteLength).toBe(UPLOAD_CHUNK_SIZE);
    expect((requests[2].body as ArrayBuffer).byteLength).toBe(50);
  });

  it("refreshes expired token automatically and retries once on 401", async () => {
    let creds = {
      appKey: "app-key",
      accessToken: "old-token",
      refreshToken: "refresh-1",
      accessTokenExpiresAt: Date.now() + 3600_000,
    };
    let accountCalls = 0;
    const transport: HttpTransport = {
      async request(params) {
        if (params.url.includes("/oauth2/token")) {
          return jsonRes(200, {
            access_token: "fresh-token",
            refresh_token: "refresh-1",
            expires_in: 14400,
          });
        }
        if (params.url.endsWith("/users/get_current_account")) {
          accountCalls++;
          // Verificar que NO enviamos Content-Type en get_current_account
          expect(params.contentType).toBeUndefined();
          expect(params.body).toBeUndefined();
          if (params.headers?.Authorization === "Bearer old-token") {
            return jsonRes(401, { error_summary: "expired_access_token/." });
          }
          return jsonRes(200, {
            account_id: "dbid:1",
            name: { display_name: "Ana" },
            email: "ana@example.com",
          });
        }
        throw new Error(`Unexpected URL: ${params.url}`);
      },
    };

    const auth = new DropboxAuth(transport);
    const client = new DropboxClient({
      transport,
      auth,
      getCredentials: () => creds,
      onTokensUpdated: (t) => {
        creds = {
          ...creds,
          accessToken: t.accessToken,
          refreshToken: t.refreshToken,
          accessTokenExpiresAt: t.expiresAt,
        };
      },
    });

    const info = await client.getCurrentAccount();
    expect(info.name).toBe("Ana");
    expect(creds.accessToken).toBe("fresh-token");
    expect(accountCalls).toBe(2);
  });

  it("retries on HTTP 429 honoring Retry-After", async () => {
    const delays: number[] = [];
    let calls = 0;
    const transport: HttpTransport = {
      async request() {
        calls++;
        if (calls === 1) {
          return jsonRes(429, { error_summary: "too_many_requests" }, { "retry-after": "2" });
        }
        return jsonRes(200, { entries: [], has_more: false, cursor: "" });
      },
    };

    const auth = new DropboxAuth(transport);
    const client = new DropboxClient({
      transport,
      auth,
      getCredentials: () => ({
        appKey: "k",
        accessToken: "t",
        refreshToken: "r",
        accessTokenExpiresAt: Date.now() + 3600_000,
      }),
      onTokensUpdated: () => {},
      delayFn: async (ms) => {
        delays.push(ms);
      },
    });

    const list = await client.listAllFiles("/Vault");
    expect(list.rootExists).toBe(true);
    expect(calls).toBe(2);
    expect(delays).toEqual([2000]);
  });

  it("starts PKCE flow without redirect_uri and offline access", async () => {
    const auth = new DropboxAuth({ request: vi.fn() });
    const session = await auth.startPkceFlow("my-app-key");
    expect(session.authUrl).toContain("client_id=my-app-key");
    expect(session.authUrl).toContain("response_type=code");
    expect(session.authUrl).toContain("token_access_type=offline");
    expect(session.authUrl).toContain("code_challenge_method=S256");
    expect(session.authUrl).not.toContain("redirect_uri");
    expect(session.codeVerifier.length).toBeGreaterThanOrEqual(43);
    expect(session.codeVerifier).toMatch(/^[A-Za-z0-9]+$/);
  });

  it("produces exact S256 codeChallenge and reuses an existing verifier deterministically", async () => {
    const auth = new DropboxAuth({ request: vi.fn() });
    const verifier = "2LORVR1BWsWNkUuLISmv28MR44bYCiq39mU5m8QuzKM";
    const expectedChallenge = "xkyg5O2AFQ7xMW1A4tJEXhBee-7mOjI3Zf5a_GxuKCc";

    const first = await auth.startPkceFlow("my-app-key", verifier);
    const second = await auth.startPkceFlow("my-app-key", verifier);

    expect(first.codeVerifier).toBe(verifier);
    expect(first.codeChallenge).toBe(expectedChallenge);
    expect(first.authUrl).toContain(`code_challenge=${expectedChallenge}`);
    expect(second).toEqual(first);
  });

  it("rejects access tokens and overly long values as App Key", async () => {
    const auth = new DropboxAuth({ request: vi.fn() });
    await expect(auth.startPkceFlow("sl.u.abc123token")).rejects.toThrow(
      /Access Token/i
    );
    await expect(auth.startPkceFlow("a".repeat(41))).rejects.toThrow(
      /demasiado largo/i
    );
    await expect(auth.startPkceFlow("abc def")).rejects.toThrow(/espacios/i);
  });
});
