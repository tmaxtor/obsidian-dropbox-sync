# Dropbox Vault Sync para Obsidian (Android y escritorio)

Plugin de Obsidian diseñado para mantener tus vaults sincronizados bidireccionalmente con **una carpeta que ya tienes en Dropbox**, incluyendo tus notas Markdown, archivos adjuntos y configuración de Obsidian (`.obsidian/`: temas, snippets, plugins y ajustes).

Funciona **directamente en Android y escritorio**, sin servidores intermedios, sin suscripciones y sin dependencias de Node.js.

## Características principales

- **Compatible con Android (`isDesktopOnly: false`)**: utiliza exclusivamente la API nativa de red de Obsidian (`requestUrl`) y Web Crypto / SHA-256 en TypeScript puro.
- **Autenticación OAuth 2.0 PKCE sin servidor**: conéctate pegando el código que muestra Dropbox en el navegador de tu teléfono, con renovación automática de tokens (`offline access`).
- **Sincroniza carpetas existentes de Dropbox**: accede mediante *Full Dropbox* y elige tu carpeta con el explorador integrado.
- **Sincronización de 3 vías por `content_hash` de Dropbox**: solo transfiere los archivos que realmente cambiaron, empareja archivos idénticos sin gastar datos y la edición siempre prevalece sobre la eliminación.
- **Resolución de conflictos configurable**:
  - **Sobrescribir con la versión más reciente** (predeterminado).
  - Conservar ambas versiones (crea una copia `.conflict-AAAAMMDD-HHmmss`).
  - Prioridad local o prioridad Dropbox.
- **Sincronización de `.obsidian/` activada por defecto**: mantiene alineados temas, snippets y plugins entre dispositivos, protegiendo automáticamente `workspace.json`, `workspace-mobile.json`, caché y las credenciales/índice local de este plugin (`data.json` y `sync-state.json`).
- **Optimizado para Android**:
  - Subida por fragmentos de **4 MB** para evitar errores de memoria en archivos grandes.
  - Sincronización al iniciar, al volver a Obsidian (`visibilitychange`), al guardar (con espera configurable) y periódica por intervalo.
  - Opción **Solo Wi-Fi** para sincronizaciones automáticas.
  - Protección ante eliminaciones masivas y vista previa antes de aplicar cambios.
  - Escaneo y nombres de archivo con acentos, eñes y emojis (`áéíóúñ`) correctamente codificados para Dropbox API.
- **Multi-vault**: puedes instalarlo en varios vaults y apuntar cada uno a su propia carpeta en Dropbox.

---

## Instalación en Android con BRAT (recomendado)

1. En **Obsidian Android**, abre **Ajustes → Plugins de la comunidad** y desactiva el modo restringido si es necesario.
2. Busca e instala **BRAT** (*Beta Reviewer's Auto-update Tool*) y actívalo.
3. Abre **Ajustes → BRAT → Add Beta plugin**.
4. Introduce el repositorio:
   ```
   tmaxtor/obsidian-dropbox-sync
   ```
5. Pulsa **Add Plugin** y luego activa **Dropbox Vault Sync** en **Ajustes → Plugins de la comunidad**.

### Instalación manual (alternativa)

1. Descarga `main.js`, `manifest.json` y `styles.css` desde la última versión en [Releases](https://github.com/tmaxtor/obsidian-dropbox-sync/releases).
2. Cópialos dentro de tu vault en:
   ```
   <TuVault>/.obsidian/plugins/dropbox-vault-sync/
   ```
3. Recarga Obsidian y activa **Dropbox Vault Sync** en **Plugins de la comunidad**.

---

## Configuración de tu App en Dropbox Developer Console

Necesitas crear una aplicación personal en Dropbox (toma ~2 minutos y es gratuita):

1. Entra en [https://www.dropbox.com/developers/apps](https://www.dropbox.com/developers/apps) y pulsa **Create app**.
2. En *Choose an API*, selecciona **Scoped access**.
3. En *Choose the type of access you need*, selecciona **Full Dropbox** *(necesario para poder seleccionar una carpeta que ya existe en tu Dropbox)*.
4. Escribe un nombre único para tu app (por ejemplo, `MiObsidianVaultSync`) y pulsa **Create app**.
5. Ve a la pestaña **Permissions** y marca los siguientes permisos:
   - `account_info.read`
   - `files.metadata.read`
   - `files.metadata.write`
   - `files.content.read`
   - `files.content.write`
   
   Pulsa **Submit** en la parte inferior para guardar los cambios.
6. Ve a la pestaña **Settings**:
   - Verifica que **Allow public clients (Implicit Grant & PKCE)** esté en **Allow**.
   - Copia tu **App key** *(NO necesitas el App secret y no debes pegarlo en el plugin)*.

---

## Primera sincronización con tu carpeta existente en Dropbox

1. En Obsidian Android, abre **Ajustes → Dropbox Vault Sync**.
2. Pega tu **App Key** en el campo correspondiente.
3. Pulsa **Conectar con Dropbox**:
   - Toca **Abrir Dropbox** (se abrirá el navegador), inicia sesión y pulsa **Permitir**.
   - Copia el código que aparece en pantalla, vuelve a Obsidian, pégalo y pulsa **Conectar**.
4. En **Carpeta del Vault en Dropbox**, pulsa **Explorar Dropbox**, navega hasta la carpeta donde ya tienes tus notas (por ejemplo `/Obsidian/MiVault`) y pulsa **Seleccionar esta carpeta**.
5. *(Recomendado)* Ejecuta primero **Vista previa** para revisar qué archivos se descargarán o emparejarán.
6. Pulsa **Sincronizar ahora** (o usa el icono de recarga en la barra lateral).
   - Los archivos que ya sean idénticos en contenido se emparejarán sin volver a descargarse.
   - Si actualizas `.obsidian/` (temas o plugins), recarga Obsidian después para ver los cambios aplicados.

---

## Uso en múltiples vaults

Cada vault almacena su propia configuración (`data.json`) e índice (`sync-state.json`) de forma independiente.

- Puedes reutilizar la misma **App Key** en todos tus vaults.
- En cada vault, selecciona su carpeta remota correspondiente en **Ruta en Dropbox** (por ejemplo `/Obsidian/Personal`, `/Obsidian/Trabajo`, etc.).
- El plugin protege automáticamente sus propios archivos locales (`data.json`, `sync-state.json`) para evitar que un vault sobrescriba la configuración de otro.

---

## Desarrollo local y compilación

Requisitos: Node.js 20+ y npm.

```bash
npm install
npm test              # Ejecuta pruebas unitarias e integración (Vitest)
npm run build         # Comprueba tipos con TypeScript y genera main.js
npm run verify:mobile # Verifica que main.js solo importe "obsidian" (sin Node/Electron)
```

Para modo observación durante desarrollo:

```bash
npm run dev
```

Las versiones publicadas se generan automáticamente mediante GitHub Actions al subir un tag `X.Y.Z` (coincidiendo con `manifest.json`, sin prefijo `v`), adjuntando `main.js`, `manifest.json` y `styles.css`.
