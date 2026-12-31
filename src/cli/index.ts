import { readFileSync } from 'node:fs'
import { parseArgs } from 'node:util'
import { listThreads, resolvePr, waitForPending, type AgentThread } from '../core/agent.ts'
import { cleanAgentName, Store } from '../core/store.ts'
import { prKey } from '../core/types.ts'
import { runMcp } from './mcp.ts'

const HELP = `cotejo: comentarios de review para coding agents. Todo local, sin llamar a GitHub.

  cotejo list [--open|--all]              threads que esperan respuesta (o abiertos, o todos)
  cotejo show <thread>                    un thread con su código
  cotejo reply <thread> <texto|->         responde ("-" lee de stdin)
  cotejo resolve <thread>                 marca como resuelto
  cotejo comment <archivo>:<línea> <texto>  propone un comentario nuevo (queda como draft para la persona)
  cotejo wait [--timeout 600]             espera hasta que haya comentarios sin responder
  cotejo prs                              PRs sincronizados
  cotejo mcp                              servidor MCP por stdio

  --pr owner/repo#n   por defecto, el PR del branch actual
  --as <nombre>       nombre del agente (o COTEJO_AGENT)
  --json              salida JSON`

function print(t: AgentThread) {
  const flags = [t.awaiting_reply && 'PENDIENTE', t.resolved && 'resuelto', t.outdated && 'outdated', t.visibility !== 'github' && t.visibility].filter(Boolean).join(', ')
  console.log(`\n${t.thread}  ${t.file}:${t.line ?? '?'}${t.side === 'old' ? ' (versión vieja)' : ''}${flags ? `  [${flags}]` : ''}`)
  if (t.code) console.log(t.code)
  for (const c of t.comments) console.log(`  ${c.from} (${{ reviewer: 'revisor', agent: 'agente', third_party: 'tercero' }[c.role]}): ${c.body.replace(/\n/g, '\n    ')}`)
}

async function main() {
  const { values: v, positionals: [cmd, ...args] } = parseArgs({
    allowPositionals: true,
    options: {
      pr: { type: 'string' }, as: { type: 'string' }, json: { type: 'boolean' }, open: { type: 'boolean' }, all: { type: 'boolean' },
      timeout: { type: 'string', default: '600' }, help: { type: 'boolean', short: 'h' },
    },
  })
  if (!cmd || v.help) return void console.log(HELP)
  const store = new Store()
  if (cmd === 'mcp') return runMcp(store)
  if (cmd === 'prs') {
    const prs = store.listPrs()
    return void console.log(v.json ? JSON.stringify(prs.map(p => ({ pr: prKey(p), title: p.title, branch: p.headRef, state: p.state }))) : prs.map(p => `${prKey(p)}  ${p.headRef}  ${p.title}`).join('\n'))
  }
  const pr = resolvePr(store, process.cwd(), v.pr)
  const author = { kind: 'agent' as const, name: cleanAgentName(v.as ?? process.env.COTEJO_AGENT ?? 'agent') }
  const out = (threads: AgentThread[], empty: string) => {
    if (v.json) console.log(JSON.stringify(threads, null, 2))
    else if (!threads.length) console.log(empty)
    else { console.log(prKey(pr)); threads.forEach(print) }
  }
  const text = (s: string | undefined) => {
    const body = (s === '-' ? readFileSync(0, 'utf8') : s ?? '').trim()
    if (!body) throw new Error('Falta el texto')
    return body
  }
  switch (cmd) {
    case 'list': return out(listThreads(store, pr, v.all ? 'all' : v.open ? 'open' : 'pending'), 'Nada pendiente.')
    case 'show': {
      const t = listThreads(store, pr, 'all').filter(t => t.thread === args[0])
      if (!t.length) throw new Error(`No existe el thread ${args[0]}`)
      return out(t, '')
    }
    case 'wait': return out(await waitForPending(store, pr, Number(v.timeout) * 1000), 'Timeout sin comentarios nuevos.')
    case 'reply': {
      const c = store.reply(pr, args[0], text(args[1]), author)
      return void console.log({ queued: 'Guardado. La app lo publica en GitHub.', held: 'Guardado. Espera el OK del revisor.', local: 'Guardado (thread local).' }[c.sync as string])
    }
    case 'resolve': store.resolve(pr, args[0], true, author); return void console.log('Listo.')
    case 'comment': {
      const m = args[0]?.match(/^(.+):(\d+)$/)
      if (!m) throw new Error('Formato: cotejo comment src/archivo.ts:42 "texto"')
      if (!store.snapshot(pr)!.files.some(f => f.path === m[1])) throw new Error(`${m[1]} no cambia en este PR`)
      return void console.log(store.addThread(pr, { path: m[1], side: 'RIGHT', line: Number(m[2]), body: text(args[1]), mode: 'draft' }, author))
    }
    default: throw new Error(`Comando desconocido: ${cmd}\n\n${HELP}`)
  }
}
main().catch(e => { console.error(e instanceof Error ? e.message : e); process.exit(1) })
