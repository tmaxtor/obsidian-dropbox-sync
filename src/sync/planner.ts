import type {
  ConflictStrategy,
  LocalFileEntry,
  RemoteFileEntry,
  SyncAction,
  SyncPlan,
  SyncState,
} from "../types";
import { buildConflictCopyPath } from "./filters";

export interface PlanSyncInput {
  localFiles: Map<string, LocalFileEntry>;
  remoteFiles: Map<string, RemoteFileEntry>;
  state: SyncState;
  conflictStrategy: ConflictStrategy;
  massDeleteThreshold: number;
  maxFileSizeBytes?: number;
  now?: number;
}

/**
 * Planificador puro de sincronización de 3 vías (sin dependencias de Obsidian).
 */
export function planSync(input: PlanSyncInput): SyncPlan {
  const {
    localFiles,
    remoteFiles,
    state,
    conflictStrategy,
    massDeleteThreshold,
    maxFileSizeBytes = 0,
    now = Date.now(),
  } = input;

  const allKeys = new Set<string>();
  for (const key of localFiles.keys()) allKeys.add(key);
  for (const key of remoteFiles.keys()) allKeys.add(key);
  for (const key of Object.keys(state.files)) allKeys.add(key);

  const sortedKeys = Array.from(allKeys).sort((a, b) => a.localeCompare(b));
  const actions: SyncAction[] = [];

  const counts = {
    pair: 0,
    upload: 0,
    download: 0,
    conflict: 0,
    deleteLocal: 0,
    deleteRemote: 0,
    pruneIndex: 0,
    skip: 0,
  };

  for (const key of sortedKeys) {
    const local = localFiles.get(key);
    const remote = remoteFiles.get(key);
    const base = state.files[key];
    const displayPath = local?.path ?? remote?.path ?? base?.path ?? key;

    if (maxFileSizeBytes > 0) {
      const localTooBig = local !== undefined && local.size > maxFileSizeBytes;
      const remoteTooBig = remote !== undefined && remote.metadata.size > maxFileSizeBytes;
      if (localTooBig || remoteTooBig) {
        actions.push({
          type: "skip",
          key,
          path: displayPath,
          reason: "exceeds-max-size",
          local,
          remote,
          base,
        });
        counts.skip++;
        continue;
      }
    }

    // Caso 1: Existe en ambos lados
    if (local && remote) {
      const remoteHash = remote.metadata.contentHash;
      const sameContent =
        Boolean(local.contentHash) &&
        Boolean(remoteHash) &&
        local.contentHash === remoteHash;

      if (sameContent) {
        actions.push({
          type: "pair",
          key,
          path: remote.path,
          reason: "identical-content",
          local,
          remote,
          base,
        });
        counts.pair++;
        continue;
      }

      if (base) {
        const localChanged = local.contentHash !== base.contentHash;
        const remoteChanged = remoteHash !== base.contentHash;

        if (!localChanged && remoteChanged) {
          actions.push({
            type: "download",
            key,
            path: remote.path,
            reason: "remote-modified",
            local,
            remote,
            base,
          });
          counts.download++;
          continue;
        }

        if (localChanged && !remoteChanged) {
          actions.push({
            type: "upload",
            key,
            path: local.path,
            reason: "local-modified",
            local,
            remote,
            base,
          });
          counts.upload++;
          continue;
        }
      }

      // Conflicto real: ambos cambiaron respecto a la base o primera sincronización con contenido distinto
      if (conflictStrategy === "local-wins") {
        actions.push({
          type: "upload",
          key,
          path: local.path,
          reason: "conflict-local-wins",
          local,
          remote,
          base,
        });
        counts.upload++;
        counts.conflict++;
      } else if (conflictStrategy === "remote-wins") {
        actions.push({
          type: "download",
          key,
          path: remote.path,
          reason: "conflict-remote-wins",
          local,
          remote,
          base,
        });
        counts.download++;
        counts.conflict++;
      } else if (conflictStrategy === "keep-both") {
        actions.push({
          type: "conflict-keep-both",
          key,
          path: remote.path,
          reason: "conflict-keep-both",
          local,
          remote,
          base,
          conflictCopyPath: buildConflictCopyPath(local.path, now),
        });
        counts.conflict++;
      } else {
        // newest-wins (predeterminado)
        const remoteTs =
          remote.metadata.clientModifiedMs || remote.metadata.serverModifiedMs || 0;
        if (local.mtime >= remoteTs) {
          actions.push({
            type: "upload",
            key,
            path: local.path,
            reason: "conflict-local-newer",
            local,
            remote,
            base,
          });
          counts.upload++;
          counts.conflict++;
        } else {
          actions.push({
            type: "download",
            key,
            path: remote.path,
            reason: "conflict-remote-newer",
            local,
            remote,
            base,
          });
          counts.download++;
          counts.conflict++;
        }
      }
      continue;
    }

    // Caso 2: Solo existe localmente
    if (local && !remote) {
      if (!base) {
        actions.push({
          type: "upload",
          key,
          path: local.path,
          reason: "local-only-new",
          local,
        });
        counts.upload++;
      } else {
        const localChanged = local.contentHash !== base.contentHash;
        if (localChanged) {
          // Editar siempre gana a eliminar
          actions.push({
            type: "upload",
            key,
            path: local.path,
            reason: "local-edit-beats-delete",
            local,
            base,
          });
          counts.upload++;
        } else {
          actions.push({
            type: "delete-local",
            key,
            path: local.path,
            reason: "deleted-remotely",
            local,
            base,
          });
          counts.deleteLocal++;
        }
      }
      continue;
    }

    // Caso 3: Solo existe en Dropbox
    if (!local && remote) {
      if (!base) {
        actions.push({
          type: "download",
          key,
          path: remote.path,
          reason: "remote-only-new",
          remote,
        });
        counts.download++;
      } else {
        const remoteChanged = remote.metadata.contentHash !== base.contentHash;
        if (remoteChanged) {
          // Editar siempre gana a eliminar
          actions.push({
            type: "download",
            key,
            path: remote.path,
            reason: "remote-edit-beats-delete",
            remote,
            base,
          });
          counts.download++;
        } else {
          actions.push({
            type: "delete-remote",
            key,
            path: remote.path,
            reason: "deleted-locally",
            remote,
            base,
          });
          counts.deleteRemote++;
        }
      }
      continue;
    }

    // Caso 4: No existe en ninguno, pero estaba en el índice
    if (!local && !remote && base) {
      actions.push({
        type: "prune-index",
        key,
        path: base.path,
        reason: "missing-both",
        base,
      });
      counts.pruneIndex++;
    }
  }

  const totalIndexed = Object.keys(state.files).length;
  const totalDeletes = counts.deleteLocal + counts.deleteRemote;
  const requiresMassDeleteConfirmation =
    totalIndexed > 0 &&
    massDeleteThreshold > 0 &&
    totalDeletes >= massDeleteThreshold &&
    totalDeletes / totalIndexed > 0.3;

  return {
    actions,
    counts,
    totalIndexed,
    requiresMassDeleteConfirmation,
  };
}
