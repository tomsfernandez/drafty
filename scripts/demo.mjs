// Abre la app contra un GitHub de mentira, sin token ni red.
import { spawn } from 'node:child_process'
import { mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { resolve } from 'node:path'
import electron from 'electron'
import { demo, localRepo, seed } from '../test/demo-data.mjs'
import { startFakeGitHub } from '../test/fake-github.mjs'

const home = resolve('.demo')
rmSync(home, { recursive: true, force: true })
const gh = await startFakeGitHub(demo)
seed(gh)
const { repo } = localRepo(`${home}/code`, gh)
mkdirSync(home, { recursive: true })
writeFileSync(`${home}/settings.json`, JSON.stringify({ checkouts: { 'acme/shop': repo } }))
console.log(`Demo lista. Abrí el PR en la app y, para hacer de agente, en otra terminal:\n\n  DRAFTY_HOME=${home} ./bin/drafty list --pr acme/shop#7\n`)
spawn(electron, ['.', `--user-data-dir=${home}/app`], { stdio: 'inherit', env: { ...process.env, DRAFTY_HOME: home, DRAFTY_API: gh.url, DRAFTY_TOKEN: 'demo' } }).on('exit', () => process.exit())
