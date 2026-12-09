import { AdminApiHttpError } from '../api/client'
import { fakeApi } from '../test/fake-api'
import { clearAdminConfig, resetAdminConfigStore, useAdminConfig } from './useAdminConfig'

beforeEach(() => resetAdminConfigStore())

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((r) => { resolve = r })
  return { promise, resolve }
}

describe('useAdminConfig', () => {
  it('clearAdminConfig() forgets the snapshot and the load error, and drops a load still in flight', async () => {
    const late = deferred<Awaited<ReturnType<ReturnType<typeof fakeApi>['getConfig']>>>()
    const api = fakeApi()
    const store = useAdminConfig(api)
    await store.load()
    expect(store.snapshot.value).not.toBeNull()

    const inFlight = useAdminConfig(fakeApi({ getConfig: vi.fn(() => late.promise) })).load()
    clearAdminConfig()
    expect(store.snapshot.value).toBeNull()
    expect(store.loadError.value).toBe('')

    late.resolve(await fakeApi().getConfig())
    await inFlight
    expect(store.snapshot.value).toBeNull()
  })

  it('load() fills the shared snapshot', async () => {
    const api = fakeApi()
    const store = useAdminConfig(api)
    expect(store.snapshot.value).toBeNull()
    await store.load()
    expect(store.snapshot.value?.revision).toBe('rev-1')
    expect(store.loadError.value).toBe('')
  })

  it('load() keeps the error text instead of throwing', async () => {
    const api = fakeApi({ getConfig: vi.fn(async () => { throw new Error('boom') }) })
    const store = useAdminConfig(api)
    await store.load()
    expect(store.snapshot.value).toBeNull()
    expect(store.loadError.value).toBe('boom')
  })

  it('(a) setDesiredState saves the last saved config with the new state and adopts the returned revision', async () => {
    const base = await fakeApi().getConfig()
    const saveConfig = vi.fn(async ({ config }) => ({ ...base, revision: 'rev-2', config }))
    const api = fakeApi({ saveConfig })
    const store = useAdminConfig(api)
    await store.load()

    await store.setDesiredState('running')

    expect(saveConfig).toHaveBeenCalledTimes(1)
    expect(saveConfig).toHaveBeenCalledWith({
      expectedRevision: 'rev-1',
      config: { ...base.config, desiredState: 'running' },
    })
    expect(store.snapshot.value?.revision).toBe('rev-2')
    expect(store.snapshot.value?.config.desiredState).toBe('running')
  })

  it('(b) on 409 it reloads the config and rejects', async () => {
    const conflict = new AdminApiHttpError(409, '/api/config', 'stale revision')
    const api = fakeApi({ saveConfig: vi.fn(async () => { throw conflict }) })
    const store = useAdminConfig(api)
    await store.load()
    expect(api.getConfig).toHaveBeenCalledTimes(1)

    await expect(store.setDesiredState('running')).rejects.toBe(conflict)
    expect(api.getConfig).toHaveBeenCalledTimes(2)
    expect(store.snapshot.value?.config.desiredState).toBe('paused')
  })

  it('does not reload on other failures, and rejects with the original error', async () => {
    const failure = new AdminApiHttpError(500, '/api/config', 'down')
    const api = fakeApi({ saveConfig: vi.fn(async () => { throw failure }) })
    const store = useAdminConfig(api)
    await store.load()
    await expect(store.setDesiredState('running')).rejects.toBe(failure)
    expect(api.getConfig).toHaveBeenCalledTimes(1)
  })

  it('(c) after setDesiredState, save(draft) uses the new revision and keeps the draft', async () => {
    const base = await fakeApi().getConfig()
    let revision = 1
    const saveConfig = vi.fn(async ({ config }) => ({ ...base, revision: `rev-${++revision}`, config }))
    const store = useAdminConfig(fakeApi({ saveConfig }))
    await store.load()
    await store.setDesiredState('running')

    const saved = await store.save((latest) => ({ ...latest, maxToolRounds: 7 }))

    const draft = { ...base.config, desiredState: 'running' as const, maxToolRounds: 7 }
    expect(saveConfig).toHaveBeenLastCalledWith({ expectedRevision: 'rev-2', config: draft })
    expect(saved.revision).toBe('rev-3')
    expect(store.snapshot.value?.revision).toBe('rev-3')
    expect(store.snapshot.value?.config.maxToolRounds).toBe(7)
  })

  it('save() rethrows API errors and leaves the snapshot alone', async () => {
    const conflict = new AdminApiHttpError(409, '/api/config', 'stale revision')
    const store = useAdminConfig(fakeApi({ saveConfig: vi.fn(async () => { throw conflict }) }))
    await store.load()
    const before = store.snapshot.value
    await expect(store.save((latest) => latest)).rejects.toBe(conflict)
    expect(store.snapshot.value).toBe(before)
  })

  it('the store is shared between callers', async () => {
    const api = fakeApi()
    const a = useAdminConfig(api)
    const b = useAdminConfig(api)
    await a.load()
    expect(b.snapshot.value?.revision).toBe('rev-1')
  })

  it('a save issued while another is in flight waits and uses the revision the first one returned', async () => {
    const base = await fakeApi().getConfig()
    const first = deferred<void>()
    let revision = 1
    const saveConfig = vi.fn(async ({ config }) => {
      if (revision === 1) await first.promise
      return { ...base, revision: `rev-${++revision}`, config }
    })
    const store = useAdminConfig(fakeApi({ saveConfig }))
    await store.load()

    const rulesSave = store.save((latest) => ({ ...latest, maxToolRounds: 9 }))
    const toggle = store.setDesiredState('running')
    first.resolve()
    await Promise.all([rulesSave, toggle])

    expect(saveConfig.mock.calls[0][0].expectedRevision).toBe('rev-1')
    expect(saveConfig.mock.calls[1][0].expectedRevision).toBe('rev-2')
    // the toggle applies to what the rules save stored, so nothing is lost
    expect(saveConfig.mock.calls[1][0].config).toMatchObject({ maxToolRounds: 9, desiredState: 'running' })
  })

  it('a save issued while a run / pause change is in flight keeps that change', async () => {
    const base = await fakeApi().getConfig()
    const first = deferred<void>()
    let revision = 1
    const saveConfig = vi.fn(async ({ config }) => {
      if (revision === 1) await first.promise
      return { ...base, revision: `rev-${++revision}`, config }
    })
    const store = useAdminConfig(fakeApi({ saveConfig }))
    await store.load()

    const toggle = store.setDesiredState('running')
    const rulesSave = store.save((latest) => ({ ...latest, maxToolRounds: 9 }))
    first.resolve()
    await Promise.all([toggle, rulesSave])

    expect(saveConfig.mock.calls[1][0]).toMatchObject({
      expectedRevision: 'rev-2',
      config: { desiredState: 'running', maxToolRounds: 9 },
    })
    expect(store.snapshot.value?.config.desiredState).toBe('running')
  })

  it('a slow load that started before a save does not overwrite the saved snapshot', async () => {
    const base = await fakeApi().getConfig()
    const slow = deferred<typeof base>()
    const getConfig = vi.fn().mockResolvedValueOnce(base).mockReturnValueOnce(slow.promise)
    const saveConfig = vi.fn(async ({ config }) => ({ ...base, revision: 'rev-2', config }))
    const store = useAdminConfig(fakeApi({ getConfig, saveConfig }))
    await store.load()

    const staleLoad = store.load()
    await store.setDesiredState('running')
    slow.resolve(base)
    await staleLoad

    expect(store.snapshot.value?.revision).toBe('rev-2')
  })
})
