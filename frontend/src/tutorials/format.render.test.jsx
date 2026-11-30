import { render, screen } from '@testing-library/react'
import { describe, expect, it } from 'vitest'
import Inline from './format.jsx'

// Inline text renders its markup as React elements; $...$ becomes typeset math (KaTeX, plain HTML + CSS).
describe('Inline', () => {
  it('renders bold, code and keys', () => {
    render(<p>
      <Inline text="Click **Save** and type `a.py` then [[Esc]]" />
    </p>)
    expect(screen.getByText('Save').tagName).toBe('STRONG')
    expect(screen.getByText('a.py').tagName).toBe('CODE')
    expect(screen.getByText('Esc').tagName).toBe('KBD')
  })

  it('typesets $E_J/E_C$ with real subscripts', async () => {
    const { container } = render(<p><Inline text="the ratio $E_J/E_C$ must be large" /></p>)
    const math = await screen.findByRole('img', { name: 'E_J/E_C' })
    await screen.findByText('J', { selector: '.katex .mathnormal' }, { timeout: 3000 })
    expect(math.querySelector('.katex-html')).not.toBeNull()
    expect(container.textContent).toContain('the ratio')
  })
})
