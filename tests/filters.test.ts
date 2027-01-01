import { describe, expect, it } from "vitest";
import {
  buildConflictCopyPath,
  FilterOptions,
  normalizeVaultPath,
  pathKey,
  shouldIgnorePath,
  shouldSkipDirectory,
} from "../src/sync/filters";
import { DEFAULT_SETTINGS } from "../src/types";

const baseOptions: FilterOptions = {
  configDir: ".obsidian",
  pluginId: "dropbox-vault-sync",
  syncConfigDir: true,
  excludePatterns: DEFAULT_SETTINGS.excludePatterns,
};

describe("path normalization & keys", () => {
  it("normalizes slashes and Unicode NFD to NFC", () => {
    const nfd = "Notas\\Reunio\u0301n/Disen\u0303o.md";
    const nfc = "Notas/Reunión/Diseño.md";
    expect(normalizeVaultPath(nfd)).toBe(nfc);
    expect(pathKey(nfd)).toBe(pathKey(nfc));
    expect(pathKey("MiNota.md")).toBe(pathKey("minota.md"));
  });
});

describe("shouldIgnorePath", () => {
  it("always protects plugin credentials and sync-state", () => {
    expect(
      shouldIgnorePath(".obsidian/plugins/dropbox-vault-sync/data.json", baseOptions)
    ).toBe(true);
    expect(
      shouldIgnorePath(".obsidian/plugins/dropbox-vault-sync/sync-state.json", baseOptions)
    ).toBe(true);
    expect(
      shouldIgnorePath(".obsidian/plugins/dropbox-vault-sync/sync-state.json.tmp", baseOptions)
    ).toBe(true);
    expect(shouldIgnorePath(".trash/old-note.md", baseOptions)).toBe(true);
  });

  it("syncs .obsidian config files when syncConfigDir is true", () => {
    expect(shouldIgnorePath(".obsidian/appearance.json", baseOptions)).toBe(false);
    expect(shouldIgnorePath(".obsidian/snippets/custom.css", baseOptions)).toBe(false);
    expect(shouldIgnorePath(".obsidian/plugins/other-plugin/main.js", baseOptions)).toBe(false);
  });

  it("excludes workspace and cache files inside .obsidian", () => {
    expect(shouldIgnorePath(".obsidian/workspace.json", baseOptions)).toBe(true);
    expect(shouldIgnorePath(".obsidian/workspace-mobile.json", baseOptions)).toBe(true);
    expect(shouldIgnorePath(".obsidian/workspace", baseOptions)).toBe(true);
    expect(shouldIgnorePath(".obsidian/cache", baseOptions)).toBe(true);
  });

  it("excludes entire .obsidian folder when syncConfigDir is false", () => {
    const opts: FilterOptions = { ...baseOptions, syncConfigDir: false };
    expect(shouldIgnorePath(".obsidian/appearance.json", opts)).toBe(true);
    expect(shouldSkipDirectory(".obsidian", opts)).toBe(true);
    expect(shouldIgnorePath("Notas/hola.md", opts)).toBe(false);
  });

  it("supports custom glob patterns and directory skipping", () => {
    const opts: FilterOptions = {
      ...baseOptions,
      excludePatterns: [...baseOptions.excludePatterns, "Privado/**", "*.tmp"],
    };
    expect(shouldIgnorePath("Privado/secreto.md", opts)).toBe(true);
    expect(shouldSkipDirectory("Privado", opts)).toBe(true);
    expect(shouldIgnorePath("Notas/borrador.tmp", opts)).toBe(true);
    expect(shouldIgnorePath("Notas/borrador.md", opts)).toBe(false);
    expect(shouldIgnorePath(".git/HEAD", opts)).toBe(true);
    expect(shouldSkipDirectory(".git", opts)).toBe(true);
  });
});

describe("buildConflictCopyPath", () => {
  it("inserts conflict timestamp before extension", () => {
    const ts = Date.UTC(2027, 0, 15, 14, 30, 5);
    const out = buildConflictCopyPath("Carpeta/MiNota.md", ts);
    expect(out).toMatch(/^Carpeta\/MiNota\.conflict-\d{8}-\d{6}\.md$/);
  });
});
