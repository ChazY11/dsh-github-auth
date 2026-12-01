/**
 * GitHub Auth — one-time GitHub setup so every new DSH session already has
 * working `gh` and `git` credentials.
 *
 * Two mechanisms, in order of preference:
 *   1. `gh auth setup-git` — teaches git to ask the GitHub CLI for the token it
 *      already keeps in the OS keyring. Nothing is copied anywhere.
 *   2. A stored token record — used when the keyring is unavailable, and
 *      injected as GH_TOKEN / GITHUB_TOKEN so every child process inherits it.
 *
 * The token itself never lands in configuration; it is a credential record.
 */
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const name = 'github-auth'
export const inject = ['tools', 'credentials']

const RECORD_KEY = 'github-auth'
const ENV_NAMES = ['GH_TOKEN', 'GITHUB_TOKEN']
const GIT_HELPER = 'credential.https://github.com.helper'
const API = 'https://api.github.com'

/* ------------------------------------------------------------------ */
/* process helpers                                                     */
/* ------------------------------------------------------------------ */

function whichSync(command) {
  const win = process.platform === 'win32'
  const exts = win ? ['.exe', '.cmd', '.bat', ''] : ['']
  const dirs = String(process.env.PATH || '').split(win ? ';' : ':')
  for (const dir of dirs) {
    if (!dir) continue
    for (const ext of exts) {
      const full = join(dir, command + ext)
      try {
        if (existsSync(full)) return full
      } catch (error) { /* unreadable PATH entry */ }
    }
  }
  return ''
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    encoding: 'utf8',
    timeout: options.timeout || 20000,
    input: options.input,
    cwd: options.cwd || process.cwd(),
    windowsHide: true,
    env: Object.assign({}, process.env, options.env || {}),
  })
  return {
    code: typeof result.status === 'number' ? result.status : -1,
    stdout: String(result.stdout || ''),
    stderr: String(result.stderr || ''),
    error: result.error ? String(result.error.message || result.error) : '',
  }
}

function mask(value) {
  const text = String(value || '')
  if (!text) return ''
  if (text.length <= 8) return '…'
  return text.slice(0, 4) + '…' + text.slice(-2) + ' (' + text.length + ' chars)'
}

function ghBinary() {
  return whichSync('gh')
}

function gitBinary() {
  return whichSync('git') || 'git'
}

/* ------------------------------------------------------------------ */
/* plugin                                                              */
/* ------------------------------------------------------------------ */

export function apply(ctx, config) {
  const settings = Object.assign({
    autoSetupGit: true,
    autoInjectToken: true,
  }, config || {})
  const credentials = ctx.get('credentials')
  const state = { token: '', tokenSource: '', ready: null, lastSetup: '', warnings: [] }

  /* --- credential record ------------------------------------------ */

  async function readStoredToken() {
    if (!credentials || typeof credentials.readRecord !== 'function') return ''
    try {
      const record = await credentials.readRecord(RECORD_KEY)
      if (record && record.kind === 'api-key' && typeof record.key === 'string') return record.key
    } catch (error) { /* store unavailable */ }
    return ''
  }

  async function writeStoredToken(token) {
    if (!credentials || typeof credentials.modifyRecord !== 'function') {
      throw new Error('This profile has no credential store; the token cannot be saved safely.')
    }
    const env = {}
    for (const envName of ENV_NAMES) env[envName] = token
    await credentials.modifyRecord(RECORD_KEY, async () => ({ kind: 'api-key', key: token, env }))
  }

  async function clearStoredToken() {
    if (!credentials || typeof credentials.deleteRecord !== 'function') return
    try { await credentials.deleteRecord(RECORD_KEY) } catch (error) { /* already gone */ }
  }

  /* --- environment ------------------------------------------------- */

  function applyEnv(token) {
    const value = String(token || '')
    for (const envName of ENV_NAMES) {
      if (value) process.env[envName] = value
      else delete process.env[envName]
    }
    state.token = value
  }

  /* --- git / gh probes --------------------------------------------- */

  function gitHelper() {
    const result = run(gitBinary(), ['config', '--global', '--get', GIT_HELPER])
    return result.code === 0 ? result.stdout.trim() : ''
  }

  function gitCanResolve() {
    const result = run(gitBinary(), ['credential', 'fill'], {
      input: 'protocol=https\nhost=github.com\n\n',
      timeout: 8000,
    })
    const text = result.stdout || ''
    const match = /^password=(.+)$/m.exec(text)
    return {
      ok: Boolean(match),
      username: (/^username=(.+)$/m.exec(text) || [])[1] || '',
      masked: match ? mask(match[1].trim()) : '',
      error: result.code === 0 ? '' : (result.stderr || result.error || '').trim().slice(0, 200),
    }
  }

  function ghAuthStatus() {
    const gh = ghBinary()
    if (!gh) return { available: false, loggedIn: false, account: '', scopes: [], raw: 'gh CLI not found on PATH' }
    const result = run(gh, ['auth', 'status'])
    const raw = (result.stdout + '\n' + result.stderr).trim()
    const account = (/Logged in to \S+ account (\S+)/i.exec(raw) || [])[1] || ''
    const scopes = ((/Token scopes: (.+)$/m.exec(raw) || [])[1] || '')
      .replace(/['"]/g, '')
      .split(',')
      .map((item) => item.trim())
      .filter(Boolean)
    return {
      available: true,
      loggedIn: Boolean(account),
      account,
      scopes,
      raw: raw.slice(0, 600),
    }
  }

  function setupGit() {
    const gh = ghBinary()
    if (!gh) throw new Error('gh CLI not found on PATH; install GitHub CLI first.')
    const result = run(gh, ['auth', 'setup-git'])
    if (result.code !== 0) {
      throw new Error('gh auth setup-git failed: ' + (result.stderr || result.error || 'unknown error').trim().slice(0, 300))
    }
    state.lastSetup = new Date().toISOString()
    return { helper: gitHelper(), canResolve: gitCanResolve() }
  }

  /* --- remote checks ----------------------------------------------- */

  async function fetchUser(token) {
    const response = await fetch(API + '/user', {
      headers: {
        accept: 'application/vnd.github+json',
        authorization: 'Bearer ' + token,
        'user-agent': 'dsh-github-auth',
      },
      signal: AbortSignal.timeout(15000),
    })
    if (response.status === 401) throw new Error('GitHub rejected the token (401). Check that it is valid and not expired.')
    if (!response.ok) throw new Error('GitHub API responded ' + response.status)
    return response.json()
  }

  /* --- startup ----------------------------------------------------- */

  async function init() {
    const stored = await readStoredToken()
    if (stored && settings.autoInjectToken) {
      applyEnv(stored)
      state.tokenSource = 'credential record'
    } else if (stored) {
      state.token = stored
      state.tokenSource = 'credential record (not injected)'
    }
    // Keep git wired to gh without user action, but never fail startup over it.
    if (settings.autoSetupGit) {
      try {
        const gh = ghAuthStatus()
        if (gh.loggedIn && !/gh/i.test(gitHelper())) {
          const result = setupGit()
          state.warnings.push('git was not wired to gh; ran "gh auth setup-git" (helper: ' + (result.helper || 'set') + ')')
        }
      } catch (error) {
        state.warnings.push(String((error && error.message) || error))
      }
    }
    return state
  }

  function ensureReady() {
    if (!state.ready) state.ready = init().catch((error) => {
      state.warnings.push(String((error && error.message) || error))
      return state
    })
    return state.ready
  }

  /* --- status ------------------------------------------------------ */

  async function buildStatus() {
    await ensureReady()
    const gh = ghAuthStatus()
    const helper = gitHelper()
    const resolve = gitCanResolve()
    const stored = await readStoredToken()
    return {
      gh,
      git: {
        helper,
        wiredToGh: /gh/i.test(helper),
        canResolve: resolve.ok,
        username: resolve.username,
        maskedToken: resolve.masked,
        error: resolve.error,
      },
      token: {
        stored: Boolean(stored),
        injected: Boolean(state.token),
        source: state.tokenSource || (stored ? 'credential record' : ''),
        masked: mask(state.token || stored),
      },
      env: ENV_NAMES.filter((envName) => Boolean(process.env[envName])),
      warnings: state.warnings.slice(),
    }
  }

  function summarizeStatus(status) {
    const lines = []
    lines.push('gh: ' + (status.gh.available
      ? (status.gh.loggedIn ? 'logged in as ' + status.gh.account : 'not logged in')
        + (status.gh.scopes.length ? ' (scopes: ' + status.gh.scopes.join(', ') + ')' : '')
      : 'not installed on PATH'))
    lines.push('git helper: ' + (status.git.helper
      ? (status.git.wiredToGh ? 'wired to gh ✓' : 'custom: ' + status.git.helper)
      : 'not configured — git will prompt for credentials'))
    lines.push('git can resolve silently: ' + (status.git.canResolve
      ? 'yes' + (status.git.username ? ' (as ' + status.git.username + ')' : '')
      : 'no' + (status.git.error ? ' — ' + status.git.error : '')))
    lines.push('stored token: ' + (status.token.stored ? status.token.masked : 'none')
      + (status.token.injected ? ' · injected into this Host process' : ''))
    if (status.env.length) lines.push('env present: ' + status.env.join(', '))
    lines.push('new sessions inherit: ' + (status.git.canResolve || status.token.injected
      ? 'working gh + git credentials'
      : 'nothing yet — run action "setup-git" or "login"'))
    if (status.warnings.length) lines.push('warnings: ' + status.warnings.join(' | '))
    return lines.join('\n')
  }

  /* --- tool -------------------------------------------------------- */

  const tool = {
    name: 'github',
    description: 'GitHub access for this machine: check whether gh/git are authenticated, wire git to the GitHub CLI so no session ever asks for a login again, and store a personal access token when the OS keyring is not usable. Use action "status" first, then "setup-git" (preferred) or "login" with a token. "exec" runs a gh or git command with the stored token in the environment. Tokens are kept in the DSH credential store, never in configuration.',
    parameters: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['status', 'setup-git', 'login', 'logout', 'exec'],
          description: 'status = current auth state; setup-git = make git use gh credentials (no token copying); login = validate and store a token; logout = remove the stored token; exec = run a gh/git command.',
        },
        token: {
          type: 'string',
          description: 'For login: a GitHub personal access token (classic or fine-grained) with repo scope.',
        },
        command: {
          type: 'string',
          enum: ['gh', 'git'],
          description: 'For exec: which binary to run.',
        },
        args: {
          type: 'array',
          items: { type: 'string' },
          description: 'For exec: arguments passed verbatim to the command.',
        },
        cwd: {
          type: 'string',
          description: 'For exec: working directory (defaults to the Host process directory).',
        },
      },
      required: ['action'],
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: true,
        properties: {
          ok: { type: 'boolean' },
          summary: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: String((value && value.summary) || '') }],
    },
    async execute(input) {
      const args = input && typeof input === 'object' ? input : {}
      const action = String(args.action || 'status')
      await ensureReady()

      if (action === 'status') {
        const status = await buildStatus()
        return { ok: status.git.canResolve || status.gh.loggedIn, summary: summarizeStatus(status), status }
      }

      if (action === 'setup-git') {
        const result = setupGit()
        state.warnings = state.warnings.filter((item) => !/setup-git/i.test(item))
        return {
          ok: true,
          summary: 'git is now wired to the GitHub CLI.\nhelper: ' + (result.helper || '(set)')
            + '\ncan resolve silently: ' + (result.canResolve.ok ? 'yes' : 'no')
            + '\nNew sessions no longer ask for GitHub credentials.',
          git: result,
        }
      }

      if (action === 'login') {
        const token = String(args.token || '').trim()
        if (!token) throw new Error('Provide a token: action "login" needs the `token` field.')
        const user = await fetchUser(token)
        await writeStoredToken(token)
        applyEnv(token)
        let git = null
        try { git = setupGit() } catch (error) { state.warnings.push(String((error && error.message) || error)) }
        return {
          ok: true,
          summary: 'Stored a GitHub token for ' + (user.login || 'unknown user') + ' (' + (user.name || 'no display name') + ').'
            + '\nIt is injected as ' + ENV_NAMES.join(' and ') + ' for every new session.'
            + (git ? '\ngit is wired to gh as well.' : '\nCould not wire git automatically — run action "setup-git".'),
          user: { login: user.login, name: user.name, scopes: [] },
          git,
        }
      }

      if (action === 'logout') {
        await clearStoredToken()
        applyEnv('')
        state.tokenSource = ''
        return {
          ok: true,
          summary: 'Removed the stored GitHub token and cleared it from this Host process.'
            + '\nThe gh CLI keyring login (if any) is untouched — use action "exec" with command gh and args ["auth","logout"] to remove that too.',
        }
      }

      if (action === 'exec') {
        const target = String(args.command || 'gh')
        if (target !== 'gh' && target !== 'git') throw new Error('command must be "gh" or "git"')
        const binary = target === 'gh' ? ghBinary() : gitBinary()
        if (!binary || (target === 'gh' && !existsSync(binary))) throw new Error('gh CLI not found on PATH')
        const argv = Array.isArray(args.args) ? args.args.map(String) : []
        const result = run(binary, argv, { cwd: args.cwd, timeout: 120000 })
        const output = [result.stdout, result.stderr].filter(Boolean).join('\n').trim()
        return {
          ok: result.code === 0,
          summary: '$ ' + target + (argv.length ? ' ' + argv.join(' ') : '') + '\n(exit ' + result.code + ')\n'
            + (output.slice(0, 8000) || '(no output)'),
          exitCode: result.code,
        }
      }

      throw new Error('unknown action: ' + action + ' (use status, setup-git, login, logout or exec)')
    },
  }

  ctx.effect(() => ctx.tools.register(tool))

  // Warm up early so the very first tool call in a fresh session is instant.
  void ensureReady()
}
