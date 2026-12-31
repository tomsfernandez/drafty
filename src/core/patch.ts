import type { ChangedFile, Side } from './types.ts'

export interface Range { start: number; end: number }

/** Rangos de línea que GitHub acepta para comentar: los que aparecen en algún hunk. */
export function commentableRanges(patch: string | null): Record<Side, Range[]> {
  const out: Record<Side, Range[]> = { LEFT: [], RIGHT: [] }
  for (const m of (patch ?? '').matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const add = (side: Side, start: string, len: string | undefined) => {
      const n = len === undefined ? 1 : Number(len)
      if (n > 0) out[side].push({ start: Number(start), end: Number(start) + n - 1 })
    }
    add('LEFT', m[1], m[2]); add('RIGHT', m[3], m[4])
  }
  return out
}

/**
 * Dónde quedó un rango después de un push: mismas líneas, desempatando por contexto y cercanía.
 * null si ya no está.
 */
export function relocate(before: string, after: string, line: number, startLine: number | null): { line: number; startLine: number | null } | null {
  const a = before.split('\n'), b = after.split('\n')
  const first = startLine ?? line, size = line - first
  let best: { at: number; score: number } | null = null
  for (let at = 1; at + size <= b.length; at++) {
    let same = true
    for (let i = 0; same && i <= size; i++) same = a[first - 1 + i] === b[at - 1 + i]
    if (!same) continue
    let context = 0
    for (let d = 1; d <= 3; d++) {
      if (first - 1 - d >= 0 && a[first - 1 - d] === b[at - 1 - d]) context++
      if (line - 1 + d < a.length && a[line - 1 + d] === b[at + size - 1 + d]) context++
    }
    const score = context * 1e6 - Math.abs(at - first)
    if (!best || score > best.score) best = { at, score }
  }
  // Una línea trivial (vacía, una llave) sin nada de contexto en común no dice nada.
  const text = a.slice(first - 1, line).join('').trim()
  if (!best || (text.length < 4 && best.score < 1e6 - b.length)) return null
  return { line: best.at + size, startLine: startLine === null ? null : best.at }
}

/** GitHub exige que todo el rango caiga dentro de un mismo hunk. */
export const canPublishAt = (f: ChangedFile | undefined, side: Side, line: number, startLine: number | null) =>
  !!f && commentableRanges(f.patch)[side].some(r => line <= r.end && (startLine ?? line) >= r.start)
