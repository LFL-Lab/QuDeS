import { RefreshCw } from 'lucide-react'

// How many people a "Now" or "Last days" cell names before it folds the rest into "+ n more".
const MAX_USERS = 4

/** Fairshare as a short number: three decimals, or one-digit scientific notation below 0.001. */
function fairshareText(value) {
  if (value > 0 && value < 0.001) return value.toExponential(1)
  return String(Number(value.toFixed(3)))
}

/**
 * The fairshare note that follows an account's name in the account list.
 *
 * @param {object} info the account info from the backend: `accounts`, `fairshare` ({ account: 0..1 }).
 * @param {string} account the account to describe.
 * @returns {string} " · fairshare 0.732", with " · highest" on the best of several accounts, or '' when sshare
 *   gave no fairshare for the account.
 */
export function accountNote(info, account) {
  const fairshare = info?.fairshare ?? {}
  if (!(account in fairshare)) return ''
  const known = Object.entries(fairshare).filter(([name]) => (info.accounts ?? []).includes(name))
  const isHighest = known.length > 1 && known.every(([name, value]) => name === account || value < fairshare[account])
  const highestNote = isHighest ? ' · highest' : ''
  return ` · fairshare ${fairshareText(fairshare[account])}${highestNote}`
}

/**
 * The people in a usage cell, such as "bob 1 running, 2 waiting · alice 1 running".
 *
 * The rows come busiest first. Only the first MAX_USERS are shown; `all` lists every one for the tooltip.
 */
function people(rows, describe) {
  const all = rows.map((row) => `${row.user} ${describe(row)}`)
  let shown = all.slice(0, MAX_USERS).join(' · ')
  if (all.length > MAX_USERS) shown += ` · + ${all.length - MAX_USERS} more`
  return { shown, all: all.join('\n') }
}

function jobs(count) {
  return `${count} job${count === 1 ? '' : 's'}`
}

function nowText(row) {
  const parts = []
  if (row.running) parts.push(`${row.running} running`)
  if (row.pending) parts.push(`${row.pending} waiting`)
  return parts.join(', ')
}

/** A "Now" or "Last days" cell: still looking (or nothing read), none, or "<n> jobs: <who>". */
function usageCell(usage, busy, total, who) {
  if (!usage) return <span className="muted">{busy ? 'looking…' : '-'}</span>
  if (!total) return <span className="muted">none</span>
  return `${jobs(total)}: ${who.shown}`
}

/**
 * The user's Slurm accounts side by side, so they can pick one.
 *
 * Each row shows the user's fairshare in the account, who has jobs running or waiting on it now, and who ran jobs on
 * it in the last days (from GET /hpc/account-usage). Clicking a row picks its account.
 *
 * @param {object} props
 * @param {object} props.info the account info: `accounts`, `default_account`, `fairshare`.
 * @param {object} props.usage the account usage: `days` and `accounts` ({ account: { now, recent, now_jobs, recent_jobs } }).
 * @param {boolean} props.busy true while the usage is being read.
 * @param {string} props.error why the usage could not be read, if it could not.
 * @param {string} props.selected the account picked now.
 * @param {(account: string) => void} props.onPick called with the account of the clicked row.
 * @param {() => void} props.onRefresh asks Slurm again.
 * @returns {JSX.Element|null} nothing when the user has no accounts.
 */
export default function AccountUsage({ info, usage, busy, error, selected, onPick, onRefresh }) {
  const accounts = info?.accounts ?? []
  if (!accounts.length) return null
  const days = usage?.days ?? 7
  return (
    <div className="hpc-field wide hpc-account-usage" role="group" aria-label="Who uses your accounts">
      <span>
        Who uses your accounts{' '}
        <button type="button" className="btn btn-small" aria-label="Refresh account use" title="Ask Slurm again (squeue and sacct)" onClick={onRefresh} disabled={busy}>
          <RefreshCw size={13} />
        </button>
      </span>
      {error && <span className="lp-error">Could not read who uses the accounts: {error}</span>}
      <table className="hpc-usage-table">
        <thead>
          <tr>
            <th>Account</th>
            <th>Fairshare</th>
            <th>Now</th>
            <th>Last {days} days</th>
          </tr>
        </thead>
        <tbody>
          {accounts.map((account) => {
            const accountUsage = usage?.accounts?.[account]
            const now = accountUsage ? people(accountUsage.now, nowText) : null
            const recent = accountUsage ? people(accountUsage.recent, (row) => jobs(row.jobs)) : null
            const fairshare = accountNote(info, account).replace(/^ · fairshare /, '')
            const isSelected = account === selected
            return (
              <tr key={account} className={isSelected ? 'selected' : ''} aria-selected={isSelected} onClick={() => onPick(account)} title={`Use ${account}`}>
                <td>
                  {account}
                  {account === info.default_account ? <span className="muted"> (default)</span> : null}
                </td>
                <td>{fairshare || <span className="muted">-</span>}</td>
                <td title={now?.all}>{usageCell(accountUsage, busy, accountUsage?.now_jobs, now)}</td>
                <td title={recent?.all}>{usageCell(accountUsage, busy, accountUsage?.recent_jobs, recent)}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
      <span className="muted hpc-fairshare-note">
        Fairshare (0 to 1): the higher it is, the sooner your jobs on that account start - heavy recent use by anyone on it lowers it. Other people&apos;s past jobs show only where the cluster lets you see them.
      </span>
    </div>
  )
}
