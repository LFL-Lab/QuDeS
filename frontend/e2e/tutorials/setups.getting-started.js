// Start-state presets for the Getting started tutorials (content/getting-started.js).
//
//   assistant-not-signed-in  The Assistant panel's backend answered by a mock: Claude Code and the Codex-based agents (ChatGPT, Perplexity, Other
//                            model) installed, Gemini, Grok and Copilot not, nobody signed in, and a new chat ("Chat 1") whose screen stays empty.
//                            Nothing reaches a real agent (it would start with the account of whoever runs the tests).
//   reports-mock             Report Bug / Request Feature answered by a mock: every /api/reports call stays in the
//                            browser, so nothing is queued on this computer or sent to GitHub, and the file and folder
//                            dialogs never open (they answer with a made-up file and a made-up 3 GB results folder).
const SESSION = { id: 'tutorial-chat', tab: '', title: 'Chat 1', state: 'idle', message: null, created: 0, theme: 'dark', claude_id: null, agent: 'claude' }

// The agents the panel offers, as GET /api/assistant/status lists them (backend/services/assistant/agents.py).
const signIn = (label, note) => ({ id: 'subscription', label: `${label} (sign in in the chat)`, note, fields: [] })
const apiKey = (env, note) => ({ id: 'api_key', label: 'API key', note, fields: [{ key: env, label: 'API key', secret: true, required: true, placeholder: '', default: '' }] })
const field = (key, label, { secret = false, required = true, placeholder = '', def = '' } = {}) => ({ key, label, secret, required, placeholder, default: def })
const providerKey = (note, fields) => ({ id: 'api_key', label: 'API key', note, fields })
const AGENT = (id, label, cli, installed, accounts) => ({
  id, label, cli, installed, version: null, needs_node: false, terms: '', home: '', signed_in: {},
  account: { mode: accounts[0].id, missing: accounts[0].fields.filter((f) => f.required).map((f) => f.label), fields: {} },
  accounts,
})
const AGENTS = [
  AGENT('claude', 'Claude', 'Claude Code', true, [signIn('Claude account', 'Claude Pro, Max, Team or Enterprise, or an Anthropic Console account billed by usage.'), apiKey('ANTHROPIC_API_KEY', 'Billed by usage.')]),
  AGENT('chatgpt', 'ChatGPT', 'Codex CLI', true, [signIn('ChatGPT account', 'ChatGPT Plus, Pro, Business, Edu or Enterprise.'), apiKey('OPENAI_API_KEY', 'Billed by usage.')]),
  AGENT('gemini', 'Gemini', 'Gemini CLI', false, [signIn('Google account', 'A personal Google account or a Workspace license.'), apiKey('GEMINI_API_KEY', 'Billed by usage.')]),
  AGENT('grok', 'Grok', 'Grok Build', false, [signIn('xAI account', 'SuperGrok, X Premium+ or a team plan.'), apiKey('XAI_API_KEY', 'Billed by usage.')]),
  AGENT('copilot', 'Copilot', 'GitHub Copilot CLI', false, [signIn('GitHub account', 'Copilot Free, Pro, Pro+, Business or Enterprise.')]),
  AGENT('perplexity', 'Perplexity', 'Codex CLI', true, [providerKey("Perplexity's Agent API, billed by usage.", [field('PERPLEXITY_API_KEY', 'API key', { secret: true, placeholder: 'pplx-...' }), field('MODEL', 'Model', { def: 'perplexity/sonar' })])]),
  AGENT('other', 'Other model', 'Codex CLI', true, [providerKey('Any OpenAI Responses-compatible service.', [field('BASE_URL', 'Base URL', { placeholder: 'https://.../v1' }), field('QUDES_PROVIDER_API_KEY', 'API key', { secret: true, required: false }), field('MODEL', 'Model')])]),
]

// The report mock's made-up attachments (what POST /api/reports/inspect answers for them).
const FILE = { path: 'D:\\chips\\practice_chip.gds', name: 'practice_chip.gds', exists: true, is_dir: false, bytes: 2_310_144, files: 1, large: false, big_children: [] }
const FOLDER = {
  path: 'D:\\chips\\practice_chip.aedtresults', name: 'practice_chip.aedtresults', exists: true, is_dir: true, bytes: 3_420_000_000, files: 1834,
  large: true, big_children: [{ name: 'HFSSDesign1.results', bytes: 3_350_000_000 }],
}

export default {
  async 'reports-mock'(page) {
    const reports = [] // the local queue, newest first
    const sync = { configured: true, repo: 'example/qudes', reason: null }
    await page.route(/\/api\/reports(\/|$|\?)/, async (r) => {
      const req = r.request()
      const path = new URL(req.url()).pathname.replace(/^\/api\/reports/, '')
      const body = req.method() === 'POST' ? req.postDataJSON() || {} : {}
      if (req.method() === 'GET' && path === '') return r.fulfill({ json: { reports, sync } })
      if (path === '/pick-files') return r.fulfill({ json: { paths: [FILE.path] } })
      if (path === '/pick-folder') return r.fulfill({ json: { path: FOLDER.path } })
      if (path === '/inspect') return r.fulfill({ json: { items: (body.paths || []).map((p) => [FILE, FOLDER].find((i) => i.path === p) || { path: p, name: p, exists: false, is_dir: false, bytes: 0, files: 0, large: false, big_children: [] }) } })
      if (path === '/sync') {
        const pending = reports.filter((x) => x.status === 'pending')
        pending.forEach((x) => Object.assign(x, { status: 'synced', issue_url: 'https://github.com/example/qudes/issues/1' }))
        return r.fulfill({ json: { synced: pending.length, pending: 0, error: null } })
      }
      if (req.method() === 'POST' && path === '') {
        const items = (body.items || []).map((i) => [FILE, FOLDER].find((x) => x.path === i.path)).filter(Boolean)
        const rec = {
          id: `r${reports.length + 1}`, kind: body.kind, name: body.name, project: body.project, created: Date.now() / 1000, status: 'pending',
          items: items.length, bytes: items.reduce((n, i) => n + i.bytes, 0), issue_url: null, error: null,
          title: `[${body.kind === 'feature' ? 'Feature' : 'Bug'}] ${String(body.description || '').trim().split('\n')[0].slice(0, 70)}`,
        }
        reports.unshift(rec)
        return r.fulfill({ json: rec })
      }
      return r.fulfill({ status: 404, json: { detail: 'Not mocked' } })
    })
  },
  async 'assistant-not-signed-in'(page) {
    await page.route(/\/api\/assistant\/status/, (r) =>
      r.fulfill({ json: { installed: true, account: null, config_dir: '', mcp_url: 'http://127.0.0.1:8767/mcp', sessions: [], agents: AGENTS } }),
    )
    await page.route(/\/api\/assistant\/sessions(\/|$|\?)/, (r) =>
      r.request().method() === 'POST' ? r.fulfill({ json: { ...SESSION, created: Date.now() / 1000 } }) : r.fulfill({ status: 204, body: '' }),
    )
    // The tab's sessions socket: no chat runs for this tab yet, nothing to reopen.
    await page.routeWebSocket(/\/api\/assistant\/events/, (ws) => {
      ws.send(JSON.stringify({ type: 'sessions', sessions: [], resumable: [], host: 'tutorial' }))
    })
    // A chat's screen: the agent would draw here; the mock stays silent.
    await page.routeWebSocket(/\/api\/assistant\/term\//, () => {})
  },
}
