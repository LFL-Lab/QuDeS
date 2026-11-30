import { act, fireEvent, render, screen } from '@testing-library/react'
import { MemoryRouter, Route, Routes, useLocation } from 'react-router-dom'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import ScqSpectrum from './ScqSpectrum.jsx'
import { DESCRIBE, PAIR, SPECTRUM_Q1, SPECTRUM_SYSTEM } from '../utils/scqTestData.js'

// The Schematic tab's way into SQuADDS: the spectrum of one transmon-like subsystem (E01 above 0, a negative
// anharmonicity) offers "Find a layout (SQuADDS)", a link to the Design tab's From targets with that qubit frequency (GHz)
// and anharmonicity (MHz). The coupled system's spectrum has no single qubit, so no link.

const [Q1] = DESCRIBE.subsystems
const shared = { doc: PAIR, info: DESCRIBE, ready: true, onProblem: () => {}, onSelectPart: () => {} }

function Where() {
  const l = useLocation()
  return <p data-testid="where">{l.pathname + l.search}</p>
}

afterEach(() => vi.restoreAllMocks())

describe('Find a layout (SQuADDS)', () => {
  it("links a subsystem's E01 and anharmonicity to the Design tab", async () => {
    vi.spyOn(api.schematic.scq, 'spectrum').mockResolvedValue(SPECTRUM_Q1)
    render(
      <MemoryRouter initialEntries={['/schematic']}>
        <Routes>
          <Route path="/schematic" element={<ScqSpectrum {...shared} target="Q1" sub={Q1} />} />
          <Route path="/design" element={<Where />} />
        </Routes>
      </MemoryRouter>,
    )
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ })))
    const link = screen.getByRole('link', { name: 'Find a layout (SQuADDS)' })
    expect(link).toHaveAttribute('href', '/design?squadds=1&qubit_frequency_GHz=5.6826&anharmonicity_MHz=-344.8')
    fireEvent.click(link)
    expect(screen.getByTestId('where')).toHaveTextContent('/design?squadds=1&qubit_frequency_GHz=5.6826&anharmonicity_MHz=-344.8')
  })

  it('is a plain link outside the router', async () => {
    vi.spyOn(api.schematic.scq, 'spectrum').mockResolvedValue(SPECTRUM_Q1)
    render(<ScqSpectrum {...shared} target="Q1" sub={Q1} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ })))
    expect(screen.getByRole('link', { name: 'Find a layout (SQuADDS)' })).toHaveAttribute('href', expect.stringContaining('/design?squadds=1'))
  })

  it('is not offered for the coupled system', async () => {
    vi.spyOn(api.schematic.scq, 'spectrum').mockResolvedValue(SPECTRUM_SYSTEM)
    render(<ScqSpectrum {...shared} target={null} sub={null} />)
    await act(async () => fireEvent.click(screen.getByRole('button', { name: /Compute spectrum/ })))
    expect(screen.queryByRole('link', { name: /SQuADDS/ })).toBeNull()
  })
})
