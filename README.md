# Drafty

Code review de PRs de GitHub en una app de escritorio, con un canal local para que un coding agent lea y responda tus comentarios sin hablar con GitHub.

Corre en macOS 13 o más y en Linux. Está hecha con Tauri: app, CLI y servidor MCP son un solo binario, y para usarla no hace falta Node.

## Bajarla

En [Releases](https://github.com/tomsfernandez/drafty/releases/latest):

- **macOS** (Intel y Apple Silicon): el `.dmg`. Lo abrís y arrastrás Drafty a Aplicaciones.
- **Linux** (x86_64): `sudo apt install ./Drafty*.deb`, `sudo dnf install ./Drafty*.rpm`, o el AppImage.

Para actualizar, instalá la versión nueva encima: tus datos están en `~/.drafty` y no se tocan.

La app no está notarizada por Apple, así que macOS la bloquea al bajarla. Después de copiarla a Aplicaciones, una sola vez:

```sh
xattr -dr com.apple.quarantine /Applications/Drafty.app
```

## Compilarla

Para compilarla necesitás Node 22.12 o más, [Rust](https://rustup.rs) 1.92 o más, y:

- **macOS**: las Command Line Tools (`xcode-select --install`).
- **Debian y Ubuntu**: `sudo apt install build-essential pkg-config libssl-dev libwebkit2gtk-4.1-dev librsvg2-dev libxdo-dev`. Para otras distros, [los requisitos de Tauri](https://v2.tauri.app/start/prerequisites/).

```sh
npm install
npm run demo    # la app con un PR de ejemplo, sin token ni red
npm start       # la app con tu GitHub
npm run dist    # .dmg, o .deb, .rpm y AppImage, en src-tauri/target/release/bundle/
```

## Cuentas y repos

Si ya usás `gh`, tus cuentas aparecen solas. Si no, en **Repositories → Accounts…**:

- **Sign in with browser** te da un código para pegar en GitHub. Lo maneja la [CLI de GitHub](https://cli.github.com), así que tiene que estar instalada, y queda con la sesión iniciada.
- **Use a token** abre la página para crearlo con los permisos justos. Se guarda en el llavero del sistema.

Una cuenta por servidor: github.com y todos los GitHub Enterprise que quieras. Si hay más de una fuente para el mismo servidor gana `DRAFTY_TOKEN` (solo github.com), después el token guardado y después `gh`.

En **Repositories** están los repos de todas tus cuentas. Elegís uno y ves sus PRs, abiertos o no; el filtro entiende la sintaxis de GitHub (`author:ana label:bug`). Con **Follow**, sus PRs abiertos aparecen también en el Inbox.

### GitHub Enterprise Server (on-prem)

Se puede usar junto con github.com. Si ya hiciste `gh auth login --hostname github.miempresa.com`, aparece solo. Si no, agregalo en **Accounts…**. La app usa los certificados y el proxy del sistema. Las queries están validadas contra los schemas de GHES 3.20 y 3.23; versiones más viejas pueden andar, pero no están verificadas.

Donde se escribe un PR o un repo a mano, va con el servidor adelante: `github.miempresa.com/owner/repo#123`.

### Tus repos locales

En **Settings → Repos on your disk** elegís un repo o la carpeta que los contiene. A partir de ahí:

- El código y los diffs salen de tu repo con git. Si falta un commit, lo trae con `git fetch`, sin mover branches ni tocar tus archivos.
- La pantalla principal lista todos los worktrees, con su branch, lo que tienen sin commitear y su PR.
- En el PR, la lista de cambios suma **On your disk, not pushed**: lo que hay en cada worktree y todavía no está en el PR. Se actualiza solo mientras el agente trabaja. Es de solo lectura: para comentar, volvé a **All changes**.
- **O** abre la línea en IntelliJ, VS Code o Cursor.

Sin repo vinculado, todo se baja del API.

## Pedirle un review a uno o más agentes

En el PR, **✦ Agent review** (o **R**): tildás los agentes, si querés un foco, y **Start review**. Recuerda lo último que elegiste, así que la próxima son dos clicks. Trae Claude Code, Codex y Gemini CLI, con la sesión que ya tengas en cada uno. En Settings podés sumar cualquier otro comando que reciba el pedido por stdin y conteste por stdout.

- Corren en paralelo sobre una copia del código del PR, sin permiso para escribir ni correr comandos. Tu repo no se toca. A un comando propio Drafty no lo puede limitar.
- Necesitan el repo vinculado a una carpeta local.
- Lo que encuentran aparece como **propuesta**, en el diff y en la pestaña Comments. Cada una se suma a tu review, se edita o se descarta. Nada llega a GitHub sin ese paso.
- La configuración de agentes que traiga el repo (`.claude`, `.codex`, `.gemini`, `.mcp.json`) se saca de la copia: puede correr comandos, y en un PR la escribió un tercero. `AGENTS.md` y `CLAUDE.md` quedan.

### Contexto del proyecto

En ese mismo diálogo, **Project context** guarda por repo los links, archivos y carpetas que los agentes tienen que tener en cuenta: specs, guías, decisiones de arquitectura. La app los baja y los actualiza antes de cada review. El agente que responde tus comentarios los ve con la herramienta `project_context` o con `drafty context`.

Los links a archivos, issues y PRs de GitHub usan tu cuenta, así que andan los privados. Una página que pide login (Notion, Confluence, Google Docs) no se puede bajar: exportala y linkeá el archivo.

## El agente que responde tus comentarios

En la app, **Connect agent** te da el comando listo para copiar. Después, parado en el branch del PR, le pedís que responda los comentarios de Drafty. Sin MCP también anda:

```sh
drafty list                       # lo que espera respuesta, con el código alrededor
drafty reply t_1a2b3c4d "Listo"   # se guarda en disco; la app lo publica
drafty wait                       # se queda esperando el próximo comentario
```

| Tipo de comentario | Lo ve el agente | Sale a GitHub           |
| ------------------ | --------------- | ----------------------- |
| Agent only         | sí              | nunca                   |
| Add to review      | sí, enseguida   | cuando enviás el review |
| Publish now        | sí              | sí                      |

- Las respuestas del agente en threads públicos salen solas, con tu usuario y marcadas como de un agente. En "Connect agent" podés hacer que esperen tu OK.
- Un agente puede proponer comentarios nuevos, pero no salen si no los aceptás.
- En PRs ajenos no se le pasan como pendientes las charlas entre terceros.
- La app tiene que estar abierta para sincronizar. Si está cerrada, lo que escriba el agente queda en cola.

## Diagramas

Los bloques ` ```mermaid ` se dibujan en la descripción y en los comentarios. En los archivos Markdown y `.mmd` del diff, **Preview** (o **P**) muestra el antes y el después ya dibujados. Con un click el diagrama se abre en grande, con zoom.

### Diffs de diagramas

Un agente puede dibujar qué cambia con un bloque ` ```diff mermaid `: un solo diagrama, escrito como un diff. Drafty muestra el antes y el después, con lo que se va en rojo y lo que entra en verde; en GitHub se lee como un diff con colores.

````markdown
```diff mermaid
 flowchart LR
   API --> Service
-  Service --> Gateway
+  Service --> Retry
+  Retry -->|timeout| Gateway
```
````

Los agentes ya saben el formato: pedíselo en un comentario, o tildá **Draw the change** en Agent review. También lo podés escribir vos.

## Commit a commit

Arriba de los archivos están todos los cambios juntos, lo nuevo desde tu último review y cada commit del PR. Con un click ves un commit solo; con ⇧ click sumás los que están en el medio. **,** y **.** van al anterior y al siguiente.

- **History** (o **H**), con un archivo abierto, muestra solo los commits que lo tocaron, aunque haya cambiado de nombre. **,** y **.** pasan de uno a otro.
- **Architecture** muestra cómo cambia la arquitectura, en todo el PR o en los commits que elijas. La dibuja un agente cuando se lo pedís, y Drafty marca lo que entra y lo que se va. Necesita el repo vinculado. Es la lectura de un agente: puede equivocarse.

Se comenta sobre la última versión del PR: los commits anteriores son de solo lectura.

## Código y fuentes

El código se colorea con las gramáticas de VS Code: más de 200 lenguajes, que se detectan por el nombre del archivo, la extensión o la primera línea. Vale también para los bloques de código de los comentarios.

En **Settings** elegís la fuente de la interfaz y la del código, entre las que tengas instaladas, y el tamaño del código.

## Cómo funciona

```
 agente ── CLI / MCP ──┐
                       ▼
                 ~/.drafty  (archivos)
                       ▲
 UI ──── app (Rust) ──── sync ──► GitHub
```

- `snapshot.json` es la foto de GitHub y la escribe solo la app. Cada acción nueva es un archivo en `ops/`. Lo que se ve es la foto más las acciones pendientes (`merge_threads`, en `src-tauri/src/store.rs`).
- Un archivo por acción y rename atómico: varios procesos escriben a la vez sin locks.
- Los drafts se guardan en disco y el review sale en una sola mutation: entra entero o no entra.
- Si se corta la conexión y no se sabe si algo llegó, no se reenvía solo: queda marcado y decidís vos.
- `REVIEW.md`, en la carpeta de cada PR, es la misma información para agentes que solo leen archivos.

| Carpeta                   | Qué hay                                                                                                  |
| ------------------------- | -------------------------------------------------------------------------------------------------------- |
| `src-tauri/src`           | todo lo que no es UI: store, cliente de GitHub, sync, repos locales, reviews de agentes, CLI y MCP       |
| `src-tauri/src/app.rs`    | la ventana y lo que la UI le puede pedir a la app                                                        |
| `src/renderer`            | UI: React y el diff de Monaco                                                                            |
| `src/shared`              | los tipos que comparten la UI y Rust                                                                     |
| `src-tauri/tests`, `test` | tests contra un GitHub de mentira que valida las queries con el schema oficial. Se corren con `npm test` |

`npm run format` formatea todo y `npm run lint` lo revisa: [Biome](https://biomejs.dev) para la UI y los scripts, rustfmt y clippy para Rust. `npm run lint:fix` arregla lo que se puede solo. La Action corre lo mismo y falla si algo no pasa. Para que `git blame` saltee el commit de formateo: `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

Para publicar una versión: `npm version minor && git push` (o `patch`). La Action compila y crea el Release. Los demás pushes a `main` dejan sus instalables 30 días en los **Artifacts** de la corrida.

Lo que falta y las ideas están en [docs/FEATURES.md](docs/FEATURES.md).
