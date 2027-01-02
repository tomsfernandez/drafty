# Relevamiento de features

Relevado en diciembre de 2026. La documentación de JetBrains no se pudo abrir completa: lo de IntelliJ sale de extractos y de conocimiento previo.

## Lo que hace bueno al review de IntelliJ

| Feature                                                                                          | Drafty                                                                                              |
| ------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------- |
| Lista de PRs con filtros                                                                         | Sí: por repo y estado, con la búsqueda de GitHub (`author:`, `label:`…), más un inbox               |
| Árbol de archivos con carpetas compactadas, color por estado y "visto"                           | Sí, y "visto" se sincroniza con GitHub                                                              |
| Diff lado a lado o unificado, resaltado por palabra, ignorar espacios, colapsar lo que no cambió | Sí                                                                                                  |
| F7 / ⇧F7 entre cambios, saltando de archivo                                                      | Sí                                                                                                  |
| Comentarios en el margen, por rango, con draft y sugerencias                                     | Sí                                                                                                  |
| Timeline del PR y ver un commit solo, o varios juntos                                            | Sí. Los commits anteriores al último son de lectura                                                 |
| Enviar: comentar, aprobar o pedir cambios                                                        | Sí                                                                                                  |
| Navegar el código: ir a definición, usos                                                         | **No.** Es la gran ventaja del IDE                                                                  |
| Checkout del branch y review dentro del editor                                                   | A medias: lee tu repo local, lista worktrees y abre la línea en el IDE. No cambia de branch por vos |
| Merge, reviewers y labels                                                                        | **No**                                                                                              |
| Editar o borrar comentarios ya publicados                                                        | **No**                                                                                              |

## Lo que hay en el mercado

| Herramienta                                                                                                          | Qué tiene para robarle                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [Diffity](https://github.com/nilbuild/diffity) (MIT, Mac y Linux)                                                    | **La más parecida a esta idea.** Comentarios al agente con respuesta en el thread, `@claude`, review hecho por el agente, comentar archivos fuera del diff |
| [Reviewly](https://github.com/volnei/reviewly) (GPL-3.0, Tauri)                                                      | Inbox ordenado por atención, orden de lectura sugerido, revisar un branch antes de abrir el PR                                                             |
| [CodeChat](https://github.com/alexmx/codechat) y [Backloop](https://github.com/lava/backloop)                        | Ciclo local por MCP que bloquea hasta que comentás                                                                                                         |
| [Pulldog](https://www.producthunt.com/products/pulldog) (nativa de macOS)                                            | Resúmenes con IA en el dispositivo, también GitLab                                                                                                         |
| [CodeRabbit](https://coderabbit.ai/blog/introducing-semantic-diff) y [SemanticDiff](https://semanticdiff.com/github) | Diff semántico: código movido y renames agrupados                                                                                                          |
| [Gerrit](https://gerrit-review.googlesource.com/Documentation/user-attention-set.html)                               | "Attention set": siempre se sabe a quién le toca                                                                                                           |

Un [estudio sobre el review de IntelliJ](https://arxiv.org/abs/2306.06956) encontró que los archivos de arriba de la lista reciben más comentarios, y que ordenar por cambios ubica mejor los problemáticos que el orden alfabético.

## Ya incluido, más allá de IntelliJ

- Comentarios solo para el agente, que nunca salen a GitHub.
- "Desde tu último review": solo lo que cambió, también después de un rebase.
- Los drafts siguen a su código cuando entra un push.
- Detección de bloques movidos dentro del archivo.
- Ver en vivo los cambios sin pushear de cada worktree.
- GitHub Enterprise Server junto con github.com.
- Notificación cuando responde el agente.
- Pedir un review a varios agentes a la vez, con lo que encuentran como propuestas para aceptar o descartar.
- Links de contexto por proyecto para los agentes.
- Historia de un archivo dentro del PR, y cómo cambia la arquitectura commit a commit.
- Diffs de diagramas: un agente dibuja el antes y el después de lo que cambia.
- Diagramas de Mermaid y vista previa de Markdown, antes y después.

## Qué haría después, en orden

1. **Ver qué cambió el agente por cada comentario**, dentro del thread. Hoy se ve el worktree entero, no lo de cada comentario.
2. **Comentar sobre cambios sin pushear, y revisar un branch antes de abrir el PR.** El repo local ya está vinculado; falta que un review pueda existir sin PR.
3. **Ir a definición y usos** con un language server sobre ese repo. Es lo que más acerca a IntelliJ, y lo más caro.
4. **Orden de lectura sugerido**: tipos y lógica primero, tests y archivos generados al final.
5. **Lanzar desde un thread al agente que hace el arreglo**, en un worktree propio. Hoy la app lanza agentes solo para revisar.
6. **Juntar lo que dos agentes dijeron sobre lo mismo** en una sola propuesta.
7. **Inbox por atención**: a quién le toca, en vez de fecha.
8. Merge, editar comentarios publicados, PRs en stack.
