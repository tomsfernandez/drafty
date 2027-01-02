import * as monaco from 'monaco-editor/editor/editor.api.js'
import { createHighlighterCore, type HighlighterCore } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import { bundledLanguages } from 'shiki/langs'
import darkPlus from 'shiki/themes/dark-plus.mjs'
import lightPlus from 'shiki/themes/light-plus.mjs'
import { languageNamed, languageOf } from './languages.ts'

// Las gramáticas son las de VS Code. Cada una se carga recién cuando aparece un archivo de ese lenguaje.

/** Un resaltador con sus propias gramáticas. Cambiar de tema es global en Shiki, así que el editor no comparte el suyo. */
function highlighter() {
  let made: Promise<HighlighterCore> | undefined
  const langs = new Map<string, Promise<void>>()
  return async (lang: string) => {
    made ??= createHighlighterCore({
      themes: [lightPlus, darkPlus],
      langs: [],
      engine: createJavaScriptRegexEngine({ forgiving: true }),
    })
    const hl = await made
    if (!langs.has(lang)) langs.set(lang, hl.loadLanguage(bundledLanguages[lang as keyof typeof bundledLanguages]))
    await langs.get(lang)
    return hl
  }
}

const forEditor = highlighter()
const forMarkdown = highlighter()

type Stack = Parameters<ReturnType<HighlighterCore['getLanguage']>['tokenizeLine2']>[1]
class State implements monaco.languages.IState {
  constructor(readonly stack: Stack) {}
  clone() {
    return this
  }
  equals(other: monaco.languages.IState) {
    return other instanceof State && (other.stack === this.stack || !!this.stack?.equals(other.stack!))
  }
}

const CHROME = {
  dark: {
    'scrollbarSlider.background': '#8a8d9433',
    'editor.background': '#1e1f22',
    'editorGutter.background': '#1e1f22',
    'diffEditor.insertedLineBackground': '#2b5a3b55',
    'diffEditor.insertedTextBackground': '#3d8f5a66',
    'diffEditor.removedLineBackground': '#6b2f3355',
    'diffEditor.removedTextBackground': '#a8434a66',
    'diffEditor.unchangedRegionBackground': '#2b2d30',
  },
  light: {
    'scrollbarSlider.background': '#8a8d9433',
    'editor.background': '#ffffff',
    'diffEditor.insertedLineBackground': '#dcf3e2',
    'diffEditor.insertedTextBackground': '#a9dfb8',
    'diffEditor.removedLineBackground': '#fbe4e4',
    'diffEditor.removedTextBackground': '#f3b7b7',
    'diffEditor.unchangedRegionBackground': '#f2f3f5',
  },
}
const STYLES = ['italic', 'bold', 'underline', 'strikethrough'] // en el orden de bits de TextMate
let dark = false
const ready = new Set<string>()

/** Monaco nombra los colores por token: acá cada token se llama como su color en el tema, `c12`, más su estilo. */
function defineTheme(colors: string[]) {
  const rules = colors.flatMap((color, i) =>
    Array.from({ length: 16 }, (_, style) => ({
      token: `c${i}s${style}`,
      foreground: color?.slice(1, 7),
      fontStyle: STYLES.filter((_, bit) => style & (1 << bit)).join(' '),
    })),
  )
  const name = dark ? 'drafty-dark' : 'drafty-light'
  monaco.editor.defineTheme(name, {
    base: dark ? 'vs-dark' : 'vs',
    inherit: true,
    rules,
    colors: dark ? CHROME.dark : CHROME.light,
  })
  monaco.editor.setTheme(name)
}

function register(hl: HighlighterCore, lang: string) {
  const grammar = hl.getLanguage(lang)
  monaco.languages.setTokensProvider(lang, {
    getInitialState: () => new State(null),
    tokenize(line, state) {
      const { stack } = state as State
      if (line.length > 10_000) return { endState: state, tokens: [{ startIndex: 0, scopes: '' }] }
      // Sin límite de tiempo: la primera línea compila la gramática, y cortarla ahí la deja a medio pintar.
      const out = grammar.tokenizeLine2(line, stack, 0)
      const tokens = Array.from({ length: out.tokens.length / 2 }, (_, i) => {
        const meta = out.tokens[2 * i + 1]
        return { startIndex: out.tokens[2 * i], scopes: `c${(meta >>> 15) & 511}s${(meta >>> 11) & 15}` }
      })
      return { endState: new State(out.ruleStack), tokens }
    },
  })
}

export function setEditorTheme(isDark: boolean) {
  dark = isDark
  defineTheme([])
  if (ready.size) void Promise.all([...ready].map(l => repaint(l)))
}
/** El número de cada color depende del tema, así que al cambiarlo se vuelve a pasar por el texto. */
async function repaint(lang: string) {
  const hl = await forEditor(lang)
  defineTheme(hl.setTheme(dark ? 'dark-plus' : 'light-plus').colorMap)
  register(hl, lang)
}

/** Pinta un archivo. Si es la primera vez que aparece el lenguaje, el texto se ve antes que los colores. */
export async function paint(model: monaco.editor.ITextModel, path: string) {
  const lang = languageOf(path, model.getValueInRange(new monaco.Range(1, 1, 1, 200)))
  if (lang === 'plaintext') return
  if (!ready.has(lang)) {
    monaco.languages.register({ id: lang })
    await repaint(lang)
    ready.add(lang)
  }
  if (!model.isDisposed()) monaco.editor.setModelLanguage(model, lang)
}

/** Pinta los bloques de código de un Markdown ya dibujado. */
export function paintCode(root: HTMLElement) {
  for (const code of root.querySelectorAll<HTMLElement>('pre > code[class*="language-"]')) {
    const name = /language-(\S+)/.exec(code.className)![1].toLowerCase()
    const lang = languageNamed(name)
    const text = code.textContent ?? ''
    if (!lang || name.startsWith('mermaid') || text.length > 50_000) continue
    void forMarkdown(lang)
      .then(hl => {
        const { tokens } = hl.codeToTokens(text, {
          lang,
          themes: { light: 'light-plus', dark: 'dark-plus' },
          defaultColor: false,
        })
        const out = document.createDocumentFragment()
        tokens.forEach((line, i) => {
          if (i) out.append('\n')
          for (const t of line) {
            const span = document.createElement('span')
            span.textContent = t.content
            for (const [k, v] of Object.entries(t.htmlStyle ?? {})) span.style.setProperty(k, v)
            out.append(span)
          }
        })
        code.replaceChildren(out)
        code.classList.add('painted')
      })
      .catch(() => {}) // sin colores se lee igual
  }
}
