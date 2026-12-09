import { describe, expect, it, vi } from 'vitest'
import { fakeApi } from './fake-api'

describe('fakeApi', () => {
  it('resolves neutral data from spy methods', async () => {
    const api = fakeApi()

    expect((await api.getConfig()).revision).toBe('rev-1')
    expect((await api.getConfig()).config.desiredState).toBe('paused')
    expect(await api.getLiveLogs()).toEqual({ lines: [], total: 0, available: true })
    expect(await api.getTraces()).toEqual({ items: [], total: 0 })
    expect(vi.isMockFunction(api.getSkills)).toBe(true)
  })

  it('lets a test override single methods', async () => {
    const getSkills = vi.fn(async () => [])
    const api = fakeApi({ getSkills })

    await api.getSkills()

    expect(getSkills).toHaveBeenCalledOnce()
  })
})
