import { build } from 'esbuild'
import { cpSync, rmSync } from 'node:fs'

rmSync('dist', { recursive: true, force: true })
const common = { bundle: true, logLevel: 'warning', sourcemap: 'linked', target: 'es2023' }
const node = { ...common, platform: 'node', format: 'cjs', external: ['electron'] }
await Promise.all([
  build({ ...node, entryPoints: { main: 'src/main/main.ts', preload: 'src/main/preload.ts', cli: 'src/cli/index.ts' }, outdir: 'dist' }),
  build({ ...node, entryPoints: { core: 'src/core/index.ts' }, outdir: 'dist', format: 'esm', outExtension: { '.js': '.mjs' } }),
  build({
    ...common, platform: 'browser', format: 'iife', minify: true, outdir: 'dist/renderer',
    entryPoints: { app: 'src/renderer/app.tsx', 'editor.worker': 'src/renderer/worker.ts' },
    loader: { '.ttf': 'file' }, define: { 'process.env.NODE_ENV': '"production"' },
  }),
])
cpSync('src/renderer/index.html', 'dist/renderer/index.html')
