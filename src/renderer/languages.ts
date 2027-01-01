import { bundledLanguagesInfo } from 'shiki/langs'

const byName = new Map(
  bundledLanguagesInfo.flatMap(l => [l.id, ...(l.aliases ?? [])].map(a => [a.toLowerCase(), l.id] as const)),
)

/** Extensiones que no son ni el nombre ni un alias de su lenguaje. */
const EXTENSIONS: Record<string, string> = {
  ...of('c', 'h'),
  ...of('cpp', 'cc cxx hpp hh hxx ino ipp tpp cu cuh'),
  ...of('objective-c', 'm'),
  ...of('objective-cpp', 'mm'),
  ...of('csharp', 'csx'),
  ...of('fsharp', 'fsi fsx'),
  ...of('vb', 'vbs bas'),
  ...of('python', 'pyi pyw bzl bazel star'),
  ...of('ruby', 'rake gemspec podspec ru'),
  ...of('php', 'phtml'),
  ...of('perl', 'pl pm'),
  ...of('elixir', 'ex exs'),
  ...of('erlang', 'hrl'),
  ...of('haskell', 'lhs'),
  ...of('ocaml', 'ml mli'),
  ...of('scala', 'sc sbt'),
  ...of('clojure', 'cljs cljc edn'),
  ...of('common-lisp', 'cl lsp'),
  ...of('emacs-lisp', 'el'),
  ...of('scheme', 'scm ss'),
  ...of('racket', 'rkt'),
  ...of('groovy', 'gradle gvy'),
  ...of('pascal', 'pas dpr'),
  ...of('verilog', 'vh'),
  ...of('system-verilog', 'svh'),
  ...of('vhdl', 'vhd'),
  ...of('asm', 's nasm'),
  ...of('matlab', 'mat'),
  ...of('wasm', 'wat wast'),
  ...of('glsl', 'vert frag geom comp'),
  ...of('xml', 'svg xsd wsdl plist pom csproj fsproj vbproj props targets xaml resx storyboard xib iml'),
  ...of('html', 'htm xhtml'),
  ...of('markdown', 'markdown mkd'),
  ...of('mermaid', 'mermaid'),
  ...of('json', 'webmanifest geojson ipynb har avsc'),
  ...of('jsonc', 'code-workspace'),
  ...of('hcl', 'nomad'),
  ...of('ini', 'cfg conf editorconfig'),
  ...of('fish', 'fish'),
  ...of('shellscript', 'ksh bats command'),
  ...of('make', 'mk mak'),
  ...of('diff', 'patch'),
  ...of('sql', 'ddl dml psql pgsql mysql'),
  ...of('apex', 'cls trigger'),
  ...of('dotenv', 'env'),
}
function of(lang: string, extensions: string) {
  return Object.fromEntries(extensions.split(' ').map(e => [e, lang]))
}

const FILES: [RegExp, string][] = [
  [/^(docker|container)file(\..+)?$|\.dockerfile$/, 'docker'],
  [/^(gnu)?makefile(\..+)?$/, 'make'],
  [/^jenkinsfile(\..+)?$/, 'groovy'],
  [/^(gemfile|rakefile|podfile|brewfile|vagrantfile|fastfile|guardfile|capfile)$/, 'ruby'],
  [/^(build|workspace|module)(\.bazel)?$|^(tiltfile|sconstruct|snakefile)$/, 'python'],
  [/^cmakelists\.txt$/, 'cmake'],
  [/^(cargo|poetry|uv)\.lock$|^pipfile$/, 'toml'],
  [/^(package-lock|composer|flake)\.(json|lock)$|^\.(babelrc|prettierrc|eslintrc|swcrc)$/, 'json'],
  [/^(tsconfig|jsconfig)(\..+)?\.json$|^\.vscode$/, 'jsonc'],
  [/^(yarn|pubspec)\.lock$/, 'yaml'],
  [/^\.env(\..+)?$/, 'dotenv'],
  [/^\.(bash|zsh)?(rc|_?profile|env|_aliases)$|^\.(bashrc|zshrc|zshenv|envrc)$|^pkgbuild$/, 'shellscript'],
  [/^\.(gitconfig|npmrc|editorconfig|gitmodules)$/, 'ini'],
  [/^codeowners$/, 'codeowners'],
  [/^go\.(mod|sum|work)$/, 'go'],
  [/^nginx(\..+)?\.conf$/, 'nginx'],
]
const SHEBANG: [RegExp, string][] = [
  [/\b(ba|z|k|da)?sh\b/, 'shellscript'],
  [/\bpython/, 'python'],
  [/\b(node|bun)\b/, 'javascript'],
  [/\b(deno|ts-node|tsx)\b/, 'typescript'],
  [/\bruby\b/, 'ruby'],
  [/\bperl\b/, 'perl'],
  [/\bphp\b/, 'php'],
]

/** El lenguaje de un archivo, por su nombre, su extensión o su primera línea. */
export function languageOf(path: string, text = ''): string {
  const name = path.split('/').at(-1)!.toLowerCase()
  const known = FILES.find(([re]) => re.test(name))
  if (known) return known[1]
  // De la extensión más larga a la más corta: `x.blade.php` antes que `x.php`.
  const parts = name.split('.')
  for (let i = 1; i < parts.length; i++) {
    const ext = parts.slice(i).join('.')
    const lang = EXTENSIONS[ext] ?? byName.get(ext) ?? (ext.startsWith('blade.') ? 'blade' : undefined)
    if (lang) return lang
  }
  const first = text.slice(0, 200).split('\n')[0]
  return (first.startsWith('#!') && SHEBANG.find(([re]) => re.test(first))?.[1]) || 'plaintext'
}

/** El lenguaje de un bloque de código de Markdown. */
export const languageNamed = (name: string) => byName.get(name) ?? EXTENSIONS[name]
