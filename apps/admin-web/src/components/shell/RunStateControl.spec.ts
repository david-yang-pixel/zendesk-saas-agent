import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { AdminApiHttpError, ADMIN_API_KEY, type AdminApiClient } from '../../api/client'
import { resetAdminConfigStore } from '../../composables/useAdminConfig'
import { useToast } from '../../composables/useToast'
import { fakeApi } from '../../test/fake-api'
import type { AdminConfigSnapshot, AgentDesiredState } from '../../types'
import ConfirmDialog from '../ConfirmDialog.vue'
import RunStateControl from './RunStateControl.vue'

const CONFLICT_MESSAGE = '配置已被其他人修改，已重新读取，请再试一次。'

async function snapshotWith(state: AgentDesiredState): Promise<AdminConfigSnapshot> {
  const base = await fakeApi().getConfig()
  return { ...base, config: { ...base.config, desiredState: state } }
}

async function runningApi(overrides: Partial<AdminApiClient> = {}) {
  const snapshot = await snapshotWith('running')
  return fakeApi({ getConfig: vi.fn(async () => snapshot), ...overrides })
}

const mounted: VueWrapper[] = []
async function mountControl(api: AdminApiClient) {
  const wrapper = mount(RunStateControl, { global: { provide: { [ADMIN_API_KEY as symbol]: api } }, attachTo: document.body })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

const confirmButton = () => document.body.querySelector<HTMLButtonElement>('[data-confirm]')!
const cancelButton = () => document.body.querySelector<HTMLButtonElement>('[data-cancel]')!
const dialog = (wrapper: VueWrapper) => wrapper.findComponent(ConfirmDialog)
const toasts = () => useToast().toasts.value

async function choose(wrapper: VueWrapper, state: AgentDesiredState) {
  await wrapper.get('[data-run-trigger]').trigger('click')
  await wrapper.get(`[data-run-option="${state}"]`).trigger('click')
}

function deferred<T>() {
  let resolve!: (value: T) => void
  let reject!: (reason: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

beforeEach(() => {
  resetAdminConfigStore()
  for (const toast of [...toasts()]) useToast().dismiss(toast.id)
})

afterEach(() => {
  while (mounted.length) mounted.pop()!.unmount()
  document.body.innerHTML = ''
})

describe('RunStateControl', () => {
  it('shows the real state: green 运行中 or red 已暂停', async () => {
    const running = await mountControl(await runningApi())
    expect(running.get('[data-run-trigger]').text()).toBe('运行中')
    expect(running.get('[data-run-trigger] .dot').classes()).toContain('ok')

    resetAdminConfigStore()
    const paused = await mountControl(fakeApi())
    expect(paused.get('[data-run-trigger]').text()).toBe('已暂停')
    expect(paused.get('[data-run-trigger] .dot').classes()).toContain('fail')
  })

  it('lists both choices with their explanation', async () => {
    const wrapper = await mountControl(await runningApi())
    await wrapper.get('[data-run-trigger]').trigger('click')
    expect(wrapper.get('[data-run-option="running"]').text()).toContain('新来的客户消息会交给 Agent 处理。')
    expect(wrapper.get('[data-run-option="paused"]').text()).toContain(
      '新来的客户消息不会交给 Agent。已经在排队或处理中的工单会继续完成。',
    )
  })

  it('choosing 暂停 opens a confirm dialog with a danger button; cancelling calls no API', async () => {
    const api = await runningApi()
    const wrapper = await mountControl(api)

    await choose(wrapper, 'paused')
    expect(dialog(wrapper).props('open')).toBe(true)
    expect(dialog(wrapper).props('danger')).toBe(true)
    expect(confirmButton().classList.contains('danger')).toBe(true)

    cancelButton().click()
    await flushPromises()
    expect(dialog(wrapper).props('open')).toBe(false)
    expect(api.saveConfig).not.toHaveBeenCalled()
    expect(wrapper.get('[data-run-trigger]').text()).toBe('运行中')
  })

  it('confirming saves desiredState paused and shows the toast 已暂停', async () => {
    const api = await runningApi()
    const wrapper = await mountControl(api)
    const before = (await api.getConfig()).config

    await choose(wrapper, 'paused')
    confirmButton().click()
    await flushPromises()

    expect(api.saveConfig).toHaveBeenCalledTimes(1)
    expect(api.saveConfig).toHaveBeenCalledWith({
      expectedRevision: 'rev-1',
      config: { ...before, desiredState: 'paused' },
    })
    expect(toasts().map((toast) => [toast.message, toast.tone])).toEqual([['已暂停', 'ok']])
    expect(wrapper.get('[data-run-trigger]').text()).toBe('已暂停')
    expect(dialog(wrapper).props('open')).toBe(false)
  })

  it('resuming asks with a normal button and says 已恢复运行', async () => {
    const wrapper = await mountControl(fakeApi())
    await choose(wrapper, 'running')
    expect(dialog(wrapper).props('danger')).toBeFalsy()
    expect(dialog(wrapper).props('message')).toBe('新来的客户消息会交给 Agent 处理。')

    confirmButton().click()
    await flushPromises()
    expect(toasts().map((toast) => toast.message)).toEqual(['已恢复运行'])
    expect(wrapper.get('[data-run-trigger]').text()).toBe('运行中')
  })

  it('choosing the state it is already in does nothing', async () => {
    const wrapper = await mountControl(await runningApi())
    await choose(wrapper, 'running')
    expect(dialog(wrapper).props('open')).toBe(false)
  })

  it('keeps the dialog open and busy until the request settles', async () => {
    const pending = deferred<AdminConfigSnapshot>()
    const api = await runningApi({ saveConfig: vi.fn(() => pending.promise) })
    const wrapper = await mountControl(api)

    await choose(wrapper, 'paused')
    confirmButton().click()
    await flushPromises()
    expect(dialog(wrapper).props('open')).toBe(true)
    expect(dialog(wrapper).props('busy')).toBe(true)
    expect(toasts()).toHaveLength(0)

    pending.resolve({ ...(await snapshotWith('paused')), revision: 'rev-2' })
    await flushPromises()
    expect(dialog(wrapper).props('open')).toBe(false)
  })

  it('on a 500 the label stays 运行中 and the reason is shown as a failure', async () => {
    const api = await runningApi({
      saveConfig: vi.fn(async () => { throw new AdminApiHttpError(500, '/api/config', 'upstream exploded') }),
    })
    const wrapper = await mountControl(api)

    await choose(wrapper, 'paused')
    confirmButton().click()
    await flushPromises()

    expect(wrapper.get('[data-run-trigger]').text()).toBe('运行中')
    expect(toasts()).toHaveLength(1)
    expect(toasts()[0].tone).toBe('fail')
    expect(toasts()[0].message).toContain('upstream exploded')
    expect(dialog(wrapper).props('open')).toBe(false)
  })

  it('on a 409 it reads the config again and shows the conflict message', async () => {
    const api = await runningApi({
      saveConfig: vi.fn(async () => { throw new AdminApiHttpError(409, '/api/config', 'revision mismatch') }),
    })
    const wrapper = await mountControl(api)
    expect(api.getConfig).toHaveBeenCalledTimes(1)

    await choose(wrapper, 'paused')
    await flushPromises()
    // Opening the menu read it once; the confirmed change hits the 409 and reads again.
    expect(api.getConfig).toHaveBeenCalledTimes(2)
    confirmButton().click()
    await flushPromises()

    expect(api.getConfig).toHaveBeenCalledTimes(3)
    expect(toasts().map((toast) => [toast.message, toast.tone])).toEqual([[CONFLICT_MESSAGE, 'fail']])
    expect(wrapper.get('[data-run-trigger]').text()).toBe('运行中')
  })

  it('on a 409 whose re-read fails it says so with the error, and never claims 已重新读取', async () => {
    const snapshot = await snapshotWith('running')
    const getConfig = vi.fn<AdminApiClient['getConfig']>()
    getConfig.mockResolvedValueOnce(snapshot) // mount
    getConfig.mockResolvedValueOnce(snapshot) // menu opened
    getConfig.mockRejectedValueOnce(new Error('offline')) // re-read after the 409
    const api = fakeApi({
      getConfig,
      saveConfig: vi.fn(async () => { throw new AdminApiHttpError(409, '/api/config', 'revision mismatch') }),
    })
    const wrapper = await mountControl(api)

    await choose(wrapper, 'paused')
    await flushPromises()
    confirmButton().click()
    await flushPromises()

    expect(toasts()).toHaveLength(1)
    expect(toasts()[0].tone).toBe('fail')
    expect(toasts()[0].message).toBe('运行状态已被其他人修改，重新读取失败：offline')
    expect(toasts()[0].message).not.toContain('已重新读取')
    expect(wrapper.get('[data-run-trigger]').text()).toBe('状态未知')
  })

  it('opening the menu reads the config again', async () => {
    const api = await runningApi()
    const wrapper = await mountControl(api)
    expect(api.getConfig).toHaveBeenCalledTimes(1)

    await wrapper.get('[data-run-trigger]').trigger('click')
    await flushPromises()
    expect(api.getConfig).toHaveBeenCalledTimes(2)

    // Closing the menu again reads nothing.
    await wrapper.get('[data-run-trigger]').trigger('click')
    await flushPromises()
    expect(api.getConfig).toHaveBeenCalledTimes(2)
  })

  it('a failed read after an earlier success says 状态未知 instead of showing the old state', async () => {
    const snapshot = await snapshotWith('running')
    const getConfig = vi.fn<AdminApiClient['getConfig']>()
    getConfig.mockResolvedValueOnce(snapshot)
    getConfig.mockRejectedValueOnce(new Error('offline'))
    const wrapper = await mountControl(fakeApi({ getConfig }))
    expect(wrapper.get('[data-run-trigger]').text()).toBe('运行中')

    await wrapper.get('[data-run-trigger]').trigger('click')
    await flushPromises()

    expect(wrapper.get('[data-run-trigger]').text()).toBe('状态未知')
    expect(wrapper.text()).not.toContain('运行中')
    expect(wrapper.find('[data-run-option]').exists()).toBe(false)
    expect(wrapper.find('[data-run-retry]').exists()).toBe(true)
  })

  it('when the config cannot be read it says 状态未知, never 运行中, and can retry', async () => {
    const snapshot = await snapshotWith('running')
    const getConfig = vi.fn<AdminApiClient['getConfig']>()
    getConfig.mockRejectedValueOnce(new Error('offline')) // mount
    getConfig.mockRejectedValueOnce(new Error('offline')) // menu opened
    getConfig.mockResolvedValue(snapshot)
    const wrapper = await mountControl(fakeApi({ getConfig }))

    expect(wrapper.get('[data-run-trigger]').text()).toBe('状态未知')
    expect(wrapper.text()).not.toContain('运行中')
    expect(wrapper.get('[data-run-trigger] .dot').classes()).toContain('idle')

    await wrapper.get('[data-run-trigger]').trigger('click')
    await flushPromises()
    expect(wrapper.find('[data-run-option]').exists()).toBe(false)
    await wrapper.get('[data-run-retry]').trigger('click')
    await flushPromises()

    expect(getConfig).toHaveBeenCalledTimes(3)
    expect(wrapper.get('[data-run-trigger]').text()).toBe('运行中')
  })

  it('does not claim a state while the first read is still running', async () => {
    const pending = deferred<AdminConfigSnapshot>()
    const wrapper = await mountControl(fakeApi({ getConfig: vi.fn(() => pending.promise) }))
    expect(wrapper.get('[data-run-trigger]').text()).toBe('读取中…')
    pending.resolve(await snapshotWith('running'))
    await flushPromises()
    expect(wrapper.get('[data-run-trigger]').text()).toBe('运行中')
  })

  it('requestChange() lets the paused banner open the same dialog', async () => {
    const wrapper = await mountControl(fakeApi())
    ;(wrapper.vm as unknown as { requestChange(state: AgentDesiredState): void }).requestChange('running')
    await flushPromises()
    expect(dialog(wrapper).props('open')).toBe(true)
    expect(dialog(wrapper).props('confirmLabel')).toBe('恢复运行')
  })

  it('closes the menu on Esc and on an outside click', async () => {
    const wrapper = await mountControl(await runningApi())
    await wrapper.get('[data-run-trigger]').trigger('click')
    expect(wrapper.find('[role="menu"]').exists()).toBe(true)
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)

    await wrapper.get('[data-run-trigger]').trigger('click')
    document.body.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }))
    await flushPromises()
    expect(wrapper.find('[role="menu"]').exists()).toBe(false)
  })
})
