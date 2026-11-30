// The assistant's tools on the clusters.
//
// They run in the browser because the HPC login may live in its own backend process (hpc_server.py), which the dev
// server and the launcher proxy /api/hpc to.
//
// Several clusters can be logged in at once, one login per host (services/hpc.py). Every tool that talks to a cluster
// takes an optional `host`: a logged-in host, named in full or by a unique part ('gpu', 'cluster-b'). Without
// one, the tool uses the HPC page's "Run on" host, else the only cluster logged in to. With several logged in and no
// page host, the tool asks the model to name one. A job's own actions (log, cancel, fetch, rerun) always go to the
// job's host.
//
// What the user approves (a submit, a command, a file transfer) never falls back to the page's host. With several
// clusters logged in, `host` must be named, so the approval shows which cluster it acts on.
//
// Submitting uses what the HPC page keeps in localStorage: the remote folder and the Slurm settings. Those belong to
// the page's "Run on" cluster. On another cluster the partition, account and setup lines come from that cluster's site
// settings instead, and the remote folder comes from its storage places (or the model's remote_base).

import { api, getHpcHost } from '../api/client.js'
import { announce } from './announce.js'

const STORE_KEY = 'qudes.hpc.settings.v1' // written by pages/Hpc.jsx

/** The HPC page's saved settings, or {} when there are none or they cannot be read. */
function saved() {
  try {
    return JSON.parse(localStorage.getItem(STORE_KEY) || '{}')
  } catch {
    return {}
  }
}

const lower = (h) => (h || '').trim().toLowerCase()

/** The Slurm settings the model gave, without the blank ones (so they do not override saved values). */
const overrides = (slurm) => Object.fromEntries(Object.entries(slurm ?? {}).filter(([, v]) => v !== null && v !== undefined && v !== ''))

/** Every login the backend knows ({host, state, user, message, ...}) and the hosts of those connected. */
async function logins() {
  const list = ((await api.hpc.sessions()) || []).filter((s) => s?.host)
  return { list, connected: list.filter((s) => s.state === 'connected').map((s) => s.host) }
}

/**
 * The HPC page's "Run on" host among the connected hosts, picked as the page picks it (pages/Hpc.jsx runHost).
 *
 * @param {string[]} connected The connected hosts.
 * @returns {string} The host, or '' when the page has none among them.
 */
export function pageHost(connected) {
  const settings = saved()
  const chosen = getHpcHost()
  const chosenHost = connected.find((h) => lower(h) === lower(chosen))
  if (chosenHost) return chosenHost
  const runHost = connected.find((h) => connected.length > 1 && lower(h) === lower(settings.run_host))
  if (runHost) return runHost
  const savedHost = connected.find((h) => lower(h) === lower(settings.host))
  if (savedHost) return savedHost
  if (connected.length === 1) return connected[0]
  return ''
}

/**
 * The logged-in host a call is for.
 *
 * @param {string} [host] A host name or a unique part of one.
 * @param {{strict?: boolean}} [options] With `strict`, a host must be named when several are logged in (a submit),
 *   rather than taken from the HPC page.
 * @returns {Promise<string>} The full host name.
 * @throws {Error} When no cluster is logged in, the name matches none or several, or a host must be named.
 */
export async function resolveHost(host, { strict = false } = {}) {
  const { list, connected } = await logins()
  const names = connected.join(', ')
  if (!connected.length) {
    const tried = list.map((s) => `${s.host} (${s.state}${s.message ? `: ${s.message}` : ''})`).join(', ')
    throw new Error(`Not logged in to any cluster${tried ? ` (known logins: ${tried})` : ''}. Ask the user to log in on the HPC page (never ask for their password).`)
  }
  if (host) {
    const want = lower(host)
    const exact = connected.find((h) => lower(h) === want)
    if (exact) return exact
    const partial = connected.filter((h) => lower(h).includes(want))
    if (partial.length === 1) return partial[0]
    if (partial.length > 1) throw new Error(`"${host}" matches several logged-in clusters (${partial.join(', ')}): name one in full.`)
    throw new Error(`Not logged in to "${host}". Logged in: ${names}. Ask the user to log in to it on the HPC page if it is needed.`)
  }
  if (connected.length === 1) return connected[0]
  const page = pageHost(connected)
  if (page && !strict) return page
  throw new Error(`Several clusters are logged in (${names}): say which one with host.`)
}

/** A cluster's site settings (site.json), or null when the backend has none for it. */
async function siteOf(host) {
  try {
    return await api.hpc.config(host)
  } catch {
    return null
  }
}

/** One login as hpc_status lists it: its state, its site settings and, when connected, the user's accounts. */
async function describeLogin(login) {
  const connected = login.state === 'connected'
  const described = {
    host: login.host, user: login.user, state: login.state, logged_in: connected, ...(login.message ? { message: login.message } : {}),
  }
  const site = await siteOf(login.host)
  if (site) {
    described.site = {
      name: site.name, partitions: site.partitions, default_partition: site.default_partition, jobs: site.jobs,
      resources: site.resources, palace: site.palace,
    }
  }
  if (connected) {
    try {
      described.user_info = await api.hpc.userInfo(login.host)
    } catch (e) {
      described.user_info_error = e.message
    }
  }
  return described
}

/**
 * The hpc_status tool: every login, the page's host, the clusters the site knows and the HPC page's saved settings.
 *
 * @returns {Promise<object>} What goes back to the model.
 */
export async function hpcStatus() {
  const { list, connected } = await logins()
  const page = pageHost(connected)
  const settings = saved()
  const clusters = await Promise.all(list.map(describeLogin))
  const site = await siteOf('')
  const known = (site?.clusters || []).filter((c) => !list.some((l) => lower(l.host) === lower(c.host)))
  return {
    logged_in: connected,
    page_host: page || null,
    note: connected.length > 1
      ? 'Several clusters are logged in: pass host to hpc_queue, hpc_submit, hpc_run, palace_submit (a submit needs it). Job actions go to the job\'s own host.'
      : undefined,
    clusters,
    ...(known.length ? { other_site_clusters: known } : {}),
    saved_settings: {
      for_host: page || settings.run_host || settings.host || null,
      storage: settings.storage,
      subfolder: settings.subfolder,
      remote_base: settings.remote_base,
      auto_fetch: settings.auto_fetch,
      slurm: settings.slurm,
      palace: settings.palace,
    },
  }
}

/** The hpc_queue tool: the queue of a partition on a cluster. */
export async function hpcQueue({ partition, cpus, host }) {
  const resolved = await resolveHost(host)
  return { host: resolved, ...(await api.hpc.queue(partition, cpus, resolved)) }
}

/** The hpc_jobs tool: the tracked jobs of every cluster, or of the clusters whose host contains `host`. */
export async function hpcJobs({ host } = {}) {
  // Fail early when no cluster is logged in. Several logged in is fine here: jobs come from all of them.
  await resolveHost(undefined).catch((e) => {
    if (!/Several clusters/.test(e.message)) throw e
  })
  const jobs = await api.hpc.jobs(true)
  return jobs.filter((j) => !host || lower(j.host).includes(lower(host))).map(({ log: _log, ...j }) => j)
}

/** The hpc_job_log tool: the last `lines` of a job's log. */
export async function hpcJobLog({ job_id, lines }) {
  return api.hpc.log(job_id, lines)
}

/** The remote folder for a job on `host`: the model's remote_base, else the HPC page's storage place there. */
async function remoteFolder(host, remote_base) {
  if (remote_base) return { remoteBase: remote_base }
  const settings = saved()
  const user = await api.hpc.userInfo(host).catch(() => null)
  const places = user?.storage || []
  const place = places.find((x) => x.name === settings.storage)
  const subfolder = (settings.subfolder || '').replace(/^\/+|\/+$/g, '')
  if (place) return { remoteBase: `${place.path}${subfolder ? `/${subfolder}` : ''}`, user }
  if (!places.length && settings.remote_base) return { remoteBase: settings.remote_base, user }
  return {
    error: `No remote folder for ${host}: the HPC page's choice (${settings.storage || 'none'}) is not one of its storage places. Pass remote_base (one of: ${places.map((p) => p.path).join(', ') || 'a cluster path'}) or ask the user to pick one on the HPC page.`,
  }
}

/**
 * The Slurm settings for a job on `host`.
 *
 * On the HPC page's own cluster they are the page's. On another cluster, the partition, setup lines and account fall
 * back to that cluster's defaults where the page's do not fit it, and `notes` says which.
 */
async function slurmFor(host, slurm, user) {
  const settings = saved()
  const base = { ...(settings.slurm || {}) }
  const notes = []
  if (lower(host) === lower(pageHost((await logins()).connected))) {
    return { slurm: { ...base, ...overrides(slurm) }, site: null, notes }
  }
  const site = await siteOf(host)
  const partitions = (site?.partitions || []).map((p) => p.name)
  if (partitions.length && !partitions.includes(base.partition)) {
    base.partition = site.default_partition
    notes.push(`partition ${site.default_partition} (the HPC page's is for another cluster)`)
  }
  if (site?.default_setup) base.setup = site.default_setup
  const accounts = user?.accounts || []
  if (base.account && accounts.length && !accounts.includes(base.account)) {
    base.account = user.default_account || ''
    notes.push(`account ${base.account || '(default)'}`)
  }
  return { slurm: { ...base, ...overrides(slurm) }, site, notes }
}

/** The hpc_submit tool: submit an AEDT project to a named cluster. */
export async function hpcSubmit({ aedt_path, slurm, host, remote_base }) {
  const resolved = await resolveHost(host, { strict: true })
  const folder = await remoteFolder(resolved, remote_base)
  if (folder.error) return { ok: false, error: folder.error }
  const { slurm: options, notes } = await slurmFor(resolved, slurm, folder.user)
  const request = { aedt_path, remote_base: folder.remoteBase, slurm: options, auto_fetch: !!saved().auto_fetch }
  const job = await api.hpc.submit(request, resolved)
  announce('hpc-jobs')
  return { ok: true, host: resolved, remote_base: folder.remoteBase, ...(notes.length ? { used_cluster_defaults: notes } : {}), job }
}

/** The last folder name of a path, with either separator. */
function folderName(dir) {
  return dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop()
}

/** The palace_submit tool: send a Palace bundle folder to a named cluster. */
export async function palaceSubmit({ bundle_dir, slurm, host, remote_base, device, mesh_only }) {
  const resolved = await resolveHost(host, { strict: true })
  const folder = await remoteFolder(resolved, remote_base)
  if (folder.error) return { ok: false, error: folder.error }
  const settings = saved()
  const { slurm: options, site, notes } = await slurmFor(resolved, null, folder.user)
  // On another cluster than the page's, its own Palace module lines and command (site.json) apply where it gives them.
  const palace = { ...(settings.palace || {}) }
  if (site?.palace?.default_setup) palace.setup = site.palace.default_setup
  if (site?.palace?.palace_cmd) palace.palace_cmd = site.palace.palace_cmd
  const dir = bundle_dir.trim().replace(/^"|"$/g, '')
  const request = {
    bundle_dir: dir,
    remote_base: folder.remoteBase,
    slurm: {
      ...options,
      setup: palace.setup,
      palace_cmd: palace.palace_cmd,
      device: device || palace.device || 'CPU',
      mesh_only: mesh_only ?? !!palace.mesh_only,
      job_name: options.job_name || folderName(dir),
      ...overrides(slurm),
    },
    auto_fetch: !!settings.auto_fetch,
  }
  const job = await api.palace.submitBundle(request, resolved)
  announce('hpc-jobs')
  return { ok: true, host: resolved, remote_base: folder.remoteBase, ...(notes.length ? { used_cluster_defaults: notes } : {}), job }
}

/** The hpc_run tool: run a shell command on a named cluster. */
export async function hpcRun({ command, host, timeout_s, lines }) {
  const resolved = await resolveHost(host, { strict: true })
  return api.hpc.run({ command, ...(timeout_s ? { timeout_s } : {}), ...(lines ? { lines } : {}) }, resolved)
}

/** The hpc_put tool: upload a local file or folder to a named cluster. */
export async function hpcPut({ local, remote, host }) {
  const resolved = await resolveHost(host, { strict: true })
  return { host: resolved, ...(await api.hpc.put({ local, remote }, resolved)) }
}

/** The hpc_get tool: download a remote file or folder from a named cluster. */
export async function hpcGet({ remote, local, exclude, host }) {
  const resolved = await resolveHost(host, { strict: true })
  return { host: resolved, ...(await api.hpc.get({ remote, local, exclude: exclude || [] }, resolved)) }
}

/** The hpc_cancel tool: cancel a job on its own cluster. */
export async function hpcCancel({ job_id }) {
  const answer = await api.hpc.cancel(job_id)
  announce('hpc-jobs')
  return answer
}

/** The hpc_fetch tool: copy a job's results back from its cluster. */
export async function hpcFetch({ job_id, dest_dir }) {
  const answer = await api.hpc.fetch(job_id, dest_dir || null)
  announce('hpc-jobs')
  return answer
}

/** The hpc_rerun tool: submit a job again, with the Slurm settings the model changed. */
export async function hpcRerun({ job_id, slurm }) {
  const changed = overrides(slurm)
  const answer = await api.hpc.rerun(job_id, Object.keys(changed).length ? changed : null)
  announce('hpc-jobs')
  return answer
}
