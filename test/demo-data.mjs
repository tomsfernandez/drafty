import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'

function patch(before, after) {
  const dir = mkdtempSync(join(tmpdir(), 'patch-'))
  writeFileSync(join(dir, 'a'), before)
  writeFileSync(join(dir, 'b'), after)
  let out = ''
  try {
    execFileSync('git', ['diff', '--no-index', 'a', 'b'], { cwd: dir })
  } catch (e) {
    out = e.stdout.toString()
  }
  rmSync(dir, { recursive: true })
  return out.slice(out.indexOf('@@')).trimEnd()
}
const file = (path, before, after) => ({
  path,
  before: before || undefined,
  after: after || undefined,
  status: !before ? 'added' : !after ? 'removed' : 'modified',
  patch: patch(before, after),
})

const helpers = Array.from(
  { length: 14 },
  (_, i) => `  private step${i}(order: Order) {\n    return this.audit.record('step${i}', order.id)\n  }\n`,
).join('\n')
const service = (body, extra = '') => `import { Audit } from '../audit'
import { Gateway } from './gateway'
import type { Order } from './types'

export class PaymentService {
  constructor(
    private readonly gateway: Gateway,
    private readonly audit: Audit,
  ) {}

${body}
${helpers}
  total(order: Order) {
    ${extra || 'return order.items.reduce((sum, item) => sum + item.price, 0)'}
  }
}
`
export const demo = {
  title: 'Reintentar cobros cuando el gateway da timeout',
  headRef: 'feature/payment-retry',
  author: 'ana',
  body: 'El gateway corta cerca del **2%** de los cobros en hora pico.\n\n- Reintenta hasta 3 veces con backoff\n- Manda `idempotencyKey` para no cobrar dos veces\n- `total()` ahora tiene en cuenta la cantidad\n\n```mermaid\nflowchart LR\n  A[charge] --> B{¿timeout?}\n  B -- no --> C[audit]\n  B -- sí --> D[esperar] --> A\n```',
  files: [
    file(
      'src/payments/service.ts',
      service(`  async charge(order: Order) {
    const result = await this.gateway.charge(order.id, this.total(order))
    await this.audit.record('charge', order.id)
    return result
  }
`),
      service(
        `  async charge(order: Order) {
    const result = await withRetry(() =>
      this.gateway.charge(order.id, this.total(order), { idempotencyKey: crypto.randomUUID() }),
    )
    await this.audit.record('charge', order.id)
    return result
  }
`,
        'return order.items.reduce((sum, item) => sum + item.price * item.quantity, 0)',
      ).replace(
        "import { Gateway } from './gateway'",
        "import { Gateway } from './gateway'\nimport { withRetry } from './retry'",
      ),
    ),
    file(
      'src/payments/retry.ts',
      '',
      `const MAX_ATTEMPTS = 3

export async function withRetry<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (error) {
      if (attempt >= MAX_ATTEMPTS) throw error
      await new Promise(resolve => setTimeout(resolve, 100 * 2 ** attempt))
    }
  }
}
`,
    ),
    file('src/payments/legacy.ts', "export const chargeOnce = () => {\n  throw new Error('deprecated')\n}\n", ''),
    file(
      'src/payments/types.ts',
      'export interface Item {\n  price: number\n}\n\nexport interface Order {\n  id: string\n  items: Item[]\n}\n',
      'export interface Item {\n  price: number\n  quantity: number\n}\n\nexport interface Order {\n  id: string\n  items: Item[]\n}\n',
    ),
    file(
      'test/payments/retry.test.ts',
      '',
      "import { withRetry } from '../../src/payments/retry'\n\ntest('reintenta', async () => {\n  let calls = 0\n  await withRetry(async () => {\n    if (++calls < 3) throw new Error('timeout')\n  })\n  expect(calls).toBe(3)\n})\n",
    ),
    file(
      'docs/payments.md',
      '# Cobros\n\n```mermaid\nflowchart LR\n  API --> Gateway\n```\n',
      '# Cobros\n\nUn cobro nunca se hace dos veces: todos los intentos llevan la misma clave.\n\n```mermaid\nflowchart LR\n  API --> Retry --> Gateway\n  Gateway -- timeout --> Retry\n```\n',
    ),
    file(
      'web/Checkout.tsx',
      'export function Checkout({ total }: Props) {\n  return <button>Pay {total}</button>\n}\n',
      // biome-ignore lint/suspicious/noTemplateCurlyInString: es el código del ejemplo
      'export function Checkout({ total, retrying }: Props) {\n  // Mientras reintenta no se puede volver a cobrar.\n  return (\n    <button className="pay" disabled={retrying}>\n      {retrying ? \'Retrying…\' : `Pay ${total}`}\n    </button>\n  )\n}\n',
    ),
    file(
      'config/retry.toml',
      '',
      '# Reintentos de cobro\n[retry]\nmax_attempts = 3\nbase_delay = "100ms"\nretry_on = ["timeout"]\n',
    ),
    file(
      'tools/report.py',
      'def total(orders):\n    return sum(o.price for o in orders)\n',
      'from dataclasses import dataclass\n\n\ndef total(orders: list["Order"]) -> float:\n    """Suma lo cobrado."""\n    return sum(o.price * o.quantity for o in orders)\n',
    ),
  ],
}
export function seed(gh) {
  gh.db.prevFiles = { 'src/payments/retry.ts': demo.files[1].after.replace('100 * 2 ** attempt', '100') }
  gh.db.lastReviewed = gh.db.prevHead
  const t = gh.addThread(
    {
      path: 'src/payments/retry.ts',
      side: 'RIGHT',
      line: 8,
      body: '¿Reintentamos también los errores 4xx? Esos no se arreglan solos.',
    },
    'PRR_0',
    'marcos',
  )
  t.list.push(gh.comment('Buena, lo filtro por tipo de error.', 'PRR_0', 'ana'))
}

/** Clon local del repo de la demo, con un worktree donde un "agente" dejó un arreglo sin commitear. */
export function localRepo(dir, gh) {
  const repo = join(dir, 'shop'),
    agent = join(dir, 'shop-agente')
  const git = (cwd, ...a) =>
    execFileSync('git', ['-c', 'user.name=ana', '-c', 'user.email=ana@example.com', ...a], {
      cwd,
      encoding: 'utf8',
    }).trim()
  const commit = (pick, message) => {
    for (const f of demo.files) {
      const text = pick(f),
        path = join(repo, f.path)
      mkdirSync(dirname(path), { recursive: true })
      if (text === undefined) rmSync(path, { force: true })
      else writeFileSync(path, text)
    }
    git(repo, 'add', '-A')
    git(repo, 'commit', '-qm', message)
    return git(repo, 'rev-parse', 'HEAD')
  }
  mkdirSync(repo, { recursive: true })
  git(repo, 'init', '-q', '-b', 'main')
  git(repo, 'remote', 'add', 'origin', 'git@github.com:acme/shop.git')
  gh.db.base = commit(f => f.before, 'Base')
  git(repo, 'checkout', '-qb', demo.headRef)
  // Lo mismo de a pasos, para recorrerlo commit a commit: `retry.ts` cambia en tres.
  const retry = demo.files[1]
  const first = retry.after.replace(/.*setTimeout.*\n/, '')
  const upTo = (paths, text) => f => (f === retry ? text : paths.test(f.path) ? f.after : f.before)
  const steps = [
    [upTo(/^$/, first), 'Agrega withRetry'],
    [upTo(/^(src|test)/, first), 'Cobra con reintentos y saca el cobro viejo'],
    [f => gh.db.prevFiles[f.path] ?? f.after, 'Espera entre intentos, con su config y su documentación'],
    [f => f.after, 'Backoff exponencial'],
  ]
  gh.db.commits = []
  for (const [pick, message] of steps) {
    const parent = git(repo, 'rev-parse', 'HEAD')
    gh.db.commits.push([commit(pick, message), parent, message])
  }
  gh.db.prevHead = gh.db.commits.at(-2)[0]
  gh.db.head = gh.db.commits.at(-1)[0]
  if (gh.db.lastReviewed) gh.db.lastReviewed = gh.db.prevHead
  git(repo, 'worktree', 'add', '-q', '-b', 'claude/idempotency', agent)
  writeFileSync(
    join(agent, 'src/payments/service.ts'),
    demo.files[0].after
      .replace(
        '    const result = await withRetry',
        '    const idempotencyKey = crypto.randomUUID()\n    const result = await withRetry',
      )
      .replace('{ idempotencyKey: crypto.randomUUID() }', '{ idempotencyKey }'),
  )
  return { repo, agent }
}
