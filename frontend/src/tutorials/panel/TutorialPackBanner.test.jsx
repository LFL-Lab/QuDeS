import { afterEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { api } from '../../api/client.js'
import TutorialPackBanner from './TutorialPackBanner.jsx'

// The banner of the optional tutorial pack (backend/services/tutorial_pack.py): shown only by an installed app that
// lacks the pack, with Download when the release has an address and Install from file always.
const pack = { file: 'QuDeS-tutorials-1.0.0.zip', version: '1.0.0', bytes: 80e6, url: 'https://example.invalid/p.zip' }
const idle = { state: 'idle', done: 0, total: 0, error: null }

afterEach(() => vi.restoreAllMocks())

describe('TutorialPackBanner', () => {
  it('shows nothing in a source folder, once installed, or when the backend cannot say', async () => {
    for (const answer of [
      () => Promise.resolve({ needed: false, installed: true, pack: null, job: idle }),
      () => Promise.resolve({ needed: true, installed: true, pack, job: idle }),
      () => Promise.reject(new Error('404 Not Found')),
    ]) {
      const status = vi.spyOn(api.tutorials.pack, 'status').mockImplementation(answer)
      const { unmount } = render(<TutorialPackBanner />)
      await waitFor(() => expect(status).toHaveBeenCalled())
      expect(screen.queryByTestId('tutorial-pack')).toBeNull()
      unmount()
      status.mockRestore()
    }
  })

  it('offers the download and the install from a file', async () => {
    vi.spyOn(api.tutorials.pack, 'status').mockResolvedValue({ needed: true, installed: false, outdated: false, pack, job: idle })
    const download = vi.spyOn(api.tutorials.pack, 'download').mockRejectedValue(new Error('400 no network'))
    render(<TutorialPackBanner />)
    expect(await screen.findByText(/QuDeS-tutorials-1\.0\.0\.zip, 80 MB/)).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Download/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('400 no network')
    expect(download).toHaveBeenCalledTimes(1)

    const upload = vi.spyOn(api.tutorials.pack, 'upload').mockRejectedValue(new Error('400 its SHA-256 differs'))
    const file = new File(['zip'], 'QuDeS-tutorials-1.0.0.zip')
    fireEvent.change(screen.getByTestId('tutorial-pack-file'), { target: { files: [file] } })
    await waitFor(() => expect(upload).toHaveBeenCalledWith(file))
    expect(await screen.findByRole('alert')).toHaveTextContent('SHA-256 differs')
  })

  it('without an address it points to the release page', async () => {
    vi.spyOn(api.tutorials.pack, 'status').mockResolvedValue({
      needed: true, installed: false, outdated: true, pack: { ...pack, url: null }, job: idle,
    })
    render(<TutorialPackBanner />)
    expect(await screen.findByText(/installed is for another version/)).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Download/ })).toBeNull()
    expect(screen.getByText(/from the release page of QuDeS 1\.0\.0/)).toBeInTheDocument()
  })

  it('shows the download as it goes and its error', async () => {
    const downloading = { state: 'downloading', done: 20e6, total: 80e6, error: null }
    vi.spyOn(api.tutorials.pack, 'status')
      .mockResolvedValueOnce({ needed: true, installed: false, pack, job: downloading })
      .mockResolvedValue({ needed: true, installed: false, pack, job: { ...downloading, state: 'error', error: 'HTTP 404' } })
    render(<TutorialPackBanner />)
    expect(await screen.findByRole('button', { name: 'Downloading 20 MB of 80 MB' })).toBeDisabled()
    expect(await screen.findByRole('alert', {}, { timeout: 3000 })).toHaveTextContent('HTTP 404')
  })
})
