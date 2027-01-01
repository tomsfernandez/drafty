// Lo corre `npm version`: copia el número de package.json al crate, así va todo en el mismo commit.
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'

const { version } = JSON.parse(readFileSync('package.json', 'utf8'))
const files = ['src-tauri/Cargo.toml', 'src-tauri/Cargo.lock']
for (const f of files) {
  const before = readFileSync(f, 'utf8')
  const after = before.replace(/(name = "drafty"\nversion = )"[^"]*"/, `$1"${version}"`)
  if (!after.includes(`name = "drafty"\nversion = "${version}"`)) throw new Error(`No encontré la versión en ${f}`)
  writeFileSync(f, after)
}
execFileSync('git', ['add', ...files])
