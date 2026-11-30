import { act, renderHook, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { api } from '../api/client.js'
import { gdsFixPlace, useDrcFixList } from './useDrcFixList.js'

// The DRC history and fix list a page keeps (the Design tab: beside the saved design; GDS 4 Fab: beside the GDS file, one
// list per cell): each result recorded once, whoever ran it; the list read again when the result is cleared.

const LIST = (id) => ({ latest: { id }, start: { id: 'a' }, runs: [], counts: { total: 0, open: 0, fixed: 0, new: 0 }, items: [] })
const drcOf = (over = {}) => ({ result: null, checked: null, ruleset: 'qpdk', ...over })
const PLACE = { directory: 'D:/p/chip', name: 'chip' }

afterEach(() => vi.restoreAllMocks())

describe('gdsFixPlace', () => {
  it('is the GDS file\'s folder and "<file>.<cell>"', () => {
    expect(gdsFixPlace('D:\\fab\\Chip7_v3.gds', 'TOP')).toEqual({ directory: 'D:\\fab', name: 'Chip7_v3.TOP' })
    expect(gdsFixPlace('/home/me/chip.oas', 'CHIP1')).toEqual({ directory: '/home/me', name: 'chip.CHIP1' })
    expect(gdsFixPlace(null, 'TOP')).toBeNull()
    expect(gdsFixPlace('D:/fab/a.gds', null)).toBeNull()
  })
})

describe('useDrcFixList', () => {
  it('records a check once and shows its list, with the result\'s markers', async () => {
    const record = vi.spyOn(api.drc, 'record').mockResolvedValue({ folder: 'f', id: 'r1', fix_list: LIST('r1') })
    vi.spyOn(api.drc, 'fixList').mockResolvedValue(LIST('r0'))
    const result = { markers: [{ rule: 'MET.W.1' }], ruleset: 'qpdk' }
    const { result: hook, rerender } = renderHook(({ drc }) => useDrcFixList(drc, PLACE), { initialProps: { drc: drcOf() } })
    await waitFor(() => expect(hook.current.list?.latest.id).toBe('r0')) // read on arrival
    rerender({ drc: drcOf({ result, checked: { ruleset: 'qpdk' } }) })
    await waitFor(() => expect(hook.current.list?.latest.id).toBe('r1'))
    expect(hook.current.markers).toBe(result.markers)
    await act(() => hook.current.record(result, 'qpdk')) // Save result's record of the same result
    expect(record).toHaveBeenCalledOnce()
    expect(record).toHaveBeenCalledWith({ directory: 'D:/p/chip', name: 'chip', ruleset: 'qpdk', result })
  })

  it('takes the rule set from the result when the page did not say what it checked', async () => {
    const record = vi.spyOn(api.drc, 'record').mockResolvedValue({ folder: 'f', id: 'r1', fix_list: LIST('r1') })
    vi.spyOn(api.drc, 'fixList').mockResolvedValue(LIST('r0'))
    renderHook(() => useDrcFixList(drcOf({ result: { markers: [], ruleset: 'lab' } }), PLACE))
    await waitFor(() => expect(record).toHaveBeenCalledWith(expect.objectContaining({ ruleset: 'lab' })))
  })

  it('keeps nothing for an unsaved design', async () => {
    const record = vi.spyOn(api.drc, 'record')
    const fixList = vi.spyOn(api.drc, 'fixList')
    const { result: hook } = renderHook(() => useDrcFixList(drcOf({ result: { markers: [] }, checked: { ruleset: 'ground' } }), null))
    expect(await hook.current.record({}, 'ground')).toBeNull()
    expect(record).not.toHaveBeenCalled()
    expect(fixList).not.toHaveBeenCalled()
    expect(hook.current.list).toBeNull()
  })

  it('a failed record shows why', async () => {
    vi.spyOn(api.drc, 'record').mockRejectedValue(new Error('disk full'))
    vi.spyOn(api.drc, 'fixList').mockResolvedValue(LIST('r0'))
    const { result: hook } = renderHook(() => useDrcFixList(drcOf({ result: { markers: [] }, checked: { ruleset: 'ground' } }), PLACE))
    await waitFor(() => expect(hook.current.error).toMatch(/disk full/))
  })

  it('Start again asks the backend for the list from the last check', async () => {
    vi.spyOn(api.drc, 'fixList').mockResolvedValue(LIST('r0'))
    const restart = vi.spyOn(api.drc, 'restartFixList').mockResolvedValue(LIST('r9'))
    const { result: hook } = renderHook(() => useDrcFixList(drcOf(), PLACE))
    await act(() => hook.current.restart())
    expect(restart).toHaveBeenCalledWith({ directory: 'D:/p/chip', name: 'chip', ruleset: 'qpdk' })
    expect(hook.current.list.latest.id).toBe('r9')
  })
})

describe('useDrcFixList, edge cases', () => {
  it('does not record the edit guard\'s checks', async () => {
    const record = vi.spyOn(api.drc, 'record').mockResolvedValue({ folder: 'f', id: 'r1', fix_list: LIST('r1') })
    vi.spyOn(api.drc, 'fixList').mockResolvedValue(LIST('r0'))
    renderHook(() => useDrcFixList(drcOf({ result: { markers: [] }, checked: { ruleset: 'qpdk', noRecord: true } }), PLACE))
    await new Promise((r) => setTimeout(r, 20))
    expect(record).not.toHaveBeenCalled()
  })

  it('records the shown check again in a new place and never shows the old place\'s list', async () => {
    const record = vi.spyOn(api.drc, 'record').mockImplementation(async (b) => ({ folder: 'f', id: b.directory, fix_list: LIST(b.directory) }))
    vi.spyOn(api.drc, 'fixList').mockResolvedValue(LIST('r0'))
    const result = { markers: [] }
    const drc = drcOf({ result, checked: { ruleset: 'qpdk' } })
    const { result: hook, rerender } = renderHook(({ place }) => useDrcFixList(drc, place), { initialProps: { place: PLACE } })
    await waitFor(() => expect(hook.current.list?.latest.id).toBe('D:/p/chip'))
    rerender({ place: { directory: 'E:/new', name: 'chip2' } }) // Save as
    await waitFor(() => expect(hook.current.list?.latest.id).toBe('E:/new'))
    expect(record).toHaveBeenCalledTimes(2)
  })

  it('keeps the last checked rule set\'s list after an edit clears the result', async () => {
    vi.spyOn(api.drc, 'record').mockResolvedValue({ folder: 'f', id: 'g1', fix_list: LIST('g1') })
    const fixList = vi.spyOn(api.drc, 'fixList').mockResolvedValue(LIST('g1'))
    const { rerender } = renderHook(({ drc }) => useDrcFixList(drc, PLACE),
      { initialProps: { drc: drcOf({ result: { markers: [] }, checked: { ruleset: 'ground' } }) } })
    rerender({ drc: drcOf() }) // an edit: no result, nothing checked
    await waitFor(() => expect(fixList).toHaveBeenLastCalledWith('D:/p/chip', 'chip', 'ground'))
    rerender({ drc: drcOf({ ruleset: 'lab' }) }) // another rule set picked: its list
    await waitFor(() => expect(fixList).toHaveBeenLastCalledWith('D:/p/chip', 'chip', 'lab'))
  })
})
