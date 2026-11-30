// Client for the Assistant panel's backend (backend/api/assistant.py). It covers the agents' sessions in the sidebar
// (the agents the app can run), their accounts, the bridge socket the open tab keeps for
// the app's tools, and the files given to the agent.

import { currentWorkspace, isSeparate } from '../workspace/workspace.js'

function headers() {
  const result = { 'Content-Type': 'application/json' }
  // A separate browser tab has its own workspace, which the backend reads from this header.
  if (isSeparate()) result['X-QuDeS-Workspace'] = currentWorkspace()
  return result
}

async function call(path, method = 'GET', body, extra = {}) {
  const init = { method, headers: headers() }
  if (body !== undefined) init.body = body
  const response = await fetch(`/api/assistant${path}`, { ...init, ...extra, headers: { ...init.headers, ...extra.headers } })
  if (!response.ok) {
    let detail = response.statusText
    try {
      detail = (await response.json()).detail || detail
    } catch {
      // The error body was not JSON: keep the status text.
    }
    throw new Error(detail)
  }
  if (response.status === 204) return null
  return response.json()
}

function socketBase() {
  const scheme = window.location.protocol === 'https:' ? 'wss' : 'ws'
  return `${scheme}://${window.location.host}/api/assistant`
}

function socketQuery(tab, ws, page) {
  return `tab=${encodeURIComponent(tab)}&workspace=${encodeURIComponent(ws)}&page=${encodeURIComponent(page)}`
}

/**
 * The Assistant backend's endpoints.
 *
 * `start(opts)` opens a new agent session for a tab. `opts.resume` is 'last' (continue the last chat), 'pick'
 * (let the user choose one), an agent's conversation id or null. `eventsUrl` is the socket to where the sessions run (the assistant host or the
 * main backend), which reports this tab's chats and their states. `bridgeUrl` is the socket to the main backend that
 * carries the tool calls running in this tab.
 */
export const assistantApi = {
  status: (tab) => call(`/status?tab=${encodeURIComponent(tab)}`),
  start: (opts) => call('/sessions', 'POST', JSON.stringify(opts)),
  stop: (id) => call(`/sessions/${encodeURIComponent(id)}`, 'DELETE'),
  upload: (file) => call(`/upload?name=${encodeURIComponent(file.name)}`, 'POST', file, {
    headers: { 'Content-Type': 'application/octet-stream' },
  }),
  pickFile: () => call('/pick-file', 'POST'),
  // An agent's account is a mode plus its fields. A secret set to '' removes it, and one left out keeps it.
  setAccount: (agent, mode, fields) => call(`/agents/${encodeURIComponent(agent)}/account`, 'PUT', JSON.stringify({ mode, fields })),
  install: (agent) => call(`/agents/${encodeURIComponent(agent)}/install`, 'POST'),
  eventsUrl: (tab, ws, page) => `${socketBase()}/events?${socketQuery(tab, ws, page)}`,
  bridgeUrl: (tab, ws, page) => `${socketBase()}/bridge?${socketQuery(tab, ws, page)}`,
  termUrl: (id) => `${socketBase()}/term/${encodeURIComponent(id)}`,
}
