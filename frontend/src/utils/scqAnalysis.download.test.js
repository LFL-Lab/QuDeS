import { afterEach, describe, expect, it, vi } from 'vitest'
import { download, matrixRows } from './scqAnalysis.js'

// download(name, text, type) (utils/scqAnalysis.js): how every CSV button of the scqubits panel hands a file to the
// browser - the text becomes a Blob of the given type (CSV by default), a temporary object URL is made for it, a link
// with the file name is clicked, and the URL is released again. (The rest of scqAnalysis.js: scqAnalysis.test.js.)

afterEach(() => vi.restoreAllMocks())

describe('download', () => {
  it('clicks a link to a CSV blob with the file name, then releases the URL', async () => {
    const blobs = []
    URL.createObjectURL = vi.fn((b) => {
      blobs.push(b)
      return 'blob:qudes/1'
    })
    URL.revokeObjectURL = vi.fn()
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function () {
      expect(this.download).toBe('qr-sweep.csv')
      expect(this.href).toBe('blob:qudes/1')
    })
    download('qr-sweep.csv', 'x,y\n1,2\n')
    expect(click).toHaveBeenCalledTimes(1)
    expect(blobs[0].type).toBe('text/csv')
    expect(await blobs[0].text()).toBe('x,y\n1,2\n')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:qudes/1')
  })

  it('takes another media type', () => {
    let blob
    URL.createObjectURL = vi.fn((b) => {
      blob = b
      return 'blob:x'
    })
    URL.revokeObjectURL = vi.fn()
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {})
    download('h.json', '{}', 'application/json')
    expect(blob.type).toBe('application/json')
  })
})

describe('matrixRows defaults', () => {
  it('labels rows and columns with their index when no labels are given', () => {
    expect(matrixRows([[5, 6]])).toEqual({ header: ['', 0, 1], rows: [[0, 5, 6]] })
  })
})
