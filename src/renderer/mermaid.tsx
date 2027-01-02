import { useCallback, useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { splitDiagram } from '../shared/diagram.ts'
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

const PIECES =
  'g.node, g.cluster, g.edge, g.transition, g.edgeLabel, g.participant, g.message, g.note, .mindmap-node, .mindmap-edges > path'
/** Las piezas de un diagrama, con algo que las identifica aunque Mermaid las haya movido o renumerado. */
function pieces(svg: SVGSVGElement): [string, Element][] {
  const keyed = (selector: string) =>
    [...svg.querySelectorAll(selector)].flatMap((e): [string, Element][] => {
      const text = (e.textContent ?? '').replace(/\s+/g, ' ').trim()
      const id = e.matches('.edgeLabel') ? '' : (e.getAttribute('data-ast') ?? e.getAttribute('data-id') ?? '')
      return id || text ? [[`${e.tagName} ${id} ${text}`, e]] : []
    })
  const found = keyed(PIECES)
  return found.length ? found : keyed('text') // en los otros tipos de diagrama, al menos los textos
}
function mark(svg: SVGSVGElement, other: SVGSVGElement, name: string) {
  const left = new Map<string, number>()
  for (const [key] of pieces(other)) left.set(key, (left.get(key) ?? 0) + 1)
  for (const [key, e] of pieces(svg)) {
    const n = left.get(key) ?? 0
    if (n) left.set(key, n - 1)
    else e.classList.add(name)
  }
}
const parse = (svg: string) => {
  const box = document.createElement('div')
  box.innerHTML = svg
  return box.querySelector('svg')!
}

interface Panel {
  title: string
  svg: string
}
async function drawDiff({ before, after }: { before: string | null; after: string }): Promise<Panel[]> {
  if (before === null) return [{ title: 'New', svg: await render(after) }]
  const [a, b] = [parse(await render(before)), parse(await render(after))]
  mark(a, b, 'gone')
  mark(b, a, 'new')
  return [
    { title: 'Before', svg: a.outerHTML },
    { title: 'After', svg: b.outerHTML },
  ]
}
/** Los paneles como botones que abren el visor. */
const show = (all: Panel[], redraw: () => Promise<Panel[]>) =>
  all.map(({ title, svg }, i) => {
    const button = document.createElement('button')
    button.className = 'diagram'
    button.title = 'Open diagram'
    button.setAttribute('aria-label', `Open diagram${title && `: ${title}`}`)
    button.innerHTML = svg
    if (title) button.prepend(Object.assign(document.createElement('b'), { textContent: title }))
    button.onclick = () => openViewer(title || 'Diagram', async () => (await redraw())[i].svg)
    return button
  })
const failure = (e: unknown) =>
  Object.assign(document.createElement('div'), {
    className: 'error',
    textContent: `Could not draw this diagram: ${String(e instanceof Error ? e.message : e).split('\n')[0]}`,
  })
const onTheme = (draw: () => void) => {
  const theme = new MutationObserver(draw)
  theme.observe(document.documentElement, { attributeFilter: ['data-theme'] })
  return () => theme.disconnect()
}

/** Dos diagramas, con lo que cambia marcado. Si son iguales, uno solo. */
export function DiagramDiff({ before, after }: { before: string; after: string }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => {
    let live = true
    const panels = () => (before === after ? drawOne(after) : drawDiff({ before: before || null, after }))
    const draw = () =>
      void panels().then(
        all => live && box.current?.replaceChildren(...show(all, panels)),
        e => live && box.current?.replaceChildren(failure(e)),
      )
    draw()
    const off = onTheme(draw)
    return () => {
      live = false
      off()
    }
  }, [before, after])
  return <div ref={box} className="diagrams diagram-diff" />
}

const drawOne = async (source: string): Promise<Panel[]> => [{ title: '', svg: await render(source) }]

/** Reemplaza los bloques ```mermaid y ```diff mermaid de un Markdown ya dibujado. */
export function drawDiagrams(root: HTMLElement) {
  const codes = [...root.querySelectorAll<HTMLElement>('pre > code[class*="language-mermaid"]')]
  if (!codes.length) return
  let live = true
  const boxes = codes.map(code => {
    const source = code.textContent ?? '',
      pre = code.parentElement!,
      isDiff = code.classList.contains('language-mermaid-diff'),
      box = document.createElement('div')
    box.className = isDiff ? 'diagrams diagram-diff' : 'diagrams'
    const panels = () => (isDiff ? drawDiff(splitDiagram(source)) : drawOne(source))
    const draw = () =>
      panels().then(
        all => {
          if (!live) return
          box.replaceChildren(...show(all, panels))
          if (pre.isConnected) pre.replaceWith(box)
        },
        e => {
          if (!live || !pre.isConnected || pre.nextElementSibling?.classList.contains('error')) return
          pre.after(failure(e))
        },
      )
    void draw()
    return draw
  })
  const off = onTheme(() => {
    for (const draw of boxes) void draw()
  })
  return () => {
    live = false
    off()
  }
}

function openViewer(title: string, draw: () => Promise<string>) {
  const host = document.createElement('div')
  document.body.append(host)
  const root = createRoot(host)
  root.render(
    <Viewer
      title={title}
      draw={draw}
      onClose={() => {
        root.unmount()
        host.remove()
      }}
    />,
  )
}

/** Diagrama a pantalla completa: rueda o botones para el zoom, arrastrar para moverse. */
function Viewer({ title, draw, onClose }: { title: string; draw: () => Promise<string>; onClose: () => void }) {
  const [svg, setSvg] = useState('')
  const [zoom, setZoom] = useState(1)
  const [size, setSize] = useState({ width: 0, height: 0 })
  const [fit, setFit] = useState(1)
  const area = useRef<HTMLDivElement>(null)
  const drag = useRef<{ x: number; y: number } | null>(null)
  // biome-ignore lint/correctness/useExhaustiveDependencies: `onClose` es nuevo en cada render
  useEffect(() => {
    void draw().then(setSvg, onClose)
  }, [draw])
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
    <Dialog title={title} wide onClose={onClose}>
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
