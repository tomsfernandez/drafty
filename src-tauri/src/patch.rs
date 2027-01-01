use crate::types::{ChangedFile, Side, regex};

/// GitHub exige que todo el rango caiga dentro de un mismo hunk. La UI hace la misma cuenta en `shared/patch.ts`.
pub fn can_publish_at(f: &ChangedFile, side: Side, line: u32, start_line: Option<u32>) -> bool {
    let re = regex!(r"(?m)^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@");
    re.captures_iter(f.patch.as_deref().unwrap_or_default()).any(|m| {
        let n = |i: usize, default: u32| m.get(i).map_or(default, |x| x.as_str().parse().unwrap_or(0));
        let (start, len) = if side == Side::Left { (n(1, 0), n(2, 1)) } else { (n(3, 0), n(4, 1)) };
        line < start + len && start_line.unwrap_or(line) >= start
    })
}

/// Dónde quedó un rango después de un push: mismas líneas, desempatando por contexto y cercanía.
/// `None` si ya no está.
pub fn relocate(before: &str, after: &str, line: u32, start_line: Option<u32>) -> Option<(u32, Option<u32>)> {
    let (a, b): (Vec<&str>, Vec<&str>) = (before.split('\n').collect(), after.split('\n').collect());
    let (first, last) = (start_line.unwrap_or(line) as usize, line as usize);
    if first == 0 || last < first || last > a.len() {
        return None;
    }
    let target = &a[first - 1..last];
    let mut best: Option<(i64, usize)> = None;
    for (i, window) in b.windows(target.len()).enumerate() {
        if window != target {
            continue;
        }
        let context = (1..=3)
            .map(|d| {
                let above = first > d && i >= d && a[first - 1 - d] == b[i - d];
                let below = a.get(last - 1 + d).is_some_and(|l| b.get(i + target.len() - 1 + d) == Some(l));
                i64::from(above) + i64::from(below)
            })
            .sum::<i64>();
        let score = context * 1_000_000 - (i as i64 + 1 - first as i64).abs();
        if best.is_none_or(|(s, _)| score > s) {
            best = Some((score, i + 1));
        }
    }
    let (score, at) = best?;
    // Una línea trivial (vacía, una llave) sin nada de contexto en común no dice nada.
    if target.concat().trim().len() < 4 && score <= 0 {
        return None;
    }
    Some(((at + target.len() - 1) as u32, start_line.map(|_| at as u32)))
}
