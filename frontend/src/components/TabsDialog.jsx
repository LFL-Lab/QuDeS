import { useState } from 'react'
import { Link2, Trash2, Unlink, X } from 'lucide-react'
import { MAIN, connect, currentWorkspace, forget, renameWorkspace, separate, workspaceName, workspaces } from '../workspace/workspace.js'
import { pageName, useOtherTabs } from '../workspace/tabs.js'
import './Dialog.css'
import './TabsDialog.css'

/** The pages some tabs show, as "Design, HPC". */
const pagesOf = (tabs) => tabs.map((t) => pageName(t.page)).join(', ')

/** Some tabs as "2 other tabs (Design, HPC)". */
const othersText = (tabs) => `${tabs.length} other tab${tabs.length > 1 ? 's' : ''} (${pagesOf(tabs)})`

/** The open tabs of one workspace in the Connect list. Empty for this tab's own workspace when no other tab is in it. */
function openTabsText(openTabs, isHere) {
  if (openTabs.length) return `${openTabs.length} open tab${openTabs.length > 1 ? 's' : ''}: ${pagesOf(openTabs)}`
  if (isHere) return ''
  return 'no tab open'
}

/**
 * Dialog that connects this browser tab to a workspace or keeps it separate.
 *
 * Connected tabs share their work and see each other's changes. A separate tab has its own work, including its own
 * design in Simulate. A tab can connect to any workspace, the shared one or a separate one, whether or not another tab
 * is in it. See `workspace/workspace.js`.
 *
 * @param {object} props
 * @param {() => void} props.onClose Closes the dialog.
 * @returns {JSX.Element} The modal dialog.
 */
export default function TabsDialog({ onClose }) {
  const tabs = useOtherTabs()
  const here = currentWorkspace()
  const [copy, setCopy] = useState(true)
  const [name, setName] = useState(workspaceName(here))
  const registry = workspaces()
  const allWorkspaces = [MAIN, ...Object.keys(registry)]
  const tabsIn = (ws) => tabs.filter((t) => t.ws === ws)
  const mine = tabsIn(here)
  const deleteWorkspace = (ws) => {
    if (window.confirm(`Delete "${workspaceName(ws)}" and the work kept in it?`)) forget(ws)
  }

  return (
    <div className="rpt-backdrop" role="dialog" aria-modal="true" aria-label="Browser tabs">
      <div className="rpt-dialog tabs-dialog">
        <header className="rpt-head">
          <h2>Browser tabs</h2>
          <button type="button" className="btn-icon" aria-label="Close" onClick={onClose}>
            <X size={18} />
          </button>
        </header>
        <div className="rpt-body">
          <section className="tabs-here" aria-label="This tab">
            {here === MAIN ? (
              <p>
                <Link2 size={15} aria-hidden="true" /> This tab is <strong>connected</strong>
                {mine.length
                  ? `: it shares its work with ${othersText(mine)}. A change made in one shows in the others.`
                  : '. Tabs opened from now on share its work and see each other\'s changes.'}
              </p>
            ) : (
              <>
                <p>
                  <Unlink size={15} aria-hidden="true" /> This tab works <strong>separately</strong>
                  {mine.length ? `, together with ${othersText(mine)}` : ''}: its schematic, design, component
                  drafts, settings and the design in Simulate are its own.
                </p>
                <label className="rpt-field">
                  <span>Name of this work</span>
                  <input aria-label="Name of this work" value={name} onChange={(e) => setName(e.target.value)} onBlur={() => renameWorkspace(here, name)} />
                </label>
              </>
            )}
          </section>

          <section aria-label="Keep this tab separate" className="tabs-separate">
            <h3>{here === MAIN ? 'Keep this tab separate' : 'Start other separate work in this tab'}</h3>
            <label>
              <input type="radio" name="separate-from" checked={copy} onChange={() => setCopy(true)} /> starting from a copy of the work this tab has now
            </label>
            <label>
              <input type="radio" name="separate-from" checked={!copy} onChange={() => setCopy(false)} /> starting empty
            </label>
            <button type="button" className="btn" onClick={() => separate({ copy })}>
              <Unlink size={14} aria-hidden="true" /> Separate this tab
            </button>
            <p className="muted">The page reloads in its own workspace. The other tabs are not changed.</p>
          </section>

          <section aria-label="Connect this tab" className="tabs-connect">
            <h3>Connect this tab to</h3>
            <ul>
              {allWorkspaces.map((ws) => {
                const open = tabsIn(ws)
                return (
                  <li key={ws} className={ws === here ? 'current' : ''}>
                    <div>
                      <strong>{workspaceName(ws)}</strong>
                      {ws === MAIN && <span className="muted"> (the tabs connected together)</span>}
                      <div className="muted">
                        {ws === here ? 'this tab' : ''}
                        {ws === here && open.length ? ' and ' : ''}
                        {openTabsText(open, ws === here)}
                      </div>
                    </div>
                    {ws !== here && (
                      <button type="button" className="btn btn-small" onClick={() => connect(ws)}>
                        <Link2 size={13} aria-hidden="true" /> Connect
                      </button>
                    )}
                    {ws !== MAIN && ws !== here && !open.length && (
                      <button
                        type="button"
                        className="btn-icon"
                        aria-label={`Delete ${workspaceName(ws)}`}
                        title="Delete this separate work (its schematic, design and drafts in the browser)"
                        onClick={() => deleteWorkspace(ws)}
                      >
                        <Trash2 size={14} />
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
            <p className="muted">Connecting shows that work in this tab (the page reloads). The work this tab leaves stays where it is, to come back to.</p>
          </section>
          <p className="muted tabs-note">Simulations in AEDT and the HPC are shared by every tab: there is one AEDT and one cluster login on this computer.</p>
        </div>
        <footer className="rpt-foot">
          <span className="rpt-spacer" />
          <button type="button" className="btn" onClick={onClose}>
            Close
          </button>
        </footer>
      </div>
    </div>
  )
}
