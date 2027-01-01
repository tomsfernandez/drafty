// Abre la app contra un GitHub de mentira, sin token ni red.
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { demo, localRepo, seed } from '../test/demo-data.mjs'
import { startFakeGitHub } from '../test/fake-github.mjs'

const home = resolve('.demo')
rmSync(home, { recursive: true, force: true })
const gh = await startFakeGitHub(demo)
seed(gh)
const { repo } = localRepo(`${home}/code`, gh)
mkdirSync(home, { recursive: true })
// Un "agente" que contesta siempre lo mismo, para probar el flujo sin gastar tokens.
writeFileSync(
  `${home}/agente.mjs`,
  `await new Promise(r => setTimeout(r, 4000))
console.log(JSON.stringify({ summary: 'The retry can charge a customer twice.', comments: [
  { file: 'src/payments/service.ts', line: 15, body: '\`randomUUID()\` runs inside the retry callback, so every attempt gets a **new** idempotency key and the gateway can charge twice. Create the key once, before \`withRetry\`.' },
  { file: 'src/payments/retry.ts', line: 9, body: 'Without jitter, clients that failed together retry together.\\n\\n\`\`\`diff mermaid\\n flowchart LR\\n   API --> Service\\n-  Service --> Gateway\\n+  Service --> Retry\\n+  Retry -->|with jitter| Gateway\\n   Service --> Audit\\n\`\`\`' }] }))
`,
)
writeFileSync(
  `${home}/settings.json`,
  JSON.stringify({
    checkouts: { 'acme/shop': repo },
    context: { 'acme/shop': ['docs/payments.md'] },
    reviewers: [{ name: 'demo', command: `node '${home}/agente.mjs'` }],
  }),
)
console.log(
  `Demo lista. Para hacer de agente, en otra terminal:\n\n  DRAFTY_HOME='${home}' src-tauri/target/debug/drafty list --pr acme/shop#7\n`,
)
const env = { ...process.env, DRAFTY_HOME: home, DRAFTY_API: gh.url, DRAFTY_TOKEN: 'demo' }
if (process.argv.includes('--server'))
  console.log(JSON.stringify(Object.fromEntries(['DRAFTY_HOME', 'DRAFTY_API', 'DRAFTY_TOKEN'].map(k => [k, env[k]]))))
else spawn('npx', ['tauri', 'dev', '--no-watch'], { stdio: 'inherit', env }).on('exit', () => process.exit())
