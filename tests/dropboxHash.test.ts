import { createHash } from "crypto";
import { describe, expect, it } from "vitest";
import {
  computeDropboxContentHash,
  DROPBOX_HASH_BLOCK_SIZE,
} from "../src/crypto/dropboxHash";
import { bytesToHex, sha256Pure } from "../src/crypto/sha256";

function nodeDropboxContentHash(buffer: Buffer): string {
  if (buffer.length === 0) {
    return createHash("sha256").update(Buffer.alloc(0)).digest("hex");
  }
  const hashes: Buffer[] = [];
  for (let offset = 0; offset < buffer.length; offset += DROPBOX_HASH_BLOCK_SIZE) {
    const slice = buffer.subarray(
      offset,
      Math.min(offset + DROPBOX_HASH_BLOCK_SIZE, buffer.length)
    );
    hashes.push(createHash("sha256").update(slice).digest());
  }
  return createHash("sha256").update(Buffer.concat(hashes)).digest("hex");
}

describe("sha256Pure", () => {
  it("matches Node crypto for empty string, abc, and multi-block data", () => {
    const samples = [
      Buffer.from(""),
      Buffer.from("abc"),
      Buffer.from("Reunión de diseño con ñ y emojis 🚀"),
      Buffer.alloc(10_000, 0xab),
    ];

    for (const buf of samples) {
      const expected = createHash("sha256").update(buf).digest("hex");
      const actual = bytesToHex(sha256Pure(new Uint8Array(buf)));
      expect(actual).toBe(expected);
    }
  });
});

describe("computeDropboxContentHash", () => {
  it("matches Dropbox reference for empty file", async () => {
    const expected = nodeDropboxContentHash(Buffer.alloc(0));
    expect(await computeDropboxContentHash(new Uint8Array(0))).toBe(expected);
  });

  it("matches Dropbox reference for small note content", async () => {
    const buf = Buffer.from("# Nota de prueba\nContenido en español: áéíóúñ", "utf8");
    const expected = nodeDropboxContentHash(buf);
    expect(await computeDropboxContentHash(buf)).toBe(expected);
  });

  it("matches Dropbox reference for exact 4 MB buffer", async () => {
    const buf = Buffer.alloc(DROPBOX_HASH_BLOCK_SIZE, 0x42);
    const expected = nodeDropboxContentHash(buf);
    expect(await computeDropboxContentHash(buf)).toBe(expected);
  });

  it("matches Dropbox reference for multi-block buffer (4 MB + 123 bytes)", async () => {
    const buf = Buffer.alloc(DROPBOX_HASH_BLOCK_SIZE + 123);
    for (let i = 0; i < buf.length; i++) {
      buf[i] = i % 251;
    }
    const expected = nodeDropboxContentHash(buf);
    expect(await computeDropboxContentHash(buf)).toBe(expected);
  });
});
