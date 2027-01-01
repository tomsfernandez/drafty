import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { Dialog } from './common.tsx'

interface Mermaid {
  initialize(config: object): void
  render(id: string, source: string): Promise<{ svg: string }>
}
declare global {
  interface Window {
    mermaid?: Mermaid
  }
}

/** Pesa más que el resto de la app junta: se carga con el primer diagrama. */
let loading: Promise<Mermaid> | null = null
const load = () =>
  (loading ??= new Promise((ok, fail) => {
    const script = document.createElement('script')
    script.src = 'mermaid.js'
    script.onload = () => (window.mermaid ? ok(window.mermaid) : fail(new Error('Mermaid did not load')))
    script.onerror = () => fail(new Error('Mermaid did not load'))
    document.head.append(script)
  }))

let count = 0
// De a uno: la configuración de Mermaid es global y cambia con el tema.
let queue: Promise<unknown> = Promise.resolve()
function render(source: string): Promise<string> {
  const next = queue.then(async () => {
    const mermaid = await load()
    const dark = document.documentElement.dataset.theme === 'dark'
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      suppressErrorRendering: true,
      theme: dark ? 'dark' : 'default',
    })
    return (await mermaid.render(`diagram-${++count}`, source)).svg
  })
  queue = next.catch(() => {})
  return next
}

/** Reemplaza los bloques ```mermaid de un Markdown ya dibujado. */
export function drawDiagrams(root: HTMLElement) {
  const codes = [...root.querySelectorAll<HTMLElement>('pre > code.language-mermaid')]
  if (!codes.length) return
  let live = true
  const boxes = codes.map(code => {
    const source = code.textContent ?? '',
      pre = code.parentElement!,
      box = document.createElement('button')
    box.className = 'diagram'
    box.title = 'Open diagram'
    box.setAttribute('aria-label', 'Open diagram')
    box.onclick = () => openViewer(source)
    const draw = () =>
      render(source).then(
        svg => {
          if (!live) return
          box.innerHTML = svg
          if (pre.isConnected) pre.replaceWith(box)
        },
        e => {
          if (!live || !pre.isConnected || pre.nextElementSibling?.classList.contains('error')) return
          const note = document.createElement('div')
          note.className = 'error'
          note.textContent = `Could not draw this diagram: ${String(e instanceof Error ? e.message : e).split('\n')[0]}`
          pre.after(note)
        },
      )
    void draw()
    return draw
  })
  const theme = new MutationObserver(() => {
    for (const draw of boxes) void draw()
  })
  theme.observe(document.documentElement, { attributeFilter: ['data-theme'] })
  return () => {
    live = false
    theme.disconnect()
  }
}

function openViewer(source: string) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  root.render(
    <Viewer
      source={source}
      onClose={() => {
        root.unmount()
        host.remove()
      }}
    />,
  )
}

/** Diagrama a pantalla completa: rueda o botones para el zoom, arrastrar para moverse. */
function Viewer({ source, onClose }: { source: string; onClose: () => void }) {
  const [svg, setSvg] = useState('')
  const [zoom, setZoom] = useState(1)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [fit, setFit] = useState(1)
  const area = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `onClose` es nuevo en cada render
  useEffect(() => {
    void render(source).then(setSvg, onClose)
  }, [source])
  // biome-ignore lint/correctness/useExhaustiveDependencies: mide el `svg` ya dibujado
  useEffect(() => {
    const box = area.current!.querySelector('svg')?.viewBox.baseVal
    if (!box?.width) return
    const best = Math.min(area.current!.clientWidth / box.width, area.current!.clientHeight / box.height, 3)
    setSize({ width: box.width, height: box.height })
    setFit(best)
    setZoom(best)
  }, [svg])
  const by = useCallback((factor: number) => setZoom(z => Math.min(8, Math.max(0.1, z * factor))), [])
  // React registra la rueda como pasiva, y así no se puede frenar el scroll.
  useEffect(() => {
    const el = area.current!,
      wheel = (e: WheelEvent) => {
        if (e.metaKey || e.ctrlKey) {
          e.preventDefault()
          by(Math.exp(-e.deltaY / 200))
        }
      }
    el.addEventListener('wheel', wheel, { passive: false })
    return () => el.removeEventListener('wheel', wheel)
  }, [by])
  return (
    <Dialog title="Diagram" wide onClose={onClose}>
      <div className="row viewer-tools">
        <button aria-label="Zoom out" onClick={() => by(0.8)}>
          −
        </button>
        <span className="dim">{Math.round(zoom * 100)}%</span>
        <button aria-label="Zoom in" onClick={() => by(1.25)}>
          +
        </button>
        <button onClick={() => setZoom(fit)}>Fit</button>
        <button className="end" onClick={onClose}>
          Close
        </button>
      </div>
      <div
        ref={area}
        className="viewer"
        onPointerDown={e => {
          drag.current = { x: e.clientX, y: e.clientY }
          e.currentTarget.setPointerCapture(e.pointerId)
        }}
        onPointerMove={e => {
          if (drag.current) {
            e.currentTarget.scrollBy(drag.current.x - e.clientX, drag.current.y - e.clientY)
            drag.current = { x: e.clientX, y: e.clientY }
          }
        }}
        onPointerUp={() => {
          drag.current = null
        }}
      >
        <div
          className="canvas"
          style={size.width ? { width: size.width * zoom, height: size.height * zoom } : undefined}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: Mermaid lo sanea con securityLevel strict
          dangerouslySetInnerHTML={{ __html: svg }}
        />
      </div>
    </Dialog>
  )
}
