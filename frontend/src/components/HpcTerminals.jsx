import { useState } from 'react'
import { Plus, X } from 'lucide-react'
import HpcTerminal from './HpcTerminal.jsx'
import { api } from '../api/client.js'

// The tab id of the login's own shell.
const MAIN = 'main'

/** A new shell id: "t", the time and a few random characters, all base 36. */
function newShellId() {
  return `t${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`
}

/**
 * The HPC terminals of one cluster's login, as tabs.
 *
 * "Shell 1" is the login's own shell. New shell opens another shell on the same login (no new login), each
 * with its own scrollback. The backend keeps a tab's shell until its tab is closed here or the shell exits, so the
 * tabs come back after a page reload. Every tab stays mounted while another is shown, so its screen is kept.
 *
 * @param {object} props
 * @param {string} props.host the cluster.
 * @param {string[]} [props.shells] the ids of the extra shells, from the login's status.
 */
export default function HpcTerminals({ host, shells = [] }) {
  // Opened here, until the login's status lists them.
  const [added, setAdded] = useState([])
  // Closed here, until the status drops them.
  const [closed, setClosed] = useState([])
  const [active, setActive] = useState(MAIN)
  const extraShells = [...shells, ...added.filter((id) => !shells.includes(id))]
  const ids = [MAIN, ...extraShells.filter((id) => !closed.includes(id))]
  const shown = ids.includes(active) ? active : MAIN

  function add() {
    const id = newShellId()
    setAdded((a) => [...a, id])
    setActive(id)
  }

  function close(id) {
    setClosed((c) => [...c, id])
    setAdded((a) => a.filter((x) => x !== id))
    if (id === shown) setActive(ids[Math.max(0, ids.indexOf(id) - 1)])
    // A shell that exited is gone already, so there is nothing to close.
    api.hpc.closeShell(host, id).catch(() => {})
  }

  return (
    <div className="hpc-terminals">
      <div className="sch-tabs hpc-term-tabs" role="tablist" aria-label={`Terminals on ${host}`}>
        {ids.map((id, i) => (
          <span key={id} className={'hpc-term-tab' + (id === shown ? ' active' : '')}>
            <button type="button" role="tab" aria-selected={id === shown} className={'sch-tab' + (id === shown ? ' active' : '')}
              onClick={() => setActive(id)}>
              Shell {i + 1}
            </button>
            {id !== MAIN && (
              <button type="button" className="icon-btn" aria-label={`Close shell ${i + 1}`} title="Close this shell"
                onClick={() => close(id)}>
                <X size={12} />
              </button>
            )}
          </span>
        ))}
        <button type="button" className="btn btn-small hpc-new-shell" aria-label="New terminal" title="Another shell on this login"
          onClick={add}>
          <Plus size={13} /> New shell
        </button>
      </div>
      {ids.map((id) => (
        <div key={id} role="tabpanel" hidden={id !== shown}>
          <HpcTerminal host={host} shell={id === MAIN ? '' : id} />
        </div>
      ))}
    </div>
  )
}
