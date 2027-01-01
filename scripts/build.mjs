import { cpSync, rmSync } from 'node:fs'
import { build } from 'esbuild'

rmSync('dist', { recursive: true, force: true })
const options = {
  bundle: true,
  minify: true,
  logLevel: 'warning',
  target: ['safari16.4'],
  outdir: 'dist',
  loader: { '.ttf': 'file' },
  define: { 'process.env.NODE_ENV': '"production"' },
}
await Promise.all([
  // En partes, para cargar la gramática de cada lenguaje recién cuando hace falta.
  build({
    ...options,
    entryPoints: { app: 'src/renderer/app.tsx' },
    format: 'esm',
    splitting: true,
    chunkNames: 'chunks/[name]-[hash]',
  }),
  build({ ...options, entryPoints: { 'editor.worker': 'src/renderer/worker.ts' }, format: 'iife' }),
])
cpSync('src/renderer/index.html', 'dist/index.html')
cpSync('node_modules/mermaid/dist/mermaid.min.js', 'dist/mermaid.js') // se carga recién cuando aparece un diagrama
