# Relevamiento de features

Relevado en diciembre de 2026. La documentación de JetBrains no se pudo abrir completa: lo de IntelliJ sale de extractos y de conocimiento previo.

## Lo que hace bueno al review de IntelliJ

| Feature | Cotejo |
|---|---|
| Lista de PRs con filtros | Grupos fijos, repos seguidos y filtro por texto. Faltan label, asignado y estado |
| Árbol de archivos con carpetas compactadas, color por estado y "visto" | Sí, y "visto" se sincroniza con GitHub |
| Diff lado a lado o unificado, resaltado por palabra, ignorar espacios, colapsar lo que no cambió | Sí |
| F7 / ⇧F7 entre cambios, saltando de archivo | Sí |
| Comentarios en el margen, por rango, con draft y sugerencias | Sí |
| Timeline del PR y ver un commit solo | Sí. El commit solo es de lectura |
| Enviar: comentar, aprobar o pedir cambios | Sí |
| Navegar el código: ir a definición, usos | **No.** Es la gran ventaja del IDE |
| Checkout del branch y review dentro del editor | **No** |
| Merge, reviewers y labels | **No** |
| Editar o borrar comentarios ya publicados | **No** |

## Lo que hay en el mercado

| Herramienta | Qué tiene para robarle |
|---|---|
| [Diffity](https://github.com/nilbuild/diffity) (MIT, Mac y Linux) | **La más parecida a esta idea.** Comentarios al agente con respuesta en el thread, `@claude`, review hecho por el agente, comentar archivos fuera del diff |
| [Reviewly](https://github.com/volnei/reviewly) (GPL-3.0, Tauri) | Inbox ordenado por atención, orden de lectura sugerido, revisar un branch antes de abrir el PR |
| [CodeChat](https://github.com/alexmx/codechat) y [Backloop](https://github.com/lava/backloop) | Ciclo local por MCP que bloquea hasta que comentás |
| [Pulldog](https://www.producthunt.com/products/pulldog) (nativa de macOS) | Resúmenes con IA en el dispositivo, también GitLab |
| [CodeRabbit](https://coderabbit.ai/blog/introducing-semantic-diff) y [SemanticDiff](https://semanticdiff.com/github) | Diff semántico: código movido y renames agrupados |
| [Gerrit](https://gerrit-review.googlesource.com/Documentation/user-attention-set.html) | "Attention set": siempre se sabe a quién le toca |

Un [estudio sobre el review de IntelliJ](https://arxiv.org/abs/2306.06956) encontró que los archivos de arriba de la lista reciben más comentarios, y que ordenar por cambios ubica mejor los problemáticos que el orden alfabético.

## Ya incluido, más allá de IntelliJ

- Comentarios solo para el agente, que nunca salen a GitHub.
- "Desde tu último review": solo lo que cambió, también después de un rebase.
- Los drafts siguen a su código cuando entra un push.
- Detección de bloques movidos dentro del archivo.
- Notificación cuando responde el agente.

## Qué haría después, en orden

1. **Ver qué cambió el agente por cada comentario.** Vincular la respuesta con su commit o con el working tree y mostrar ese diff en el thread. Cierra el ciclo: comentás, corrige, verificás ahí mismo.
2. **Repo local vinculado.** Habilita abrir en IntelliJ en la línea exacta, buscar en todo el repo y revisar un branch antes de abrir el PR.
3. **Ir a definición y usos** con un language server sobre ese repo. Es lo que más acerca a IntelliJ, y lo más caro.
4. **Orden de lectura sugerido**: tipos y lógica primero, tests y archivos generados al final.
5. **Lanzar el agente desde la app** con un botón en el thread.
6. **Primera pasada del agente**: propone comentarios como draft. El MCP ya lo soporta con `propose_comment`; falta la UI para revisarlos en tanda.
7. **Inbox por atención**: a quién le toca, en vez de fecha.
8. Merge, editar comentarios publicados, PRs en stack, GitHub Enterprise.
