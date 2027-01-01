export interface FilterOptions {
  configDir: string;
  pluginId: string;
  syncConfigDir: boolean;
  excludePatterns: string[];
}

export function normalizeVaultPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, "/")
    .replace(/\/+/g, "/")
    .replace(/^\/+/, "")
    .replace(/\/+$/, "")
    .normalize("NFC");
}

export function pathKey(rawPath: string): string {
  return normalizeVaultPath(rawPath).toLowerCase();
}

export function isConfigPath(rawPath: string, configDir: string): boolean {
  const norm = normalizeVaultPath(rawPath).toLowerCase();
  const cfg = normalizeVaultPath(configDir).toLowerCase();
  if (!cfg) return false;
  return norm === cfg || norm.startsWith(cfg + "/");
}

export function getProtectedPluginPaths(configDir: string, pluginId: string): string[] {
  const cfg = normalizeVaultPath(configDir);
  const pluginBase = `${cfg}/plugins/${pluginId}`;
  return [
    `${pluginBase}/data.json`,
    `${pluginBase}/sync-state.json`,
    `${pluginBase}/sync-state.json.tmp`,
  ];
}

function escapeRegexChar(ch: string): string {
  return ch.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegExp(pattern: string): RegExp {
  const clean = normalizeVaultPath(pattern).toLowerCase();
  let regexStr = "^";
  let i = 0;

  while (i < clean.length) {
    const ch = clean[i];
    if (ch === "*") {
      if (clean[i + 1] === "*") {
        if (clean[i + 2] === "/") {
          regexStr += "(?:.*/)?";
          i += 3;
        } else {
          regexStr += ".*";
          i += 2;
        }
      } else {
        regexStr += "[^/]*";
        i += 1;
      }
    } else if (ch === "?") {
      regexStr += "[^/]";
      i += 1;
    } else {
      regexStr += escapeRegexChar(ch);
      i += 1;
    }
  }

  regexStr += "$";
  return new RegExp(regexStr);
}

function matchesPattern(candidate: string, patternRaw: string): boolean {
  const pattern = normalizeVaultPath(patternRaw).toLowerCase();
  if (!pattern) return false;

  const hasWildcard = pattern.includes("*") || pattern.includes("?");
  const hasSlash = pattern.includes("/");

  if (!hasWildcard) {
    // Coincidencia exacta, prefijo de carpeta o segmento/archivo exacto si no tiene "/"
    if (candidate === pattern || candidate.startsWith(pattern + "/")) {
      return true;
    }
    if (!hasSlash) {
      const segments = candidate.split("/");
      return segments.some((seg) => seg === pattern);
    }
    return false;
  }

  const re = globToRegExp(pattern);
  if (re.test(candidate)) return true;

  // Si el patrón no empieza con "/" ni tiene "/", probar también contra el nombre base
  if (!hasSlash) {
    const parts = candidate.split("/");
    const basename = parts[parts.length - 1];
    if (re.test(basename)) return true;
  }

  // Si el patrón termina en /**, asegurar coincidencia con la carpeta misma
  if (pattern.endsWith("/**")) {
    const dirPrefix = pattern.slice(0, -3);
    if (candidate === dirPrefix || candidate.startsWith(dirPrefix + "/")) {
      return true;
    }
  }

  return false;
}

export function shouldIgnorePath(rawPath: string, options: FilterOptions): boolean {
  const norm = normalizeVaultPath(rawPath);
  if (!norm) return true;

  const lower = norm.toLowerCase();
  const cfgLower = normalizeVaultPath(options.configDir).toLowerCase();

  // Papelera siempre ignorada
  if (lower === ".trash" || lower.startsWith(".trash/")) {
    return true;
  }

  // Archivos locales protegidos del propio plugin (evita bucles y pérdida de credenciales/estado)
  const protectedPaths = getProtectedPluginPaths(options.configDir, options.pluginId);
  for (const p of protectedPaths) {
    if (lower === p.toLowerCase()) {
      return true;
    }
  }

  const insideConfig =
    Boolean(cfgLower) && (lower === cfgLower || lower.startsWith(cfgLower + "/"));

  if (insideConfig && !options.syncConfigDir) {
    return true;
  }

  // Candidato sin el prefijo configDir para que "workspace.json" excluya ".obsidian/workspace.json"
  const relativeToConfig =
    insideConfig && lower.startsWith(cfgLower + "/")
      ? lower.slice(cfgLower.length + 1)
      : null;

  for (const pattern of options.excludePatterns) {
    const trimmed = pattern.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;

    if (matchesPattern(lower, trimmed)) {
      return true;
    }
    if (relativeToConfig && matchesPattern(relativeToConfig, trimmed)) {
      return true;
    }
  }

  return false;
}

export function shouldSkipDirectory(rawDirPath: string, options: FilterOptions): boolean {
  const norm = normalizeVaultPath(rawDirPath);
  if (!norm) return false;
  const lower = norm.toLowerCase();
  const cfgLower = normalizeVaultPath(options.configDir).toLowerCase();

  if (lower === ".trash" || lower.startsWith(".trash/")) {
    return true;
  }

  if (!options.syncConfigDir && (lower === cfgLower || lower.startsWith(cfgLower + "/"))) {
    return true;
  }

  const relativeToConfig =
    cfgLower && lower.startsWith(cfgLower + "/")
      ? lower.slice(cfgLower.length + 1)
      : null;

  for (const pattern of options.excludePatterns) {
    const trimmed = pattern.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const patNorm = normalizeVaultPath(trimmed).toLowerCase();
    const patDir = patNorm.endsWith("/**") ? patNorm.slice(0, -3) : null;
    if (patDir && (lower === patDir || lower.startsWith(patDir + "/"))) {
      return true;
    }
    if (
      !patNorm.includes("*") &&
      !patNorm.includes("?") &&
      (matchesPattern(lower, patNorm) ||
        (relativeToConfig !== null && matchesPattern(relativeToConfig, patNorm)))
    ) {
      return true;
    }
  }

  return false;
}

export function buildConflictCopyPath(relPath: string, nowMs: number): string {
  const norm = normalizeVaultPath(relPath);
  const d = new Date(nowMs);
  const pad = (n: number) => String(n).padStart(2, "0");
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(
    d.getHours()
  )}${pad(d.getMinutes())}${pad(d.getSeconds())}`;

  const lastSlash = norm.lastIndexOf("/");
  const dir = lastSlash >= 0 ? norm.slice(0, lastSlash + 1) : "";
  const filename = lastSlash >= 0 ? norm.slice(lastSlash + 1) : norm;

  const lastDot = filename.lastIndexOf(".");
  if (lastDot > 0) {
    const stem = filename.slice(0, lastDot);
    const ext = filename.slice(lastDot);
    return `${dir}${stem}.conflict-${stamp}${ext}`;
  }
  return `${dir}${filename}.conflict-${stamp}`;
}
