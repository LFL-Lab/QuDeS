import { screen } from '@testing-library/react'
import { act } from 'react'
import { describe, expect, it, vi } from 'vitest'

// main.jsx: mounts <App/> inside a BrowserRouter on #root.
vi.mock('./App.jsx', () => ({
  default: () => <p>app root</p>,
}))

describe('main.jsx entry', () => {
  it('renders App into #root', async () => {
    document.body.innerHTML = '<div id="root"></div>'
    await act(async () => {
      await import('./main.jsx')
    })
    expect(await screen.findByText('app root')).toBeInTheDocument()
  })
})
