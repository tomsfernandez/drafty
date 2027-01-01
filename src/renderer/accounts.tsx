import { useEffect, useState } from 'react'
import type { AppState } from '../shared/api.ts'
import { DOTCOM } from '../shared/types.ts'
import { api } from './client.ts'
import { errText } from './common.tsx'

const SOURCE = { env: 'DRAFTY_TOKEN', saved: 'token in the system keychain', gh: 'gh session' }
const hostOf = (s: string) =>
  s
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, '')
    .split('/')[0] || DOTCOM

function ConnectForm({ gh, onState, autoFocus }: { gh: boolean; onState: (s: AppState) => void; autoFocus?: boolean }) {
  const [host, setHost] = useState('')
  const [token, setToken] = useState('')
  const [error, setError] = useState('')
  const [busy, setBusy] = useState(false)
  const [pending, setPending] = useState<{ code: string; url: string } | null>(null)
  useEffect(() => () => void api.cancelLogin(), [])
  const browser = async () => {
    setBusy(true)
    setError('')
    try {
      setPending(await api.startLogin(host))
      const s = await api.finishLogin()
      if (s) {
        setHost('')
        onState(s)
      }
    } catch (e) {
      setError(errText(e))
    } finally {
      setBusy(false)
      setPending(null)
    }
  }
  if (pending)
    return (
      <div className="pairing">
        <p>Enter this code on {hostOf(host)}:</p>
        <output>{pending.code}</output>
        <div className="row">
          <button
            autoFocus
            className="primary"
            onClick={() => {
              void api.copy(pending.code)
              void api.openExternal(pending.url).catch(e => setError(errText(e)))
            }}
          >
            Copy code and open browser
          </button>
          <button onClick={() => void api.cancelLogin()}>Cancel</button>
        </div>
        {error && <div className="error">{error}</div>}
        <small>Waiting for you to finish in the browser…</small>
      </div>
    )
  return (
    <form
      onSubmit={e => {
        e.preventDefault()
        setBusy(true)
        setError('')
        api
          .login(host, token)
          .then(
            s => {
              setToken('')
              setHost('')
              onState(s)
            },
            x => setError(errText(x)),
          )
          .finally(() => setBusy(false))
      }}
    >
      <label className="field">
        Server
        <input
          autoFocus={autoFocus}
          placeholder={`${DOTCOM}, or github.mycompany.com`}
          value={host}
          onChange={e => setHost(e.target.value)}
        />
      </label>
      {gh ? (
        <div className="row">
          <button type="button" className="primary" disabled={busy} onClick={() => void browser()}>
            {busy ? 'Connecting…' : 'Sign in with browser'}
          </button>
        </div>
      ) : (
        <p className="dim">
          To sign in with your browser, install the{' '}
          <button type="button" className="link" onClick={() => void api.openExternal('https://cli.github.com')}>
            GitHub CLI
          </button>{' '}
          and reopen Drafty. Or paste a token:
        </p>
      )}
      <details open={!gh}>
        <summary>Use a token</summary>
        <label className="field">
          Token with <code>repo</code> and <code>read:org</code> scopes
          <input
            type="password"
            placeholder="ghp_… or github_pat_…"
            value={token}
            onChange={e => setToken(e.target.value)}
          />
        </label>
        <div className="row">
          <button disabled={busy || !token.trim()}>Connect</button>
          <button
            type="button"
            className="link"
            onClick={() =>
              void api
                .openExternal(`https://${hostOf(host)}/settings/tokens/new?description=Drafty&scopes=repo,read:org`)
                .catch(e => setError(errText(e)))
            }
          >
            Create one on {hostOf(host)}
          </button>
        </div>
      </details>
      {error && (
        <div className="error" role="alert">
          {error}
        </div>
      )}
    </form>
  )
}

export function Accounts({ state, onState }: { state: AppState; onState: (s: AppState) => void }) {
  const known = state.accounts.filter(a => a.source || a.host)
  return (
    <>
      {known.map(a => (
        <div className="line" key={a.host ?? ''}>
          <span>
            <b>{a.viewer ?? 'Not connected'}</b> · {a.host ?? DOTCOM}
            <small className={a.error ? 'error' : ''}>{a.error ?? (a.source && SOURCE[a.source])}</small>
          </span>
          {(a.source === 'saved' || state.settings.hosts.includes(a.host ?? '')) && (
            <button className="link end" onClick={() => void api.logout(a.host ?? null).then(onState)}>
              Remove
            </button>
          )}
        </div>
      ))}
      <fieldset>
        <legend>Connect an account</legend>
        <ConnectForm gh={state.gh} onState={onState} />
      </fieldset>
    </>
  )
}

export function Login({ state, onState }: { state: AppState; onState: (s: AppState) => void }) {
  return (
    <div className="login">
      <div className="drag" data-tauri-drag-region />
      <div>
        <h1>Drafty</h1>
        <p>Connect to github.com or to your company's GitHub Enterprise.</p>
        {state.accounts
          .filter(a => a.error)
          .map(a => (
            <div className="error" key={a.host ?? ''}>
              {a.host ?? DOTCOM}: {a.error}
            </div>
          ))}
        <ConnectForm autoFocus gh={state.gh} onState={onState} />
      </div>
    </div>
  )
}
