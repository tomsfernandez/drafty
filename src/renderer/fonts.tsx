import { useEffect, useState } from 'react'
import type { Font } from '../shared/api.ts'
import type { Settings } from '../shared/types.ts'
import { api } from './client.ts'

const stack = (font: string, fallback: string) => (font ? `${JSON.stringify(font)}, ${fallback}` : fallback)
export const codeFont = (s: Settings) =>
  stack(s.codeFont, '"JetBrains Mono", "SF Mono", Menlo, "DejaVu Sans Mono", monospace')
const uiFont = (s: Settings) => stack(s.uiFont, 'Inter, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif')

/** Las dos fuentes viven en variables de CSS; Monaco aparte recibe la suya por opciones. */
export function useFonts(s: Settings | undefined) {
  const ui = s && uiFont(s),
    code = s && codeFont(s)
  useEffect(() => {
    if (!ui || !code) return
    document.documentElement.style.setProperty('--font-ui', ui)
    document.documentElement.style.setProperty('--font-code', code)
  }, [ui, code])
}

function Picker({
  label,
  value,
  groups,
  onChange,
}: {
  label: string
  value: string
  groups: [string, string[]][]
  onChange: (v: string) => void
}) {
  const listed = groups.some(([, names]) => names.includes(value))
  return (
    <label className="field">
      {label}
      <select value={value} onChange={e => onChange(e.target.value)}>
        <option value="">Default</option>
        {value && !listed && <option value={value}>{value}</option>}
        {groups.map(
          ([title, names]) =>
            names.length > 0 && (
              <optgroup key={title} label={title}>
                {names.map(n => (
                  <option key={n} value={n}>
                    {n}
                  </option>
                ))}
              </optgroup>
            ),
        )}
      </select>
    </label>
  )
}

export function FontSettings({ settings, save }: { settings: Settings; save: (p: Partial<Settings>) => void }) {
  const [fonts, setFonts] = useState<Font[]>([])
  useEffect(() => void api.fonts().then(setFonts), [])
  const all = fonts.map(f => f.name)
  const mono = fonts.filter(f => f.mono).map(f => f.name)
  return (
    <>
      <div className="columns">
        <Picker
          label="Interface font"
          value={settings.uiFont}
          groups={[['Installed', all]]}
          onChange={uiFont => save({ uiFont })}
        />
        <Picker
          label="Code font"
          value={settings.codeFont}
          groups={[
            ['Monospaced', mono],
            ['Other', all.filter(n => !mono.includes(n))],
          ]}
          onChange={codeFont => save({ codeFont })}
        />
        <label className="field">
          Code size
          <select value={settings.codeSize} onChange={e => save({ codeSize: Number(e.target.value) })}>
            {[10, 11, 12, 13, 14, 15, 16, 18, 20, 24].map(n => (
              <option key={n}>{n}</option>
            ))}
          </select>
        </label>
      </div>
      <pre className="font-sample" style={{ fontSize: settings.codeSize }}>
        {'const total = items.reduce((a, b) => a + b, 0) // 0O 1lI'}
      </pre>
    </>
  )
}
