import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { resetPlatformCaps } from '../hooks/usePlatformCaps.js'
import DrcPanel, { DrcButton, DrcServiceButton } from './DrcPanel.jsx'
import { setFoundries } from '../utils/foundry.js'

// The Run DRC button (it lives in the page's toolbar) and the box with what the check found: summary (no rules defined /
// clean / counts / running / error) and the violations grouped by rule (click one -> onFocus). The box is only there once
// a check ran. There is nothing to edit: the rules are the backend's.

const MARK = (over = {}) => ({ rule: 'MET.W.1', name: 'Metal width', severity: 'error', kind: 'width', message: 'Width 0.5 um is below 2 um', poly: [], edges: [], bbox: [0, 0, 4, 2], ...over })
const RULES = [{ id: 'MET.W.1', name: 'Metal width', severity: 'error', count: 2, skipped: null }, { id: 'MET.S.1', name: 'Metal spacing', severity: 'warning', count: 1, skipped: null }]
const FOUND = {
  markers: [MARK(), MARK({ message: 'Width 0.7 um is below 2 um', bbox: [10, 10, 12, 12] }), MARK({ rule: 'MET.S.1', name: 'Metal spacing', severity: 'warning', message: 'Space 1 um is below 2 um' })],
  rules: RULES, counts: { error: 2, warning: 1 }, truncated: false, elapsed_s: 0.04,
}

const drcOf = (over = {}) => ({ result: null, running: false, error: null, run: vi.fn(), clear: vi.fn(), ...over })
function renderPanel(drc = drcOf(), props = {}) {
  const p = { onFocus: vi.fn(), focused: null, ...props }
  return { ...p, ...render(<DrcPanel drc={drc} {...p} />) }
}
const summary = () => screen.getByTestId('drc-summary')

afterEach(() => vi.restoreAllMocks())

describe('the button', () => {
  it('is a single Run DRC button that asks the page to check', () => {
    const check = vi.fn()
    render(<DrcButton drc={drcOf()} check={check} />)
    fireEvent.click(screen.getByRole('button', { name: 'Run DRC' }))
    expect(check).toHaveBeenCalledTimes(1)
  })

  it('is off while running or when the page has nothing to check, and takes the page button style', () => {
    const a = render(<DrcButton drc={drcOf({ running: true })} check={vi.fn()} />)
    expect(screen.getByRole('button', { name: 'Run DRC' })).toBeDisabled()
    a.unmount()
    const b = render(<DrcButton drc={drcOf()} check={vi.fn()} disabled className="gf-btn" />)
    expect(screen.getByRole('button', { name: 'Run DRC' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Run DRC' })).toHaveClass('gf-btn')
    b.unmount()
  })

  it('the result box has no button, rule editor, layer pickers or live switch', () => {
    renderPanel(drcOf({ result: FOUND }))
    expect(screen.queryByRole('button', { name: 'Run DRC' })).toBeNull()
    expect(screen.queryByLabelText('Live')).toBeNull()
    expect(screen.queryByText(/Add rule|Import|Export/)).toBeNull()
    expect(document.querySelectorAll('input, select, textarea')).toHaveLength(0)
  })
})

describe('the box', () => {
  it('is not there before a check ran', () => {
    const { container } = renderPanel()
    expect(container).toBeEmptyDOMElement()
  })

  it('shows while a check runs', () => {
    renderPanel(drcOf({ running: true }))
    expect(summary()).toHaveTextContent('Checking…')
  })
})

describe('summary', () => {
  it('says so when the backend defines no rules, rather than reporting a clean layout', () => {
    renderPanel(drcOf({ result: { markers: [], rules: [], counts: { error: 0, warning: 0 }, elapsed_s: 0 } }))
    expect(summary()).toHaveTextContent('No DRC rules are defined on the backend')
    expect(summary()).not.toHaveTextContent('Clean')
  })

  it('clean, with the number of rules checked', () => {
    renderPanel(drcOf({ result: { markers: [], rules: [{ id: 'a', name: 'A', count: 0 }], counts: { error: 0, warning: 0 }, elapsed_s: 0.05 } }))
    expect(summary()).toHaveTextContent('Clean: 1 rule checked (0.05s)')
  })

  it('errors and warnings, singular and plural', () => {
    const a = renderPanel(drcOf({ result: { ...FOUND, counts: { error: 3, warning: 1 } } }))
    expect(summary()).toHaveTextContent('3 errors, 1 warning')
    a.unmount()
    renderPanel(drcOf({ result: { ...FOUND, counts: { error: 1, warning: 0 } } }))
    expect(summary()).toHaveTextContent('1 error')
  })

  it('shows the reason a check failed', () => {
    renderPanel(drcOf({ error: 'The DRC rules in x.json cannot be used: nope' }))
    expect(screen.getByRole('alert')).toHaveTextContent('cannot be used')
  })

  it('warns when the violations are cut short', () => {
    renderPanel(drcOf({ result: { ...FOUND, truncated: true } }))
    expect(screen.getByText(/only the first ones are drawn/)).toBeInTheDocument()
  })
})

describe('violations', () => {
  it('are grouped by rule with counts, and clicking one focuses it', () => {
    const { onFocus } = renderPanel(drcOf({ result: FOUND }))
    const list = screen.getByTestId('drc-violations')
    expect(within(list).getByText('Metal width')).toBeInTheDocument()
    expect(within(list).getByText('Metal spacing')).toBeInTheDocument()
    fireEvent.click(within(list).getByText('Width 0.7 um is below 2 um'))
    expect(onFocus).toHaveBeenCalledWith(FOUND.markers[1])
    expect(within(list).getAllByRole('button')[0]).toHaveTextContent('at (2, 1)') // the center of the marker
  })

  it('clicking the focused one again deselects it', () => {
    const { onFocus } = renderPanel(drcOf({ result: FOUND }), { focused: FOUND.markers[1] })
    const btn = screen.getByText('Width 0.7 um is below 2 um').closest('button')
    expect(btn).toHaveAttribute('aria-pressed', 'true')
    fireEvent.click(btn)
    expect(onFocus).toHaveBeenCalledWith(null)
  })

  it('marks the focused one', () => {
    renderPanel(drcOf({ result: FOUND }), { focused: FOUND.markers[0] })
    expect(screen.getByText(/Width 0.5 um is below 2 um/).closest('button')).toHaveClass('on')
  })

  it('lists nothing for a clean result and caps a very long list', () => {
    const a = renderPanel(drcOf({ result: { markers: [], rules: [{ id: 'MET.W.1', name: 'W', count: 0 }], counts: { error: 0, warning: 0 }, elapsed_s: 0 } }))
    expect(screen.queryByTestId('drc-violations')).toBeNull()
    a.unmount()
    const many = Array.from({ length: 300 }, (_, i) => MARK({ message: `v${i}` }))
    renderPanel(drcOf({ result: { markers: many, rules: [{ id: 'MET.W.1', name: 'W', severity: 'error', count: 300 }], counts: { error: 300, warning: 0 }, elapsed_s: 0 } }))
    expect(within(screen.getByTestId('drc-violations')).getAllByRole('button')).toHaveLength(200)
    expect(summary()).toHaveTextContent('300 errors') // the counts stay exact
    expect(screen.getByText('Showing the first 200 violations of 300; the counts above are exact.')).toBeInTheDocument()
  })
})

describe('rules that did not run, and the KLayout report', () => {
  const WAITING = { ...FOUND, rules: [...RULES, { id: 'EDGE.1', name: 'EDGE.1', count: 0, skipped: 'no shapes on Edge (90/0)' }, { id: 'EDGE.2', name: 'EDGE.2', count: 0, skipped: 'no shapes on Edge (90/0)' }, { id: 'W', name: 'W', count: 0, skipped: 'value not entered yet' }] }

  it('lists the rules that waited, grouped by why', () => {
    renderPanel(drcOf({ result: WAITING }))
    const box = screen.getByTestId('drc-waiting')
    expect(box).toHaveTextContent('3 rules not checked')
    expect(box).toHaveTextContent('no shapes on Edge (90/0)')
    expect(box).toHaveTextContent('EDGE.1, EDGE.2')
    expect(box).toHaveTextContent('value not entered yet')
  })

  it('says nothing when every rule ran', () => {
    renderPanel(drcOf({ result: FOUND }))
    expect(screen.queryByTestId('drc-waiting')).toBeNull()
  })

  it('saves the violations as a .lyrdb for KLayout', async () => {
    let blob
    URL.createObjectURL = vi.fn((b) => { blob = b; return 'blob:x' })
    URL.revokeObjectURL = vi.fn()
    renderPanel(drcOf({ result: FOUND }), { cell: 'CHIP' })
    fireEvent.click(screen.getByRole('button', { name: /KLayout report/ }))
    const text = await blob.text()
    expect(text).toContain('<top-cell>CHIP</top-cell>')
    expect(text.match(/<item>/g)).toHaveLength(3)
  })

  it('has no report button when nothing was found', () => {
    renderPanel(drcOf({ result: { ...FOUND, markers: [], counts: { error: 0, warning: 0 } } }))
    expect(screen.queryByRole('button', { name: /KLayout report/ })).toBeNull()
  })
})

describe('a design checked through a foundry GDS', () => {
  const DESIGN = { ...FOUND, gds: 'C:/tmp/qudes_drc/design_1nm.gds', unmapped: [7, 9] }

  it("says which GDS was written and the design's GDS grid it is on", () => {
    renderPanel(drcOf({ result: DESIGN }))
    expect(screen.getByTestId('drc-gds')).toHaveTextContent("written on the design's GDS grid (1 nm)")
    expect(screen.getByTestId('drc-gds')).toHaveTextContent('design_1nm.gds')
  })

  it('names both steps of a two-step snap', () => {
    renderPanel(drcOf({ result: { ...DESIGN, grid_um: [0.005, 0.001] } }))
    expect(screen.getByTestId('drc-gds')).toHaveTextContent("GDS grid (5 nm, then 1 nm)")
  })

  it('names the design layers that have no place in the rule set', () => {
    renderPanel(drcOf({ result: DESIGN }))
    expect(screen.getByTestId('drc-unmapped')).toHaveTextContent('Design layers 7, 9 have no place')
    renderPanel(drcOf({ result: { ...DESIGN, unmapped: [7] } }))
    expect(screen.getAllByTestId('drc-unmapped')[1]).toHaveTextContent('Design layer 7 has no place')
  })

  it('says nothing about a GDS for the generic check', () => {
    renderPanel(drcOf({ result: FOUND }))
    expect(screen.queryByTestId('drc-gds')).toBeNull()
    expect(screen.queryByTestId('drc-unmapped')).toBeNull()
  })
})

describe('fixes (Check ground)', () => {
  const FIX = { label: 'Close gap', kind: 'fill', polygon: [[0, 0], [1, 0], [1, 1]] }
  const gapMark = MARK({ rule: 'G2', name: 'Narrow gap', message: 'gap 80 nm wide', fixes: [FIX, { ...FIX, label: 'Widen gap to 1 um', kind: 'cut' }] })
  const speck = MARK({ rule: 'G2', name: 'Narrow gap', message: 'gap under 1 nm wide', tiny: true, fixes: [FIX], note: 'not widened: that would cut a component\'s own metal' })
  const result = { markers: [gapMark, speck], rules: [{ id: 'G2', name: 'Narrow gap', severity: 'error', count: 2, skipped: null }], counts: { error: 2, warning: 0 }, truncated: false, elapsed_s: 0.1 }

  it('each finding has its own fix buttons; pressing one only previews it, then Apply or Cancel', () => {
    const onFix = vi.fn()
    const onApply = vi.fn()
    const { rerender } = renderPanel(drcOf({ result }), { onFix, onApply, onCancel: vi.fn() })
    const fixes = screen.getByRole('group', { name: 'Fixes for gap 80 nm wide' })
    expect(within(fixes).getAllByRole('button').map((b) => b.textContent)).toEqual(['Close gap', 'Widen gap to 1 um'])
    fireEvent.click(within(fixes).getByRole('button', { name: 'Close gap' }))
    expect(onFix).toHaveBeenCalledWith(gapMark, FIX)
    expect(onApply).not.toHaveBeenCalled()
    rerender(<DrcPanel drc={drcOf({ result })} onFix={onFix} onApply={onApply} onCancel={vi.fn()} pending={{ marker: gapMark, fix: FIX }} />)
    const pending = screen.getByRole('group', { name: 'Fixes for gap 80 nm wide' })
    expect(pending).toHaveTextContent('Close gap: shown on the canvas')
    fireEvent.click(within(pending).getByRole('button', { name: 'Apply' }))
    expect(onApply).toHaveBeenCalledWith(gapMark, FIX)
  })

  it('specks under 10 nm are listed apart, folded away, with their fixes and why one is not offered', () => {
    renderPanel(drcOf({ result }), { onFix: vi.fn() })
    const specks = screen.getByTestId('drc-specks')
    expect(specks.open).toBe(false)
    expect(within(specks).getByText(/Below 10 nm/)).toBeInTheDocument()
    expect(within(specks).getByRole('button', { name: 'Close gap' })).toBeInTheDocument()
    expect(within(specks).getByText(/not widened/)).toBeInTheDocument()
    expect(screen.getByText('Narrow gap').parentElement).toHaveTextContent('1') // the rule counts the real defect only
  })
})

describe('Check ground marks on the canvas', () => {
  it('a switch in the box shows or hides them, with a legend; the findings stay listed', () => {
    const set = vi.fn()
    const result = { markers: [MARK({ rule: 'G2', kind: 'ground', message: 'gap 80 nm wide' })], rules: [{ id: 'G2', name: 'Narrow gap', severity: 'error', count: 1, skipped: null }], counts: { error: 1, warning: 0 }, truncated: false, elapsed_s: 0.1 }
    renderPanel(drcOf({ result }), { groundFlags: { on: false, set } })
    const box = screen.getByRole('checkbox', { name: 'Show on canvas' })
    expect(box).not.toBeChecked()
    expect(screen.getByText(/Rings: findings/)).toBeInTheDocument()
    fireEvent.click(box)
    expect(set).toHaveBeenCalledWith(true)
    expect(screen.getByText('gap 80 nm wide')).toBeInTheDocument()
  })

  it('no switch for a deck\'s DRC result', () => {
    renderPanel(drcOf({ result: FOUND }))
    expect(screen.queryByRole('checkbox', { name: 'Show on canvas' })).toBeNull()
  })
})

describe('save result', () => {
  it('saves what was checked and says where; off, with the reason, when it cannot be saved', async () => {
    const run = vi.fn().mockResolvedValue({ folder: 'D:\\p\\Chip1\\drc\\Chip1_DRC_2026-10-26_14-30-05' })
    const a = renderPanel(drcOf({ result: FOUND }), { save: { run, blocked: null } })
    fireEvent.click(screen.getByRole('button', { name: /Save result/ }))
    expect(await screen.findByTestId('drc-saved')).toHaveTextContent('Chip1_DRC_2026-10-26_14-30-05')
    expect(run).toHaveBeenCalledTimes(1)
    expect(screen.getByRole('button', { name: /Saved/ })).toBeDisabled() // once per result
    a.unmount()
    renderPanel(drcOf({ result: FOUND }), { save: { run, blocked: 'Save the design first' } })
    expect(screen.getByRole('button', { name: /Save result/ })).toBeDisabled()
    expect(screen.getByRole('button', { name: /Save result/ })).toHaveAttribute('title', 'Save the design first')
  })

  it('shows why a save failed', async () => {
    renderPanel(drcOf({ result: FOUND }), { save: { run: vi.fn().mockRejectedValue(new Error('500 Could not write the DRC result: denied')), blocked: null } })
    fireEvent.click(screen.getByRole('button', { name: /Save result/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Could not save the result: Could not write the DRC result: denied')
  })
})

describe('a foundry check from the DRC service', () => {
  it('names each violation and rule by its code: there is no wording or value to show', () => {
    const result = {
      markers: [{ rule: 'MET.W.1', severity: 'error', poly: [], bbox: [0, 0, 4, 2] }],
      rules: [{ id: 'MET.W.1', severity: 'error', count: 1, skipped: null }], counts: { error: 1, warning: 0 }, truncated: false, elapsed_s: 0.1,
    }
    renderPanel(drcOf({ result }))
    const list = screen.getByTestId('drc-violations')
    expect(within(list).getAllByText(/MET.W.1/).length).toBeGreaterThan(0)
    expect(within(list).getByRole('button', { name: /MET.W.1 at \(2, 1\)/ })).toBeInTheDocument()
  })
})

describe('the DRC engine indicator', () => {
  it('says how the engine stands next to Run DRC, with what to do in its tooltip', () => {
    const cases = [
      ['running', 'DRC engine running', 'ok'], ['locked', 'DRC rules locked', 'warn'], ['stopped', 'DRC engine not running', 'off'],
      ['local', 'DRC rules NOT protected', 'alert'], ['builtin', 'Built-in DRC rules', 'ok'], ['none', 'No DRC rules', 'off'],
    ]
    for (const [state, text, tone] of cases) {
      const r = render(<DrcButton drc={drcOf({ engine: { state } })} check={vi.fn()} />)
      const badge = screen.getByTestId('drc-engine')
      expect(badge).toHaveTextContent(text)
      expect(badge).toHaveClass(tone)
      expect(badge.getAttribute('title').length).toBeGreaterThan(20)
      r.unmount()
    }
    render(<DrcButton drc={drcOf({ engine: { state: 'locked' } })} check={vi.fn()} />)
    expect(screen.getByTestId('drc-engine').getAttribute('title')).toMatch(/Unlock rules/)
    expect(screen.getByTestId('drc-engine').getAttribute('title')).not.toMatch(/Start menu/)
  })

  it('says when the service runs an older copy of the DRC code, and how to update it', () => {
    for (const state of ['running', 'locked']) {
      const r = render(<DrcButton drc={drcOf({ engine: { state, outdated: true } })} check={vi.fn()} />)
      const badge = screen.getByTestId('drc-engine')
      expect(badge).toHaveTextContent('DRC service out of date')
      expect(badge).toHaveClass('warn')
      expect(badge.getAttribute('title')).toMatch(/Stop DRC service, then Start DRC service/)
      r.unmount()
    }
    render(<DrcButton drc={drcOf({ engine: { state: 'running', outdated: false } })} check={vi.fn()} />)
    expect(screen.getByTestId('drc-engine')).toHaveTextContent('DRC engine running')
  })

  it('shows nothing while the state is not known, and also with the foundry picker', () => {
    render(<DrcButton drc={drcOf()} check={vi.fn()} />)
    expect(screen.queryByTestId('drc-engine')).toBeNull()
    render(<DrcButton drc={drcOf({ engine: { state: 'running' } })} check={vi.fn()} foundry={{ value: 'acme', onChange: vi.fn(), options: [{ id: 'acme', label: 'Example foundry' }] }} />)
    expect(screen.getByTestId('drc-engine')).toHaveTextContent('DRC engine running')
  })
})

describe('Start / Stop DRC service', () => {
  it('says Start while the engine is off and Stop while it runs, and says when Start sets up first', () => {
    const a = render(<DrcServiceButton drc={drcOf({ engine: { state: 'stopped', setup: null } })} />)
    expect(screen.getByTestId('drc-service')).toHaveTextContent('Start DRC service')
    expect(screen.getByTestId('drc-service').title).toMatch(/passphrase/)
    a.unmount()
    const b = render(<DrcServiceButton drc={drcOf({ engine: { state: 'local', setup: 'install' } })} />)
    expect(screen.getByTestId('drc-service')).toHaveTextContent('Start DRC service')
    expect(screen.getByTestId('drc-service').title).toMatch(/administrator rights/)
    b.unmount()
    for (const state of ['running', 'locked']) {
      const r = render(<DrcServiceButton drc={drcOf({ engine: { state } })} />)
      expect(screen.getByTestId('drc-service')).toHaveTextContent('Stop DRC service')
      r.unmount()
    }
    const c = render(<DrcServiceButton drc={drcOf({ engine: { state: 'none' } })} />)
    expect(screen.getByTestId('drc-service')).toBeDisabled()
    c.unmount()
    render(<DrcServiceButton drc={drcOf()} />)
    expect(screen.queryByTestId('drc-service')).toBeNull()
  })

  it('does not call the built-in rules unprotected or say a service is needed for them', () => {
    render(<DrcButton drc={drcOf({ engine: { state: 'builtin', alert: false } })} check={vi.fn()} />)
    const badge = screen.getByTestId('drc-engine')
    expect(badge).not.toHaveTextContent(/NOT protected/)
    expect(badge.getAttribute('title')).toMatch(/no service to start/)
    render(<DrcServiceButton drc={drcOf({ engine: { state: 'builtin', setup: 'install' } })} />)
    expect(screen.getByTestId('drc-service')).toBeEnabled()
    expect(screen.getByTestId('drc-service').title).toMatch(/Not needed for the built-in QPDK rules/)
  })

  it('starts or stops, waits for the engine to change, and shows a refusal', async () => {
    const start = vi.spyOn(api.drc, 'serviceStart').mockResolvedValue({ action: 'started' })
    const refreshEngine = vi.fn()
    const r = render(<DrcServiceButton drc={drcOf({ engine: { state: 'stopped' }, refreshEngine })} />)
    fireEvent.click(screen.getByTestId('drc-service'))
    await waitFor(() => expect(screen.getByTestId('drc-service')).toHaveTextContent('Starting'))
    expect(start).toHaveBeenCalledTimes(1)
    expect(refreshEngine).toHaveBeenCalled()
    expect(screen.getByTestId('drc-service')).toBeDisabled()
    r.rerender(<DrcServiceButton drc={drcOf({ engine: { state: 'running' }, refreshEngine })} />)
    await waitFor(() => expect(screen.getByTestId('drc-service')).toHaveTextContent('Stop DRC service'))
    const stop = vi.spyOn(api.drc, 'serviceStop').mockRejectedValue(new Error('400 The DRC service runs on Windows only.'))
    fireEvent.click(screen.getByTestId('drc-service'))
    expect(await screen.findByRole('alert')).toHaveTextContent('The DRC service runs on Windows only.')
    expect(stop).toHaveBeenCalledTimes(1)
  })

  it('says when the last Start was not answered, and only while the service is down', () => {
    const text = 'The DRC service did not answer within 90 s of Start: the OS ran it, but it did not come up.'
    const r = render(<DrcServiceButton drc={drcOf({ engine: { state: 'stopped', start_failed: text } })} />)
    expect(screen.getByRole('alert')).toHaveTextContent('did not answer within 90 s')
    r.rerender(<DrcServiceButton drc={drcOf({ engine: { state: 'running', start_failed: text } })} />)
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('a hung service only an administrator may end: says to allow the prompt, then Start again', async () => {
    vi.spyOn(api.drc, 'serviceStart').mockResolvedValue({ action: 'elevate-stop', need: null })
    render(<DrcServiceButton drc={drcOf({ engine: { state: 'stopped' }, refreshEngine: vi.fn() })} />)
    fireEvent.click(screen.getByTestId('drc-service'))
    expect(await screen.findByRole('status')).toHaveTextContent('press Start DRC service again')
    expect(screen.getByTestId('drc-service')).not.toBeDisabled()
  })
})

describe('Unlock rules', () => {
  it('is there only while the service runs with its rules locked, and opens the passphrase window', async () => {
    for (const state of ['running', 'stopped', 'local', 'none']) {
      const r = render(<DrcServiceButton drc={drcOf({ engine: { state } })} />)
      expect(screen.queryByTestId('drc-unlock')).toBeNull()
      r.unmount()
    }
    const unlock = vi.spyOn(api.drc, 'serviceUnlock').mockResolvedValue({ action: 'unlock' })
    const refreshEngine = vi.fn()
    render(<DrcServiceButton drc={drcOf({ engine: { state: 'locked' }, refreshEngine })} />)
    fireEvent.click(screen.getByTestId('drc-unlock'))
    await waitFor(() => expect(unlock).toHaveBeenCalledTimes(1))
    expect(refreshEngine).toHaveBeenCalled()
  })

  it('shows why it could not open the window', async () => {
    vi.spyOn(api.drc, 'serviceUnlock').mockRejectedValue(new Error('400 The DRC service is not running: press Start DRC service first.'))
    render(<DrcServiceButton drc={drcOf({ engine: { state: 'locked' } })} />)
    fireEvent.click(screen.getByTestId('drc-unlock'))
    expect(await screen.findByRole('alert')).toHaveTextContent('press Start DRC service first')
  })
})

describe('the DRC rules menu', () => {
  const open = () => fireEvent.click(screen.getByRole('button', { name: /DRC rules/ }))

  it('is there only once the service is set up', () => {
    for (const state of ['local', 'none']) {
      const r = render(<DrcServiceButton drc={drcOf({ engine: { state } })} />)
      expect(screen.queryByRole('button', { name: /DRC rules/ })).toBeNull()
      r.unmount()
    }
    for (const state of ['running', 'locked', 'stopped']) {
      const r = render(<DrcServiceButton drc={drcOf({ engine: { state } })} />)
      open()
      expect(screen.getAllByRole('menuitem').map((m) => m.textContent)).toEqual(['Edit rules…', 'Change passphrase…', 'Recover rules…', 'Start over…'])
      r.unmount()
    }
  })

  it('edits or changes the passphrase in a window of its own, and says where to continue', async () => {
    const rules = vi.spyOn(api.drc, 'serviceRules').mockResolvedValue({})
    render(<DrcServiceButton drc={drcOf({ engine: { state: 'running' } })} />)
    open()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Change passphrase' }))
    await waitFor(() => expect(rules).toHaveBeenCalledWith('passphrase'))
    expect(await screen.findByRole('status')).toHaveTextContent(/window that opened/)
    open()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit rules' }))
    await waitFor(() => expect(rules).toHaveBeenLastCalledWith('edit'))
    open()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Recover rules' }))
    await waitFor(() => expect(rules).toHaveBeenLastCalledWith('recover'))
  })

  it('starts over only once confirmed, and says what happens to the encrypted rules', async () => {
    const rules = vi.spyOn(api.drc, 'serviceRules').mockResolvedValue({})
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    render(<DrcServiceButton drc={drcOf({ engine: { state: 'locked' } })} />)
    open()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start over' }))
    expect(confirm.mock.calls[0][0]).toMatch(/Try Recover rules first/)
    expect(confirm.mock.calls[0][0]).toMatch(/only administrators can open/)
    expect(rules).not.toHaveBeenCalled()
    confirm.mockReturnValue(true)
    open()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Start over' }))
    await waitFor(() => expect(rules).toHaveBeenCalledWith('start-over'))
  })

  it('shows why it could not start', async () => {
    vi.spyOn(api.drc, 'serviceRules').mockRejectedValue(new Error('400 The DRC service is not set up: press Start DRC service first.'))
    render(<DrcServiceButton drc={drcOf({ engine: { state: 'stopped' } })} />)
    open()
    fireEvent.click(screen.getByRole('menuitem', { name: 'Edit rules' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('not set up')
  })
})

describe('the DRC texts on Linux and macOS', () => {
  afterEach(() => resetPlatformCaps())

  it('name the terminal, sudo and the .sh unlock script instead of Windows', async () => {
    for (const [os, script] of [['linux', 'packaging/linux/drc-unlock.sh'], ['macos', 'packaging/macos/drc-unlock.sh']]) {
      resetPlatformCaps()
      vi.spyOn(api, 'platform').mockResolvedValue({ os, aedt_supported: os !== 'macos' })
      const a = render(<DrcButton drc={drcOf({ engine: { state: 'locked' } })} check={vi.fn()} />)
      await waitFor(() => expect(screen.getByTestId('drc-engine').title).toContain(script))
      expect(screen.getByTestId('drc-engine').title).not.toMatch(/Start menu|PowerShell|\.ps1/)
      a.unmount()
      const b = render(<DrcServiceButton drc={drcOf({ engine: { state: 'local', setup: 'install' } })} />)
      await waitFor(() => expect(screen.getByTestId('drc-service').title).toMatch(/terminal/))
      expect(screen.getByTestId('drc-service').title).toMatch(/sudo/)
      expect(screen.getByTestId('drc-service').title).not.toMatch(/Windows/)
      b.unmount()
      vi.restoreAllMocks()
    }
  })
})

describe('the Foundry box and versioned decks', () => {
  it('the deck a foundry uses (acme3_1 when there is no acme) is not listed again as a foundry of its own', () => {
    setFoundries([{ id: 'acme', label: 'Acme' }])
    const sets = [{ id: 'acme3', label: 'Acme 3' }, { id: 'acme3_1', label: 'Acme 3.1' }, { id: 'qpdk', label: 'QPDK' }]
    const foundry = { value: 'acme', onChange: vi.fn(), options: [{ id: 'acme', label: 'Acme' }, { id: 'none', label: 'No foundry' }] }
    render(<DrcButton drc={drcOf({ rulesets: sets })} check={vi.fn()} foundry={foundry} />)
    const labels = within(screen.getByRole('combobox', { name: 'Foundry' })).getAllByRole('option').map((o) => o.textContent)
    expect(labels).toEqual(['Acme', 'Acme 3', 'QPDK', 'No foundry']) // the older version can still be picked by hand
    setFoundries([])
  })
})

describe('built-in rule sets', () => {
  it('are tagged "built in" in the rule set box and next to the foundries', () => {
    const sets = [{ id: 'qpdk', label: 'QPDK (gdsfactory quantum-rf-pdk)', builtin: true }, { id: 'acme', label: 'Acme', builtin: false }]
    const a = render(<DrcButton drc={drcOf({ rulesets: sets, ruleset: 'qpdk' })} check={vi.fn()} />)
    const labels = within(screen.getByRole('combobox', { name: 'DRC rule set' })).getAllByRole('option').map((o) => o.textContent)
    expect(labels).toEqual(['QPDK (gdsfactory quantum-rf-pdk) (built in)', 'Acme'])
    a.unmount()
    setFoundries([])
    render(<DrcButton drc={drcOf({ rulesets: sets })} check={vi.fn()} foundry={{ value: 'none', onChange: vi.fn(), options: [{ id: 'none', label: 'No foundry' }] }} />)
    const foundries = within(screen.getByRole('combobox', { name: 'Foundry' })).getAllByRole('option').map((o) => o.textContent)
    expect(foundries).toEqual(['QPDK (gdsfactory quantum-rf-pdk) (built in)', 'Acme', 'No foundry'])
  })
})

describe('highlight on canvas', () => {
  it('has a switch per severity found, with its count, that sets the hook', () => {
    const setHighlight = vi.fn()
    renderPanel(drcOf({ result: FOUND, highlight: { error: true, warning: false }, setHighlight }))
    const box = within(screen.getByTestId('drc-highlight'))
    const errors = box.getByRole('checkbox', { name: 'Errors (2)' })
    const warnings = box.getByRole('checkbox', { name: 'Warnings (1)' })
    expect(errors).toBeChecked()
    expect(warnings).not.toBeChecked()
    fireEvent.click(errors)
    expect(setHighlight).toHaveBeenCalledWith('error', false)
    fireEvent.click(warnings)
    expect(setHighlight).toHaveBeenCalledWith('warning', true)
  })

  it('offers only the severities found, and nothing on a clean result', () => {
    const onlyErrors = { ...FOUND, markers: FOUND.markers.slice(0, 2), counts: { error: 2, warning: 0 } }
    const a = renderPanel(drcOf({ result: onlyErrors, highlight: { error: true, warning: true }, setHighlight: vi.fn() }))
    expect(within(screen.getByTestId('drc-highlight')).queryByRole('checkbox', { name: /Warnings/ })).toBeNull()
    a.unmount()
    renderPanel(drcOf({ result: { ...FOUND, markers: [], counts: { error: 0, warning: 0 } }, highlight: { error: true, warning: true }, setHighlight: vi.fn() }))
    expect(screen.queryByTestId('drc-highlight')).toBeNull()
  })
})
