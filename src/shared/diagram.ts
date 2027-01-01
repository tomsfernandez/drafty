/**
 * Un diagrama escrito como diff: `-` lo que se va, `+` lo que entra, un espacio lo que queda.
 * `before` es null si no había nada antes.
 */
export function splitDiagram(text: string): { before: string | null; after: string } {
  const before: string[] = [],
    after: string[] = []
  for (const line of text.split('\n')) {
    if (/^(@@|\+\+\+ |--- )/.test(line)) continue
    const rest = line.slice(1)
    if (line[0] === '+') after.push(rest)
    else if (line[0] === '-' && line.trim() !== '---') before.push(rest)
    else for (const side of [before, after]) side.push(line[0] === ' ' ? rest : line)
  }
  const had = before.filter(l => l.trim()).length > 1
  return { before: had ? before.join('\n') : null, after: after.join('\n') }
}
