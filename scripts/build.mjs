import { cpSync, rmSync } from 'node:fs'
import { build } from 'esbuild'

rmSync('dist', { recursive: true, force: true })
await build({
  bundle: true,
  minify: true,
  logLevel: 'warning',
  target: ['safari16.4'],
  format: 'iife',
  outdir: 'dist',
  entryPoints: { app: 'src/renderer/app.tsx', 'editor.worker': 'src/renderer/worker.ts' },
  loader: { '.ttf': 'file' },
  define: { 'process.env.NODE_ENV': '"production"' },
})
cpSync('src/renderer/index.html', 'dist/index.html')
cpSync('node_modules/mermaid/dist/mermaid.min.js', 'dist/mermaid.js') // se carga recién cuando aparece un diagrama
