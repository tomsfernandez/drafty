import type { ChangedFile, Side } from './types.ts'

export interface Range {
  start: number
  end: number
}

/** Rangos de línea que GitHub acepta para comentar: los que aparecen en algún hunk. */
export function commentableRanges(patch: string | null): Record<Side, Range[]> {
  const out: Record<Side, Range[]> = { LEFT: [], RIGHT: [] }
  for (const m of (patch ?? '').matchAll(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/gm)) {
    const add = (side: Side, start: string, len: string | undefined) => {
      const n = len === undefined ? 1 : Number(len)
      if (n > 0) out[side].push({ start: Number(start), end: Number(start) + n - 1 })
    }
    add('LEFT', m[1], m[2])
    add('RIGHT', m[3], m[4])
  }
  return out
}

/** GitHub exige que todo el rango caiga dentro de un mismo hunk. Misma cuenta que `can_publish_at` en patch.rs. */
export const canPublishAt = (f: ChangedFile | undefined, side: Side, line: number, startLine: number | null) =>
  !!f && commentableRanges(f.patch)[side].some(r => line <= r.end && (startLine ?? line) >= r.start)
