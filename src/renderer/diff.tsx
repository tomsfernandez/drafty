import * as monaco from 'monaco-editor/editor/editor.api.js'
import 'monaco-editor/features/register.all.js'
import { type Ref, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import type { FileContents } from '../shared/api.ts'
import { canPublishAt } from '../shared/patch.ts'
import type { ChangedFile, PrRef, Side, Thread } from '../shared/types.ts'
import { api, mod } from './client.ts'
import { paint, setEditorTheme } from './syntax.ts'
import { Editor, Markdown, type Run, ThreadView } from './threads.tsx'

self.MonacoEnvironment = { getWorker: () => new Worker('editor.worker.js') }

/** Archivos que se pueden ver dibujados, además de como texto. */
export const canPreview = (path: string) => /\.(md|mdx|markdown|mmd|mermaid)$/i.test(path)
const asMarkdown = (path: string, text: string) =>
  /\.(mmd|mermaid)$/i.test(path) ? `\`\`\`mermaid\n${text}\n\`\`\`` : text.replace(/^---\n[\s\S]*?\n---\n/, '')

export interface DiffOptions {
  sideBySide: boolean
  collapse: boolean
  ignoreWhitespace: boolean
  wrap: boolean
}
export interface DiffHandle {
  /** false si no quedan cambios en esa dirección. */
  step(dir: 'next' | 'previous'): boolean
  comment(): void
  line(): number
  reveal(thread: Thread): void
}
interface Draft {
  side: Side
  line: number
  startLine: number | null
}
interface Zone {
  key: string
  side: Side
  line: number
  node: HTMLElement
  content: Thread | Draft
}
const isThread = (c: Thread | Draft): c is Thread => 'id' in c

export function DiffView({
  pr,
  file,
  prFile,
  base,
  head,
  commentSides,
  threads,
  options,
  preview,
  dark,
  font,
  startAt,
  run,
  ref,
}: {
  pr: PrRef
  file: ChangedFile
  prFile: ChangedFile | undefined
  base: string
  head: string
  commentSides: Side[]
  threads: Thread[]
  options: DiffOptions
  preview: boolean
  dark: boolean
  font: { family: string; size: number }
  startAt: 'first' | 'last' | Thread
  run: Run
  ref: Ref<DiffHandle>
}) {
  const host = useRef<HTMLDivElement>(null)
  const editor = useRef<monaco.editor.IStandaloneDiffEditor | null>(null)
  const [contents, setContents] = useState<{ key: string; data?: FileContents; error?: string } | null>(null)
  const [drafts, setDrafts] = useState<Draft[]>([])
  const [zones, setZones] = useState<Zone[]>([])
  const [ready, setReady] = useState(0)
  const shown = useRef('')
  // Si el archivo se editó en el disco mientras se lo mira, se recarga sin moverse de lugar.
  const place = useRef<{ file: string; view: monaco.editor.IDiffEditorViewState | null }>({ file: '', view: null })
  const key = `${base}:${head}:${file.path}:${file.version ?? ''}`
  const placeKey = `${base}:${head}:${file.path}`
  const sides = useRef(commentSides)
  sides.current = commentSides

  const sideEditor = useCallback(
    (side: Side) => (side === 'LEFT' ? editor.current!.getOriginalEditor() : editor.current!.getModifiedEditor()),
    [],
  )
  const openDraft = useCallback(
    (side: Side) => {
      if (!sides.current.includes(side)) return
      const sel = sideEditor(side).getSelection()
      if (!sel) return
      // Una selección que termina en la columna 1 no incluye esa última línea.
      const end =
        sel.endColumn === 1 && sel.endLineNumber > sel.startLineNumber ? sel.endLineNumber - 1 : sel.endLineNumber
      setDrafts(d => [
        ...d.filter(x => x.side !== side || x.line !== end),
        { side, line: end, startLine: sel.startLineNumber < end ? sel.startLineNumber : null },
      ])
    },
    [sideEditor],
  )

  useEffect(() => {
    const ed = monaco.editor.createDiffEditor(host.current!, {
      readOnly: true,
      originalEditable: false,
      automaticLayout: true,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      glyphMargin: true,
      folding: false,
      renderOverviewRuler: true,
      useInlineViewWhenSpaceIsLimited: false,
      diffAlgorithm: 'advanced',
      experimental: { showMoves: true },
      stickyScroll: { enabled: true },
      contextmenu: false,
      renderMarginRevertIcon: false,
      occurrencesHighlight: 'off',
      unicodeHighlight: { ambiguousCharacters: false },
      lineNumbersMinChars: 4,
    })
    editor.current = ed
    const subs = [ed.onDidUpdateDiff(() => setReady(n => n + 1))]
    for (const side of ['LEFT', 'RIGHT'] as const) {
      const e = side === 'LEFT' ? ed.getOriginalEditor() : ed.getModifiedEditor()
      const plus = e.createDecorationsCollection()
      const { GUTTER_GLYPH_MARGIN, GUTTER_LINE_NUMBERS } = monaco.editor.MouseTargetType
      subs.push(
        e.onMouseMove(m => {
          const line = m.target.position?.lineNumber
          const zone =
            m.target.type === monaco.editor.MouseTargetType.CONTENT_VIEW_ZONE ||
            m.target.type === monaco.editor.MouseTargetType.GUTTER_VIEW_ZONE
          plus.set(
            line && !zone && sides.current.includes(side)
              ? [
                  {
                    range: new monaco.Range(line, 1, line, 1),
                    options: {
                      glyphMarginClassName: 'add-comment',
                      glyphMarginHoverMessage: { value: 'Comment (C). Select several lines for a range.' },
                    },
                  },
                ]
              : [],
          )
        }),
        e.onMouseLeave(() => plus.clear()),
        e.onMouseDown(m => {
          if (m.target.type !== GUTTER_GLYPH_MARGIN && m.target.type !== GUTTER_LINE_NUMBERS) return
          const line = m.target.position!.lineNumber,
            sel = e.getSelection()
          if (!sel || line < sel.startLineNumber || line > sel.endLineNumber)
            e.setPosition({ lineNumber: line, column: 1 })
          if (m.target.type === GUTTER_GLYPH_MARGIN) openDraft(side)
        }),
      )
    }
    return () => {
      for (const s of subs) s.dispose()
      const m = ed.getModel()
      ed.dispose()
      m?.original.dispose()
      m?.modified.dispose()
      editor.current = null
    }
  }, [openDraft])

  useEffect(() => {
    setEditorTheme(dark)
  }, [dark])

  // Un thread fuera de los hunks quedaría escondido en una zona colapsada.
  const collapse =
    options.collapse && threads.every(t => t.line === null || t.resolved || canPublishAt(prFile, t.side, t.line, null))
  useEffect(() => {
    editor.current?.updateOptions({
      renderSideBySide: options.sideBySide,
      ignoreTrimWhitespace: options.ignoreWhitespace,
      wordWrap: options.wrap ? 'on' : 'off',
      diffWordWrap: options.wrap ? 'on' : 'off',
      hideUnchangedRegions: { enabled: collapse, contextLineCount: 4, minimumLineCount: 6, revealLineCount: 20 },
    })
  }, [options, collapse])
  useEffect(() => {
    editor.current?.updateOptions({
      fontFamily: font.family,
      fontSize: font.size,
      lineHeight: Math.round(font.size * 1.55),
    })
  }, [font.family, font.size])

  // biome-ignore lint/correctness/useExhaustiveDependencies: `key` resume qué archivo es; `file` cambia de identidad con cada sync
  useEffect(() => {
    let live = true
    place.current = { file: shown.current, view: editor.current?.saveViewState() ?? null }
    shown.current = placeKey
    setDrafts([])
    setContents(c => (place.current.file === placeKey ? c : null))
    api.file(pr, base, head, file).then(
      data => live && setContents({ key, data }),
      e => live && setContents({ key, error: (e as Error).message }),
    )
    return () => {
      live = false
    }
  }, [key])

  const positioned = useRef('')
  // biome-ignore lint/correctness/useExhaustiveDependencies: solo cuando llega otro contenido: recrear el modelo pierde la posición
  useEffect(() => {
    const data = contents?.data,
      ed = editor.current
    if (!data || !ed || contents.key !== key) return
    const old = ed.getModel()
    const original = monaco.editor.createModel(data.original, 'plaintext')
    const modified = monaco.editor.createModel(data.modified, 'plaintext')
    ed.setModel({ original, modified })
    void paint(original, file.oldPath)
    void paint(modified, file.path)
    old?.original.dispose()
    old?.modified.dispose()
    positioned.current = ''
    if (place.current.file === placeKey && place.current.view) {
      ed.restoreViewState(place.current.view)
      positioned.current = key
    }
    ed.getModifiedEditor().focus()
  }, [contents])

  const reveal = useCallback(
    (t: Thread) => {
      if (t.line === null || !editor.current) return
      const e = sideEditor(t.side)
      e.setPosition({ lineNumber: t.line, column: 1 })
      e.revealLineInCenter(t.line)
    },
    [sideEditor],
  )
  const changes = () => editor.current?.getLineChanges() ?? []
  const goTo = (c: monaco.editor.ILineChange) => {
    const e = editor.current!.getModifiedEditor(),
      line = Math.max(1, c.modifiedStartLineNumber)
    e.setPosition({ lineNumber: line, column: 1 })
    e.revealLineInCenter(line)
  }

  // Recién cuando el diff está calculado se sabe dónde está el primer cambio.
  // biome-ignore lint/correctness/useExhaustiveDependencies: se ubica una sola vez por archivo, al terminar el diff
  useEffect(() => {
    if (!ready || positioned.current === key || contents?.key !== key || !editor.current?.getLineChanges()) return
    positioned.current = key
    if (typeof startAt === 'object') return reveal(startAt)
    const c = changes().at(startAt === 'last' ? -1 : 0)
    if (c) goTo(c)
  }, [ready, contents])

  useImperativeHandle(ref, () => ({
    step(dir) {
      const e = editor.current?.getModifiedEditor()
      if (!e) return false
      const at = e.getPosition()?.lineNumber ?? 1,
        starts = changes()
      const target =
        dir === 'next'
          ? starts.find(c => Math.max(1, c.modifiedStartLineNumber) > at)
          : starts.findLast(c => Math.max(1, c.modifiedStartLineNumber) < at)
      if (target) goTo(target)
      return !!target
    },
    comment() {
      openDraft(editor.current?.getOriginalEditor().hasTextFocus() ? 'LEFT' : 'RIGHT')
    },
    line: () => editor.current?.getModifiedEditor().getPosition()?.lineNumber ?? 1,
    reveal,
  }))

  // Los threads van en view zones de Monaco: así ocupan lugar en los dos lados y el diff sigue alineado.
  const wanted = useMemo(() => {
    const shown = threads
      .filter(t => t.line !== null && commentSides.includes(t.side))
      .map(t => ({ key: t.id, side: t.side, line: t.line!, content: t as Thread | Draft }))
    return [
      ...shown,
      ...drafts.map(d => ({
        key: `draft:${d.side}:${d.line}`,
        side: d.side,
        line: d.line,
        content: d as Thread | Draft,
      })),
    ]
  }, [threads, drafts, commentSides])
  const nodes = useRef(new Map<string, HTMLElement>())
  const layout = wanted.map(w => `${w.key}@${w.line}`).join()
  // `layout` resume a `wanted`: un comentario nuevo no tiene que recrear las zonas ni robar el foco.
  // biome-ignore lint/correctness/useExhaustiveDependencies: explicado arriba
  useEffect(() => {
    const ed = editor.current
    if (!ed || contents?.key !== key || !contents.data) return setZones([])
    const cleanup: (() => void)[] = []
    const next: Zone[] = []
    for (const side of ['LEFT', 'RIGHT'] as const) {
      const e = sideEditor(side)
      e.changeViewZones(acc => {
        for (const w of wanted.filter(w => w.side === side)) {
          const node = nodes.current.get(w.key) ?? document.createElement('div')
          nodes.current.set(w.key, node)
          node.className = 'zone'
          const outer = document.createElement('div')
          outer.className = 'zone-outer'
          outer.append(node)
          const zone: monaco.editor.IViewZone = {
            afterLineNumber: w.line,
            heightInPx: node.offsetHeight || 120,
            domNode: outer,
            suppressMouseDown: false,
          }
          const id = acc.addZone(zone)
          const resize = new ResizeObserver(() => {
            const h = node.offsetHeight
            if (h && Math.abs(h - zone.heightInPx!) > 1) {
              zone.heightInPx = h
              e.changeViewZones(a => a.layoutZone(id))
            }
          })
          resize.observe(node)
          const width = () => {
            node.style.width = `${Math.min(e.getLayoutInfo().contentWidth - 24, 860)}px`
          }
          width()
          const sub = e.onDidLayoutChange(width)
          cleanup.push(() => {
            resize.disconnect()
            sub.dispose()
            e.changeViewZones(a => a.removeZone(id))
          })
          next.push({ ...w, node })
        }
      })
    }
    setZones(next)
    return () => {
      if (editor.current) for (const f of cleanup) f()
    }
  }, [layout, contents])

  const current = new Map(wanted.map(w => [w.key, w.content]))
  const close = (d: Draft) => setDrafts(all => all.filter(x => x !== d))
  const add = (d: Draft, mode: 'local' | 'draft' | 'now') => (body: string) => {
    run(api.addThread(pr, { ...d, path: file.path, body, mode }))
    close(d)
  }
  const composer = (d: Draft) => {
    const publishable = canPublishAt(prFile, d.side, d.line, d.startLine)
    const model = sideEditor(d.side).getModel()
    const text = model?.getValueInRange(
      new monaco.Range(
        d.startLine ?? d.line,
        1,
        d.line,
        model.getLineMaxColumn(Math.min(d.line, model.getLineCount())),
      ),
    )
    const local = { label: 'Agent only', hint: `${mod}⇧↵ · never published to GitHub`, run: add(d, 'local') }
    return (
      <div className="thread composer">
        <div className="note">
          {d.startLine ? `Lines ${d.startLine}–${d.line}` : `Line ${d.line}`}
          {!publishable && ' · outside the diff: GitHub does not accept comments here, but your agent will see it'}
        </div>
        <Editor
          draftKey={`new:${key}:${d.side}:${d.line}`}
          placeholder="Leave a comment"
          onCancel={() => close(d)}
          suggestion={d.side === 'RIGHT' && publishable ? text : undefined}
          actions={
            publishable
              ? [
                  { label: 'Add to review', hint: `${mod}↵ · stays as a draft`, primary: true, run: add(d, 'draft') },
                  local,
                  { label: 'Publish now', run: add(d, 'now') },
                ]
              : [{ ...local, primary: true }]
          }
        />
      </div>
    )
  }

  const outdated = threads.filter(t => t.line === null)
  return (
    <div className="diff">
      {outdated.length > 0 && (
        <details className="outdated">
          <summary>
            {outdated.length} comment{outdated.length > 1 ? 's' : ''} on code that has changed
          </summary>
          {outdated.map(t => (
            <ThreadView key={t.id} pr={pr} thread={t} run={run} />
          ))}
        </details>
      )}
      {contents?.error && <div className="empty error">Could not load the file: {contents.error}</div>}
      {contents?.data?.binary && <div className="empty">Binary file</div>}
      {preview && contents?.data && !contents.data.binary && (
        <div
          className={`preview ${options.sideBySide && contents.data.original && contents.data.modified ? 'both' : ''}`}
        >
          {options.sideBySide && contents.data.original && contents.data.modified && (
            <section>
              <h4>Before</h4>
              <Markdown text={asMarkdown(file.oldPath, contents.data.original)} />
            </section>
          )}
          <section>
            {options.sideBySide && contents.data.original && contents.data.modified && <h4>After</h4>}
            <Markdown text={asMarkdown(file.path, contents.data.modified || contents.data.original)} />
          </section>
        </div>
      )}
      <div
        className="monaco"
        ref={host}
        style={{ visibility: contents?.data && !contents.data.binary && !preview ? 'visible' : 'hidden' }}
      />
      {zones.map(z => {
        const content = current.get(z.key)
        return (
          content &&
          createPortal(
            // biome-ignore lint/a11y/noStaticElementInteractions: solo evita que Monaco se quede con los eventos
            <div onMouseDown={e => e.stopPropagation()} onKeyDown={e => e.stopPropagation()}>
              {isThread(content) ? (
                <ThreadView
                  pr={pr}
                  thread={content}
                  run={run}
                  publishable={
                    content.line !== null && canPublishAt(prFile, content.side, content.line, content.startLine)
                  }
                />
              ) : (
                composer(content)
              )}
            </div>,
            z.node,
            z.key,
          )
        )
      })}
    </div>
  )
}
