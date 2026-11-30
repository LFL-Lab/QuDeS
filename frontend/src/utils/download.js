/**
 * Hands text to the browser as a downloaded file, by clicking a temporary object-URL link.
 *
 * @param {string} name The file name.
 * @param {string} text The file contents.
 * @param {string} [type='text/csv'] The MIME type.
 */
export function download(name, text, type = 'text/csv') {
  const url = URL.createObjectURL(new Blob([text], { type }))
  const link = document.createElement('a')
  link.href = url
  link.download = name
  link.click()
  URL.revokeObjectURL(url)
}
