import { describe, expect, it } from 'vitest'
import { anyErrorText, apiErrorText, stripStatus, stripStatusLoose } from './errors.js'

describe('API error text', () => {
  it('strips a leading status code and one space', () => {
    expect(stripStatus('404 No job')).toBe('No job')
    expect(stripStatus('404\tNo job')).toBe('404\tNo job')
    expect(stripStatus('No job 404 ')).toBe('No job 404 ')
  })

  it('the loose form takes any one whitespace character after the code', () => {
    expect(stripStatusLoose('400 Bad')).toBe('Bad')
    expect(stripStatusLoose('400\nBad')).toBe('Bad')
    expect(stripStatusLoose('400  Bad')).toBe(' Bad')
  })

  it('apiErrorText reads an Error message', () => {
    expect(apiErrorText(new Error('500 boom'))).toBe('boom')
    expect(() => apiErrorText(null)).toThrow(TypeError)
  })

  it('anyErrorText takes any rejected value', () => {
    expect(anyErrorText(new Error('500 boom'))).toBe('boom')
    expect(anyErrorText('409 busy')).toBe('busy')
    expect(anyErrorText(null)).toBe('null')
    expect(anyErrorText(new Error(''))).toBe('Error')
  })
})
