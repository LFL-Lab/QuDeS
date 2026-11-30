import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import ProfileTab from './ProfileTab.jsx'

// ProfileTab (Results page) shows AEDT's solver profile (Solution Data > Profile) as plain text, the way AEDT writes it:
// data.profile = {raw: text, tree: [{name, props: {...}, children: [...]}]}. The raw text is shown as it is. When the
// export has no text, the tree is written as text instead - one line per task, indented two spaces per level, with its
// properties ("name  key: value, ..."; empty / null values left out, objects as JSON). Nothing readable: it says so.

const TREE = [
  {
    name: 'Setup1', props: { 'Real Time': '00:02:00', Memory: '' },
    children: [
      { name: 'Adaptive Pass 1', props: { Memory: '1 GB', Info: { cores: 4 } }, children: [{ name: 'Matrix solve', props: { 'Real Time': '00:00:30', Note: null }, children: [] }] },
    ],
  },
  { name: 'Post', props: {}, children: [] },
]
const shown = () => document.querySelector('[data-tour="profile-text"]')?.textContent

describe('ProfileTab', () => {
  it('says when no profile was exported', () => {
    render(<ProfileTab data={{}} />)
    expect(screen.getByText('No solver profile was exported for this setup.')).toBeInTheDocument()
  })

  it('shows the profile text as AEDT wrote it - no table, nothing to expand', () => {
    const raw = 'HFSS Profile\n  Task      Real Time  Memory\n  Mesh      00:00:01   64.8 M\n'
    render(<ProfileTab data={{ profile: { raw, tree: TREE } }} />)
    expect(shown()).toBe(raw)
    expect(screen.queryByRole('table')).toBeNull()
    expect(screen.queryByRole('button')).toBeNull()
  })

  it('without the text, writes the tree as indented text', () => {
    render(<ProfileTab data={{ profile: { raw: '', tree: TREE } }} />)
    expect(shown()).toBe([
      'Setup1  Real Time: 00:02:00',
      '  Adaptive Pass 1  Memory: 1 GB, Info: {"cores":4}',
      '    Matrix solve  Real Time: 00:00:30',
      'Post',
    ].join('\n'))
  })

  it('says so when neither the text nor the tree could be read', () => {
    render(<ProfileTab data={{ profile: { raw: '  ', tree: [] } }} />)
    expect(screen.getByText('The solver profile could not be read from AEDT.')).toBeInTheDocument()
  })
})
