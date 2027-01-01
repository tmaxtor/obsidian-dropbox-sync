import { describe, expect, it } from "vitest";
import { planSync } from "../src/sync/planner";
import {
  createEmptySyncState,
  LocalFileEntry,
  RemoteFileEntry,
  SyncState,
} from "../src/types";

function makeLocal(path: string, hash: string, mtime = 1000, size = 10): LocalFileEntry {
  return {
    key: path.toLowerCase(),
    path,
    contentHash: hash,
    mtime,
    size,
  };
}

function makeRemote(
  path: string,
  hash: string,
  clientModifiedMs = 1000,
  size = 10
): RemoteFileEntry {
  return {
    key: path.toLowerCase(),
    path,
    metadata: {
      id: "id:" + path,
      name: path.split("/").pop() ?? path,
      pathDisplay: "/" + path,
      pathLower: "/" + path.toLowerCase(),
      rev: "rev1",
      size,
      contentHash: hash,
      clientModifiedMs,
      serverModifiedMs: clientModifiedMs,
    },
  };
}

describe("planSync 3-way matrix", () => {
  it("downloads existing remote files on first sync without deleting local-only files", () => {
    const localFiles = new Map([["local.md", makeLocal("local.md", "h-local")]]);
    const remoteFiles = new Map([["remote.md", makeRemote("remote.md", "h-remote")]]);

    const plan = planSync({
      localFiles,
      remoteFiles,
      state: createEmptySyncState("/Vault"),
      conflictStrategy: "newest-wins",
      massDeleteThreshold: 10,
    });

    expect(plan.actions.find((a) => a.key === "local.md")?.type).toBe("upload");
    expect(plan.actions.find((a) => a.key === "remote.md")?.type).toBe("download");
    expect(plan.counts.deleteLocal).toBe(0);
    expect(plan.counts.deleteRemote).toBe(0);
  });

  it("pairs identical content hashes with zero transfers", () => {
    const localFiles = new Map([["nota.md", makeLocal("nota.md", "same-hash")]]);
    const remoteFiles = new Map([["nota.md", makeRemote("nota.md", "same-hash")]]);

    const plan = planSync({
      localFiles,
      remoteFiles,
      state: createEmptySyncState("/Vault"),
      conflictStrategy: "newest-wins",
      massDeleteThreshold: 10,
    });

    expect(plan.actions[0].type).toBe("pair");
    expect(plan.counts.upload).toBe(0);
    expect(plan.counts.download).toBe(0);
  });

  it("uploads local edit and downloads remote edit when only one side changed", () => {
    const state: SyncState = {
      version: 1,
      remoteRoot: "/Vault",
      lastSyncAt: 1000,
      files: {
        "a.md": { path: "a.md", contentHash: "base-a", localMtime: 1000, localSize: 10, remoteRev: "r1", remoteModifiedMs: 1000 },
        "b.md": { path: "b.md", contentHash: "base-b", localMtime: 1000, localSize: 10, remoteRev: "r1", remoteModifiedMs: 1000 },
      },
    };
    const localFiles = new Map([
      ["a.md", makeLocal("a.md", "new-local-a", 2000)],
      ["b.md", makeLocal("b.md", "base-b", 1000)],
    ]);
    const remoteFiles = new Map([
      ["a.md", makeRemote("a.md", "base-a", 1000)],
      ["b.md", makeRemote("b.md", "new-remote-b", 2000)],
    ]);

    const plan = planSync({
      localFiles,
      remoteFiles,
      state,
      conflictStrategy: "newest-wins",
      massDeleteThreshold: 10,
    });

    expect(plan.actions.find((a) => a.key === "a.md")?.type).toBe("upload");
    expect(plan.actions.find((a) => a.key === "b.md")?.type).toBe("download");
  });

  it("resolves conflicts using newest-wins in both directions", () => {
    const localFiles = new Map([
      ["local-newer.md", makeLocal("local-newer.md", "loc1", 5000)],
      ["remote-newer.md", makeLocal("remote-newer.md", "loc2", 2000)],
    ]);
    const remoteFiles = new Map([
      ["local-newer.md", makeRemote("local-newer.md", "rem1", 3000)],
      ["remote-newer.md", makeRemote("remote-newer.md", "rem2", 6000)],
    ]);

    const plan = planSync({
      localFiles,
      remoteFiles,
      state: createEmptySyncState("/Vault"),
      conflictStrategy: "newest-wins",
      massDeleteThreshold: 10,
    });

    const a1 = plan.actions.find((a) => a.key === "local-newer.md");
    const a2 = plan.actions.find((a) => a.key === "remote-newer.md");
    expect(a1?.type).toBe("upload");
    expect(a1?.reason).toBe("conflict-local-newer");
    expect(a2?.type).toBe("download");
    expect(a2?.reason).toBe("conflict-remote-newer");
    expect(plan.counts.conflict).toBe(2);
  });

  it("supports keep-both, local-wins, and remote-wins conflict strategies", () => {
    const localFiles = new Map([["c.md", makeLocal("c.md", "loc", 1000)]]);
    const remoteFiles = new Map([["c.md", makeRemote("c.md", "rem", 9000)]]);

    const keepBoth = planSync({
      localFiles,
      remoteFiles,
      state: createEmptySyncState(),
      conflictStrategy: "keep-both",
      massDeleteThreshold: 10,
      now: Date.UTC(2027, 0, 1, 12, 0, 0),
    });
    expect(keepBoth.actions[0].type).toBe("conflict-keep-both");
    expect(keepBoth.actions[0].conflictCopyPath).toMatch(/^c\.conflict-/);

    const localWins = planSync({
      localFiles,
      remoteFiles,
      state: createEmptySyncState(),
      conflictStrategy: "local-wins",
      massDeleteThreshold: 10,
    });
    expect(localWins.actions[0].type).toBe("upload");

    const remoteWins = planSync({
      localFiles,
      remoteFiles,
      state: createEmptySyncState(),
      conflictStrategy: "remote-wins",
      massDeleteThreshold: 10,
    });
    expect(remoteWins.actions[0].type).toBe("download");
  });

  it("propagates clean deletes and ensures edit always beats delete", () => {
    const state: SyncState = {
      version: 1,
      remoteRoot: "",
      lastSyncAt: 1000,
      files: {
        "del-rem.md": { path: "del-rem.md", contentHash: "h1", localMtime: 1000, localSize: 1, remoteRev: "r1", remoteModifiedMs: 1000 },
        "del-loc.md": { path: "del-loc.md", contentHash: "h2", localMtime: 1000, localSize: 1, remoteRev: "r1", remoteModifiedMs: 1000 },
        "edit-vs-del-loc.md": { path: "edit-vs-del-loc.md", contentHash: "h3", localMtime: 1000, localSize: 1, remoteRev: "r1", remoteModifiedMs: 1000 },
        "edit-vs-del-rem.md": { path: "edit-vs-del-rem.md", contentHash: "h4", localMtime: 1000, localSize: 1, remoteRev: "r1", remoteModifiedMs: 1000 },
      },
    };
    const localFiles = new Map([
      ["del-rem.md", makeLocal("del-rem.md", "h1")],
      ["edit-vs-del-loc.md", makeLocal("edit-vs-del-loc.md", "h3-edited", 3000)],
    ]);
    const remoteFiles = new Map([
      ["del-loc.md", makeRemote("del-loc.md", "h2")],
      ["edit-vs-del-rem.md", makeRemote("edit-vs-del-rem.md", "h4-edited", 3000)],
    ]);

    const plan = planSync({
      localFiles,
      remoteFiles,
      state,
      conflictStrategy: "newest-wins",
      massDeleteThreshold: 10,
    });

    expect(plan.actions.find((a) => a.key === "del-rem.md")?.type).toBe("delete-local");
    expect(plan.actions.find((a) => a.key === "del-loc.md")?.type).toBe("delete-remote");
    expect(plan.actions.find((a) => a.key === "edit-vs-del-loc.md")?.type).toBe("upload");
    expect(plan.actions.find((a) => a.key === "edit-vs-del-rem.md")?.type).toBe("download");
  });

  it("triggers mass delete confirmation when threshold and 30% ratio are exceeded", () => {
    const files: SyncState["files"] = {};
    const remoteFiles = new Map<string, RemoteFileEntry>();
    for (let i = 0; i < 12; i++) {
      const name = `n${i}.md`;
      files[name] = { path: name, contentHash: `h${i}`, localMtime: 1, localSize: 1, remoteRev: "r", remoteModifiedMs: 1 };
      remoteFiles.set(name, makeRemote(name, `h${i}`));
    }
    const plan = planSync({
      localFiles: new Map(),
      remoteFiles,
      state: { version: 1, remoteRoot: "", lastSyncAt: 1, files },
      conflictStrategy: "newest-wins",
      massDeleteThreshold: 10,
    });
    expect(plan.counts.deleteRemote).toBe(12);
    expect(plan.requiresMassDeleteConfirmation).toBe(true);
  });
});
