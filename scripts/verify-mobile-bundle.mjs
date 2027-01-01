import { readFileSync } from "fs";
import { resolve } from "path";

const bundlePath = resolve(process.cwd(), "main.js");
let content;
try {
  content = readFileSync(bundlePath, "utf8");
} catch (error) {
  console.error(`ERROR: No se pudo leer ${bundlePath}:`, error);
  process.exit(1);
}

const errors = [];

// Verificar que require(...) solo importe "obsidian"
const requireRegex = /\brequire\s*\(\s*(['"`])([^'"`]+)\1\s*\)/g;
let match;
const foundRequires = new Set();
while ((match = requireRegex.exec(content)) !== null) {
  const mod = match[2];
  foundRequires.add(mod);
  if (mod !== "obsidian") {
    errors.push(`Importación require() no permitida en móvil: "${mod}"`);
  }
}

// Verificar importaciones node: o dinámicas a módulos de Node/Electron
const nodePrefixRegex = /\bfrom\s+['"`]node:[^'"`]+['"`]|\brequire\s*\(\s*['"`]node:[^'"`]+['"`]\s*\)/g;
if (nodePrefixRegex.test(content)) {
  errors.push('Se detectó una referencia a módulos "node:" incompatibles con Android.');
}

const forbiddenModules = [
  "fs",
  "path",
  "crypto",
  "http",
  "https",
  "net",
  "tls",
  "os",
  "child_process",
  "stream",
  "zlib",
  "buffer",
  "electron",
];

for (const mod of forbiddenModules) {
  const re = new RegExp(`\\brequire\\s*\\(\\s*['"\`]${mod}['"\`]\\s*\\)`, "g");
  if (re.test(content)) {
    errors.push(`Se detectó módulo de Node/Electron prohibido: "${mod}"`);
  }
}

const electronApiRegex = /\b(window\.require|global\.require|ipcRenderer|remote\.dialog)\b/g;
const electronMatch = content.match(electronApiRegex);
if (electronMatch) {
  errors.push(`Se detectó API de Electron incompatible con Android: ${[...new Set(electronMatch)].join(", ")}`);
}

if (errors.length > 0) {
  console.error("Fallo en verificación de compatibilidad móvil:");
  for (const err of errors) {
    console.error(`  - ${err}`);
  }
  process.exit(1);
}

console.log(`OK: main.js verificado para Android. Externos encontrados: [${[...foundRequires].join(", ")}]`);
