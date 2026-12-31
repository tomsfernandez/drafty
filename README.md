# Cotejo

Code review de PRs de GitHub en una app de escritorio, con un canal local para que un coding agent lea y responda tus comentarios sin hablar con GitHub.

## Arrancar

Necesitás Node 22.12 o más.

```sh
npm install
npm run demo    # la app con un PR de ejemplo, sin token ni red
npm start       # la app con tu GitHub
npm run dist    # .dmg y .zip en release/ (correlo en la Mac)
```

El token sale de `COTEJO_TOKEN`, del que hayas guardado en la app (cifrado con el Keychain) o de tu sesión de `gh`, en ese orden.

### GitHub Enterprise Server (on-prem)

Se puede usar junto con github.com. Si ya hiciste `gh auth login --hostname github.miempresa.com`, aparece solo. Si no, agregalo en **Ajustes → Cuentas**. La app usa los certificados y el proxy del sistema. Las queries están validadas contra los schemas de GHES 3.20 y 3.23; versiones más viejas pueden andar, pero no están verificadas.

Donde se escribe un PR o un repo a mano, va con el servidor adelante: `github.miempresa.com/owner/repo#123`.

### Tus repos locales

En **Ajustes → Repos en tu disco** elegís un repo o la carpeta que los contiene. A partir de ahí:

- El código y los diffs salen de tu repo con git. Si falta un commit, lo trae con `git fetch`, sin mover branches ni tocar tus archivos.
- La pantalla principal lista todos los worktrees, con su branch, lo que tienen sin commitear y su PR.
- En el PR, el selector de cambios suma **En tu disco, sin pushear**: lo que hay en cada worktree y todavía no está en el PR. Se actualiza solo mientras el agente trabaja. Es de solo lectura: para comentar, volvé a "Todos los cambios".
- **O** abre la línea en IntelliJ, VS Code o Cursor.

Sin repo vinculado, todo se baja del API.

El build lleva firma ad-hoc: sirve para tu máquina. Para repartirlo hace falta firmarlo y notarizarlo con una cuenta de Apple Developer.

## El agente

En la app, **✦ Conectar agente** te da el comando listo para copiar. Después, parado en el branch del PR, le pedís que responda los comentarios de Cotejo. Sin MCP también anda:

```sh
cotejo list                       # lo que espera respuesta, con el código alrededor
cotejo reply t_1a2b3c4d "Listo"   # se guarda en disco; la app lo publica
cotejo wait                       # se queda esperando el próximo comentario
```

| Tipo de comentario | Lo ve el agente | Sale a GitHub |
|---|---|---|
| Solo para el agente | sí | nunca |
| Agregar al review | sí, enseguida | cuando enviás el review |
| Publicar ya | sí | sí |

- Las respuestas del agente en threads públicos salen solas, con tu usuario y marcadas como de un agente. En "Conectar agente" podés hacer que esperen tu OK.
- Un agente puede proponer comentarios nuevos, pero siempre quedan como draft tuyo.
- En PRs ajenos no se le pasan como pendientes las charlas entre terceros.
- La app tiene que estar abierta para sincronizar. Si está cerrada, lo que escriba el agente queda en cola.

## Cómo funciona

```
 agente ── CLI / MCP ──┐
                       ▼
                 ~/.cotejo  (archivos)
                       ▲
 UI ── proceso principal ── sync ──► GitHub
```

- `snapshot.json` es la foto de GitHub y la escribe solo la app. Cada acción nueva es un archivo en `ops/`. Lo que se ve es la foto más las acciones pendientes (`mergeThreads`, en `src/core/store.ts`).
- Un archivo por acción y rename atómico: varios procesos escriben a la vez sin locks.
- Los drafts se guardan en disco y el review sale en una sola mutation: entra entero o no entra.
- Si se corta la conexión y no se sabe si algo llegó, no se reenvía solo: queda marcado y decidís vos.
- `REVIEW.md`, en la carpeta de cada PR, es la misma información para agentes que solo leen archivos.

| Carpeta | Qué hay |
|---|---|
| `src/core` | store, cliente de GitHub, sync y lectura de repos locales. Sin Electron |
| `src/cli` | CLI y servidor MCP |
| `src/main` | proceso principal de Electron |
| `src/renderer` | UI: React y el diff de Monaco |
| `test` | tests contra un GitHub de mentira que valida las queries con el schema oficial |

Lo que falta y las ideas están en [docs/FEATURES.md](docs/FEATURES.md).
