// El GitHub de mentira como proceso aparte, para los tests en Rust.
// POST /_js corre código de test sobre él: `gh`, `db` y `files` están a mano.
import { createServer } from 'node:http'
import { startFakeGitHub } from './fake-github.mjs'

const files = JSON.parse(process.argv[2])
const gh = await startFakeGitHub({ files })
const control = createServer(async (req, res) => {
  let code = ''
  for await (const c of req) code += c
  try {
    res.end(JSON.stringify(new Function('gh', 'db', 'files', code)(gh, gh.db, files) ?? null))
  } catch (e) {
    res.statusCode = 500
    res.end(String(e.stack))
  }
})
await new Promise(r => control.listen(0, '127.0.0.1', r))
console.log(JSON.stringify({ api: gh.url, control: `http://127.0.0.1:${control.address().port}` }))
process.stdin.resume().on('end', () => process.exit()) // muere con el test
