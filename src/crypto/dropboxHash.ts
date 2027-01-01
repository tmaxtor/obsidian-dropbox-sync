import { bytesToHex, sha256 } from "./sha256";

export const DROPBOX_HASH_BLOCK_SIZE = 4 * 1024 * 1024; // 4 MB exactos

/**
 * Calcula el content_hash oficial de Dropbox:
 * divide en bloques de 4 MB, calcula SHA-256 de cada bloque,
 * concatena los hashes binarios y aplica SHA-256 al resultado.
 */
export async function computeDropboxContentHash(
  data: ArrayBuffer | Uint8Array
): Promise<string> {
  const bytes =
    data instanceof Uint8Array
      ? data
      : new Uint8Array(data);

  if (bytes.byteLength === 0) {
    const emptyDigest = await sha256(new Uint8Array(0));
    return bytesToHex(emptyDigest);
  }

  const blockCount = Math.ceil(bytes.byteLength / DROPBOX_HASH_BLOCK_SIZE);
  const concatenated = new Uint8Array(blockCount * 32);

  for (let i = 0; i < blockCount; i++) {
    const start = i * DROPBOX_HASH_BLOCK_SIZE;
    const end = Math.min(start + DROPBOX_HASH_BLOCK_SIZE, bytes.byteLength);
    const block = bytes.subarray(start, end);
    const blockHash = await sha256(block);
    concatenated.set(blockHash, i * 32);
  }

  const finalDigest = await sha256(concatenated);
  return bytesToHex(finalDigest);
}
