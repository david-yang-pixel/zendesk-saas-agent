import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import TicketsPage from './TicketsPage.vue'
import { ADMIN_API_KEY, AdminApiHttpError, type AdminApiClient } from '../api/client'
import type { TraceDetail, TraceListItem } from '../api/contracts'
import { useToast } from '../composables/useToast'
import { fakeApi } from '../test/fake-api'
import { installFakeMatchMedia } from '../test/match-media'
import { installMemoryStorage } from '../test/memory-storage'
import { toolStep, traceDetail } from '../test/trace-detail'
import { listItem } from '../test/trace-list-item'

interface Deferred<T> { promise: Promise<T>; resolve: (value: T) => void; reject: (error: unknown) => void }
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej })
  return { promise, resolve, reject }
}

const detailOf = (item: TraceListItem, patch: Partial<TraceDetail> = {}) =>
  traceDetail({ ticket_id: item.ticket_id, job_id: item.job_id, status: item.status, ...patch })

const mounted: VueWrapper[] = []
const originalMatchMedia = window.matchMedia

async function mountPage(api: AdminApiClient) {
  const wrapper = mount(TicketsPage, { attachTo: document.body, global: { provide: { [ADMIN_API_KEY as symbol]: api } } })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

/** An API whose list and detail answer from the given rows. */
function apiWith(items: TraceListItem[], overrides: Partial<AdminApiClient> = {}) {
  return fakeApi({
    getTraces: vi.fn(async () => ({ items, total: items.length })),
    getTrace: vi.fn(async (ticketId: number, jobId?: string) => {
      const item = items.find((candidate) => candidate.job_id === jobId) ?? items[0]
      return detailOf({ ...item, ticket_id: ticketId })
    }),
    ...overrides,
  })
}

const row = (wrapper: VueWrapper, job: string) => wrapper.get(`[data-job-id="${job}"]`)
const rowJobs = (wrapper: VueWrapper) => wrapper.findAll('[data-job-id]').map((r) => r.attributes('data-job-id'))
const headerTitle = (wrapper: VueWrapper) => wrapper.get('.head .t').text()
const selectedJob = (wrapper: VueWrapper) => wrapper.find('[data-job-id][aria-current="true"]').attributes('data-job-id')
const dialog = () => document.body.querySelector('[role="dialog"]')
const dialogButton = (which: 'confirm' | 'cancel') => document.body.querySelector<HTMLButtonElement>(`[role="dialog"] [data-${which}]`)!
const toastTexts = () => useToast().toasts.value.map((toast) => toast.message)

function press(key: string, target: Element | Window = window) {
  target.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
}

beforeEach(() => {
  installMemoryStorage()
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  const { toasts, dismiss } = useToast()
  toasts.value.forEach((toast) => dismiss(toast.id))
})

afterEach(() => {
  mounted.splice(0).forEach((wrapper) => wrapper.unmount())
  document.body.innerHTML = ''
  window.matchMedia = originalMatchMedia
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('TicketsPage · loading and selecting', () => {
  it('selects the first row on load and fetches its run', async () => {
    const items = [listItem(11), listItem(12)]
    const api = apiWith(items)
    const wrapper = await mountPage(api)
    expect(api.getTraces).toHaveBeenCalledWith({ query: '', status: 'all', days: 7 })
    expect(selectedJob(wrapper)).toBe('job-11')
    expect(api.getTrace).toHaveBeenCalledWith(11, 'job-11')
    expect(headerTitle(wrapper)).toBe('#11')
    expect(wrapper.get('nav.tree [aria-current="true"]').text()).toContain('概览')
  })

  it('shows the empty state on the right when nothing is selected', async () => {
    const wrapper = await mountPage(apiWith([]))
    expect(wrapper.text()).toContain('没有找到工单')
    expect(wrapper.text()).toContain('从左边选一张工单')
    expect(wrapper.find('.head').exists()).toBe(false)
  })

  it('shows a list failure with a retry that reloads the list', async () => {
    const getTraces = vi.fn()
      .mockRejectedValueOnce(new Error('list down'))
      .mockResolvedValue({ items: [listItem(1)], total: 1 })
    const wrapper = await mountPage(fakeApi({ getTraces, getTrace: vi.fn(async () => detailOf(listItem(1))) }))
    expect(wrapper.get('.list [role="alert"]').text()).toContain('list down')
    await wrapper.get('.list [role="alert"] button').trigger('click')
    await flushPromises()
    expect(wrapper.find('.list [role="alert"]').exists()).toBe(false)
    expect(selectedJob(wrapper)).toBe('job-1')
  })

  it('shows a red notice with a retry for a failed run, and leaves the list alone', async () => {
    const items = [listItem(1), listItem(2)]
    const getTrace = vi.fn()
      .mockRejectedValueOnce(new Error('detail down'))
      .mockResolvedValue(detailOf(items[0]))
    const wrapper = await mountPage(apiWith(items, { getTrace }))
    expect(rowJobs(wrapper)).toEqual(['job-1', 'job-2'])
    const notice = wrapper.get('.main [role="alert"]')
    expect(notice.text()).toContain('detail down')
    expect(wrapper.find('.treecol').exists()).toBe(false)
    expect(wrapper.find('.list [role="alert"]').exists()).toBe(false)
    await notice.get('button').trigger('click')
    await flushPromises()
    expect(getTrace).toHaveBeenCalledTimes(2)
    expect(headerTitle(wrapper)).toBe('#1')
  })

  it('starts on the overview again when another ticket is picked', async () => {
    const items = [
      listItem(1),
      listItem(2),
    ]
    const withTool = (item: TraceListItem) => detailOf(item, {
      steps: [toolStep({ round: 1 })],
      rounds: [{ round: 1, duration_ms: 1000, tool_call_count: 1, tool_calls: [{ call_id: 'call-1', tool_name: null, status: 'succeeded', duration_ms: 1800 }] }],
    })
    const api = apiWith(items, { getTrace: vi.fn(async (_id: number, job?: string) => withTool(items.find((i) => i.job_id === job)!)) })
    const wrapper = await mountPage(api)
    await wrapper.get('nav.tree .tn.l1').trigger('click')
    expect(wrapper.get('nav.tree [aria-current="true"]').text()).toContain('zendesk_get_ticket')
    await row(wrapper, 'job-2').trigger('click')
    await flushPromises()
    expect(wrapper.get('nav.tree [aria-current="true"]').text()).toContain('概览')
  })
})

describe('TicketsPage · search and filters', () => {
  it('waits 300 ms after the last keystroke and sends one request for the final text', async () => {
    const api = apiWith([listItem(1)])
    const wrapper = await mountPage(api)
    const search = wrapper.get('input[type="search"]')
    await search.setValue('ab')
    vi.advanceTimersByTime(200)
    await search.setValue('abc')
    vi.advanceTimersByTime(299)
    expect(api.getTraces).toHaveBeenCalledTimes(1)
    vi.advanceTimersByTime(1)
    await flushPromises()
    expect(api.getTraces).toHaveBeenCalledTimes(2)
    expect(api.getTraces).toHaveBeenLastCalledWith({ query: 'abc', status: 'all', days: 7 })
  })

  it('shows the answer to the last query when an earlier query answers late', async () => {
    const answers: Record<string, Deferred<{ items: TraceListItem[]; total: number }>> = { a: deferred(), ab: deferred() }
    const getTraces = vi.fn(({ query }: { query?: string } = {}) =>
      query ? answers[query].promise : Promise.resolve({ items: [listItem(1)], total: 1 }))
    const wrapper = await mountPage(fakeApi({ getTraces, getTrace: vi.fn(async () => detailOf(listItem(1))) }))
    const search = wrapper.get('input[type="search"]')
    await search.setValue('a')
    vi.advanceTimersByTime(300)
    await search.setValue('ab')
    vi.advanceTimersByTime(300)
    expect(getTraces).toHaveBeenCalledTimes(3)

    answers.ab.resolve({ items: [listItem(21)], total: 1 })
    await flushPromises()
    answers.a.resolve({ items: [listItem(31), listItem(32)], total: 2 })
    await flushPromises()
    expect(rowJobs(wrapper)).toEqual(['job-21'])
  })

  it('keeps a failed late answer for an old query from replacing the list', async () => {
    const stale = deferred<{ items: TraceListItem[]; total: number }>()
    const getTraces = vi.fn(({ query }: { query?: string } = {}) =>
      query === 'a' ? stale.promise : Promise.resolve({ items: [listItem(5)], total: 1 }))
    const wrapper = await mountPage(fakeApi({ getTraces, getTrace: vi.fn(async () => detailOf(listItem(5))) }))
    await wrapper.get('input[type="search"]').setValue('a')
    vi.advanceTimersByTime(300)
    await wrapper.get('input[type="search"]').setValue('')
    vi.advanceTimersByTime(300)
    await flushPromises()
    stale.reject(new Error('late failure'))
    await flushPromises()
    expect(wrapper.find('.list [role="alert"]').exists()).toBe(false)
    expect(rowJobs(wrapper)).toEqual(['job-5'])
  })

  it('selects the first result when the selected ticket is not in the new results', async () => {
    const getTraces = vi.fn(async ({ status }: { status?: string } = {}) =>
      status === 'failed' ? { items: [listItem(9, { status: 'failed' })], total: 1 } : { items: [listItem(1), listItem(2)], total: 2 })
    const api = fakeApi({ getTraces, getTrace: vi.fn(async (id: number, job?: string) => detailOf(listItem(id, { job_id: job }))) })
    const wrapper = await mountPage(api)
    await wrapper.get('select[data-filter="status"]').setValue('failed')
    await flushPromises()
    expect(getTraces).toHaveBeenLastCalledWith({ query: '', status: 'failed', days: 7 })
    expect(selectedJob(wrapper)).toBe('job-9')
    expect(headerTitle(wrapper)).toBe('#9')
  })

  it('sends no days when the range is all time, and remembers the choices', async () => {
    const api = apiWith([listItem(1)])
    const wrapper = await mountPage(api)
    await wrapper.get('select[data-filter="days"]').setValue('all')
    await flushPromises()
    expect(api.getTraces).toHaveBeenLastCalledWith({ query: '', status: 'all' })
    expect(localStorage.getItem('zd_tickets_days')).toBe('all')
    await wrapper.get('select[data-filter="status"]').setValue('queued')
    expect(localStorage.getItem('zd_tickets_status')).toBe('queued')
  })

  it('reads the saved filters back on the next visit', async () => {
    const first = apiWith([listItem(1)])
    const wrapper = await mountPage(first)
    await wrapper.get('select[data-filter="days"]').setValue('30')
    await wrapper.get('select[data-filter="status"]').setValue('failed')
    await flushPromises()
    wrapper.unmount()

    const second = apiWith([listItem(1)])
    const again = await mountPage(second)
    expect(second.getTraces).toHaveBeenCalledWith({ query: '', status: 'failed', days: 30 })
    expect((again.get('select[data-filter="days"]').element as HTMLSelectElement).value).toBe('30')
    expect((again.get('select[data-filter="status"]').element as HTMLSelectElement).value).toBe('failed')
  })

  it('falls back to all statuses and 7 days when what is saved makes no sense', async () => {
    localStorage.setItem('zd_tickets_status', 'bogus')
    localStorage.setItem('zd_tickets_days', '99')
    const api = apiWith([listItem(1)])
    await mountPage(api)
    expect(api.getTraces).toHaveBeenCalledWith({ query: '', status: 'all', days: 7 })
  })
})

describe('TicketsPage · fast switching', () => {
  it('shows the last ticket clicked even when an earlier one answers late', async () => {
    const items = [listItem(1), listItem(2), listItem(3)]
    const answers: Record<string, Deferred<TraceDetail>> = { 'job-2': deferred(), 'job-3': deferred() }
    const getTrace = vi.fn((_id: number, job?: string) => answers[job!]?.promise ?? Promise.resolve(detailOf(items[0])))
    const wrapper = await mountPage(apiWith(items, { getTrace }))
    expect(headerTitle(wrapper)).toBe('#1')

    await row(wrapper, 'job-2').trigger('click')
    await row(wrapper, 'job-3').trigger('click')
    expect(wrapper.find('.head').isVisible()).toBe(false)
    expect(wrapper.text()).toContain('正在读取处理详情')

    answers['job-3'].resolve(detailOf(items[2]))
    await flushPromises()
    answers['job-2'].resolve(detailOf(items[1]))
    await flushPromises()
    expect(headerTitle(wrapper)).toBe('#3')
    expect(selectedJob(wrapper)).toBe('job-3')
  })

  it('ignores a late failure for a ticket that is no longer selected', async () => {
    const items = [listItem(1), listItem(2)]
    const slow = deferred<TraceDetail>()
    const getTrace = vi.fn((_id: number, job?: string) => (job === 'job-2' ? slow.promise : Promise.resolve(detailOf(items[0]))))
    const wrapper = await mountPage(apiWith(items, { getTrace }))
    await row(wrapper, 'job-2').trigger('click')
    await row(wrapper, 'job-1').trigger('click')
    await flushPromises()
    slow.reject(new Error('too late'))
    await flushPromises()
    expect(wrapper.find('.main [role="alert"]').exists()).toBe(false)
    expect(headerTitle(wrapper)).toBe('#1')
  })
})

describe('TicketsPage · keyboard', () => {
  it('moves the selection with J / K and the arrow keys', async () => {
    const items = [listItem(1), listItem(2), listItem(3)]
    const api = apiWith(items)
    const wrapper = await mountPage(api)
    press('j')
    await flushPromises()
    expect(selectedJob(wrapper)).toBe('job-2')
    expect(api.getTrace).toHaveBeenLastCalledWith(2, 'job-2')
    press('ArrowDown')
    await flushPromises()
    expect(selectedJob(wrapper)).toBe('job-3')
    press('j')
    await flushPromises()
    expect(selectedJob(wrapper)).toBe('job-3')
    press('k')
    press('ArrowUp')
    await flushPromises()
    expect(selectedJob(wrapper)).toBe('job-1')
  })

  it('ignores the keys while a field has focus', async () => {
    const wrapper = await mountPage(apiWith([listItem(1), listItem(2)]))
    const search = wrapper.get('input[type="search"]')
    ;(search.element as HTMLInputElement).focus()
    press('j', search.element)
    await flushPromises()
    expect(selectedJob(wrapper)).toBe('job-1')
    const select = wrapper.get('select[data-filter="status"]')
    press('ArrowDown', select.element)
    await flushPromises()
    expect(selectedJob(wrapper)).toBe('job-1')
  })

  it('ignores the keys while a dialog is open', async () => {
    const wrapper = await mountPage(apiWith([listItem(1, { status: 'queued' }), listItem(2)]))
    await wrapper.get('[data-action="skip"]').trigger('click')
    expect(dialog()).not.toBeNull()
    press('j')
    await flushPromises()
    expect(selectedJob(wrapper)).toBe('job-1')
  })

  it('ignores the keys with a modifier held', async () => {
    const wrapper = await mountPage(apiWith([listItem(1), listItem(2)]))
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'j', metaKey: true }))
    await flushPromises()
    expect(selectedJob(wrapper)).toBe('job-1')
  })
})

describe('TicketsPage · actions (spec 6.1.6)', () => {
  it('retries a failed run without asking, refreshes both panes and keeps the selection', async () => {
    const items = [listItem(1), listItem(2, { status: 'failed' })]
    const api = apiWith(items)
    const wrapper = await mountPage(api)
    await row(wrapper, 'job-2').trigger('click')
    await flushPromises()
    expect(api.getTraces).toHaveBeenCalledTimes(1)
    expect(api.getTrace).toHaveBeenCalledTimes(2)

    await wrapper.get('[data-action="retry"]').trigger('click')
    await flushPromises()
    expect(dialog()).toBeNull()
    expect(api.retryJob).toHaveBeenCalledWith('job-2')
    expect(api.getTraces).toHaveBeenCalledTimes(2)
    expect(api.getTrace).toHaveBeenCalledTimes(3)
    expect(api.getTrace).toHaveBeenLastCalledWith(2, 'job-2')
    expect(selectedJob(wrapper)).toBe('job-2')
    expect(toastTexts()).toContain('#2 已重新排队')
  })

  it('keeps the other ticket selected when the user moved on before the refresh', async () => {
    const items = [listItem(1, { status: 'failed' }), listItem(2)]
    const refreshed = deferred<{ items: TraceListItem[]; total: number }>()
    const getTraces = vi.fn()
      .mockResolvedValueOnce({ items, total: 2 })
      .mockReturnValueOnce(refreshed.promise)
    const api = apiWith(items, { getTraces })
    const wrapper = await mountPage(api)
    await wrapper.get('[data-action="retry"]').trigger('click')
    await flushPromises()
    await row(wrapper, 'job-2').trigger('click')
    refreshed.resolve({ items, total: 2 })
    await flushPromises()
    expect(selectedJob(wrapper)).toBe('job-2')
    expect(headerTitle(wrapper)).toBe('#2')
  })

  it('still refreshes after a retry whose ticket was left while the request ran', async () => {
    const items = [listItem(1, { status: 'failed' }), listItem(2)]
    const retry = deferred<{ ok: boolean; message: string }>()
    const api = apiWith(items, { retryJob: vi.fn(() => retry.promise) })
    const wrapper = await mountPage(api)
    await wrapper.get('[data-action="retry"]').trigger('click')
    await row(wrapper, 'job-2').trigger('click')
    await flushPromises()
    expect(api.getTraces).toHaveBeenCalledTimes(1)
    retry.resolve({ ok: true, message: '' })
    await flushPromises()
    expect(api.getTraces).toHaveBeenCalledTimes(2)
    expect(selectedJob(wrapper)).toBe('job-2')
    expect(headerTitle(wrapper)).toBe('#2')
  })

  it('disables what the status does not allow and says why', async () => {
    const wrapper = await mountPage(apiWith([listItem(1, { status: 'completed' })]))
    const retry = wrapper.get('[data-action="retry"]')
    const skip = wrapper.get('[data-action="skip"]')
    expect(retry.attributes('disabled')).toBeDefined()
    expect(skip.attributes('disabled')).toBeDefined()
    expect(retry.element.parentElement?.getAttribute('title')).toBe('只有失败或已取消的运行可以重新处理')
    expect(skip.element.parentElement?.getAttribute('title')).toBe('只有排队中或失败的运行可以跳过')
    expect(wrapper.get('[data-action="escalate"]').attributes('disabled')).toBeUndefined()
  })

  it('disables the hand-over once a person has taken the ticket', async () => {
    const items = [listItem(1)]
    const takeover = { ...listItem(1).ticket_coverage, human_takeover: true }
    const api = apiWith(items, { getTrace: vi.fn(async () => detailOf(items[0], { ticket_coverage: takeover })) })
    const wrapper = await mountPage(api)
    expect(wrapper.get('[data-action="escalate"]').attributes('disabled')).toBeDefined()
  })

  it('skips only after a confirmation, then refreshes', async () => {
    const api = apiWith([listItem(1, { status: 'queued' })])
    const wrapper = await mountPage(api)
    await wrapper.get('[data-action="skip"]').trigger('click')
    expect(api.skipJob).not.toHaveBeenCalled()
    expect(dialog()?.textContent).toContain('跳过后，这次任务不会再被处理，状态记为已取消。')
    expect(dialogButton('confirm').className).toContain('danger')
    dialogButton('confirm').click()
    await flushPromises()
    expect(api.skipJob).toHaveBeenCalledWith('job-1')
    expect(dialog()).toBeNull()
    expect(toastTexts()).toContain('已跳过 #1')
    expect(api.getTraces).toHaveBeenCalledTimes(2)
  })

  it('does nothing when the confirmation is cancelled', async () => {
    const api = apiWith([listItem(1, { status: 'queued' })])
    const wrapper = await mountPage(api)
    await wrapper.get('[data-action="skip"]').trigger('click')
    dialogButton('cancel').click()
    await flushPromises()
    expect(dialog()).toBeNull()
    expect(api.skipJob).not.toHaveBeenCalled()
  })

  it('shows the spec message for a skip that is refused with 409, not the backend text', async () => {
    const skipJob = vi.fn(async () => { throw new AdminApiHttpError(409, '/api/traces/job-1/skip', 'Job is not queued or failed') })
    const api = apiWith([listItem(1, { status: 'queued' })], { skipJob })
    const wrapper = await mountPage(api)
    await wrapper.get('[data-action="skip"]').trigger('click')
    dialogButton('confirm').click()
    await flushPromises()
    expect(toastTexts()).toEqual(['这张工单的状态已经变了，请刷新后再看。'])
    expect(useToast().toasts.value[0].tone).toBe('fail')
    expect(dialog()).toBeNull()
  })

  it('a skip refused with 409 refreshes the list and the open run, so the new status shows', async () => {
    const items = [listItem(1, { status: 'queued' })]
    const skipJob = vi.fn(async () => {
      // Someone else cancelled it first.
      items[0] = listItem(1, { status: 'cancelled' })
      throw new AdminApiHttpError(409, '/api/traces/job-1/skip', 'Job is not queued or failed')
    })
    const api = apiWith(items, { skipJob })
    const wrapper = await mountPage(api)
    expect(wrapper.get('.head').text()).toContain('排队中')
    expect(api.getTraces).toHaveBeenCalledTimes(1)
    expect(api.getTrace).toHaveBeenCalledTimes(1)

    await wrapper.get('[data-action="skip"]').trigger('click')
    dialogButton('confirm').click()
    await flushPromises()

    expect(toastTexts()).toEqual(['这张工单的状态已经变了，请刷新后再看。'])
    expect(api.getTraces).toHaveBeenCalledTimes(2)
    expect(api.getTrace).toHaveBeenCalledTimes(2)
    expect(api.getTrace).toHaveBeenLastCalledWith(1, 'job-1')
    expect(wrapper.get('.head').text()).toContain('已取消')
    expect(selectedJob(wrapper)).toBe('job-1')
  })

  it('a plain refresh reloads the open run when its row now has another status', async () => {
    const items = [listItem(1, { status: 'queued' }), listItem(2)]
    const api = apiWith(items)
    const wrapper = await mountPage(api)
    expect(wrapper.get('.head').text()).toContain('排队中')
    expect(api.getTrace).toHaveBeenCalledTimes(1)

    items[0] = listItem(1, { status: 'failed' })
    await wrapper.get('[data-refresh]').trigger('click')
    await flushPromises()

    expect(api.getTrace).toHaveBeenCalledTimes(2)
    expect(api.getTrace).toHaveBeenLastCalledWith(1, 'job-1')
    expect(wrapper.get('.head').text()).toContain('失败')
    expect(selectedJob(wrapper)).toBe('job-1')
  })

  it('a plain refresh reloads the open run even when its row kept its status, so a takeover elsewhere shows', async () => {
    const items = [listItem(1), listItem(2)]
    let takenOver = false
    const api = apiWith(items, {
      getTrace: vi.fn(async (_ticketId: number, jobId?: string) => {
        const item = items.find((candidate) => candidate.job_id === jobId) ?? items[0]
        return detailOf(item, { ticket_coverage: { ...item.ticket_coverage, human_takeover: takenOver } })
      }),
    })
    const wrapper = await mountPage(api)
    expect(wrapper.get('[data-action="escalate"]').attributes('disabled')).toBeUndefined()

    takenOver = true
    await wrapper.get('[data-refresh]').trigger('click')
    await flushPromises()

    expect(api.getTraces).toHaveBeenCalledTimes(2)
    expect(api.getTrace).toHaveBeenCalledTimes(2)
    expect(api.getTrace).toHaveBeenLastCalledWith(1, 'job-1')
    expect(wrapper.get('[data-action="escalate"]').attributes('disabled')).toBeDefined()
    expect(selectedJob(wrapper)).toBe('job-1')
  })

  it('shows the spec message for a refused retry', async () => {
    const retryJob = vi.fn(async () => { throw new AdminApiHttpError(409, '/x', 'Ticket has human takeover') })
    const wrapper = await mountPage(apiWith([listItem(1, { status: 'failed' })], { retryJob }))
    await wrapper.get('[data-action="retry"]').trigger('click')
    await flushPromises()
    expect(toastTexts()).toEqual(['这张工单现在不能重新处理：可能已由人工接管、已有排队中的任务，或上一条答复的投递还没核对。'])
  })

  it('reports another failure with its reason', async () => {
    const retryJob = vi.fn(async () => { throw new Error('network down') })
    const wrapper = await mountPage(apiWith([listItem(1, { status: 'failed' })], { retryJob }))
    await wrapper.get('[data-action="retry"]').trigger('click')
    await flushPromises()
    expect(toastTexts()).toEqual(['重新处理失败：network down'])
  })

  it('keeps the dialog open and the button busy until the request settles', async () => {
    const pending = deferred<{ ok: boolean; message: string }>()
    const api = apiWith([listItem(1, { status: 'queued' })], { skipJob: vi.fn(() => pending.promise.then((r) => ({ ...r, job_id: 'job-1' }))) })
    const wrapper = await mountPage(api)
    await wrapper.get('[data-action="skip"]').trigger('click')
    dialogButton('confirm').click()
    await flushPromises()
    expect(dialog()).not.toBeNull()
    expect(dialogButton('confirm').disabled).toBe(true)
    expect(dialogButton('cancel').disabled).toBe(true)
    pending.resolve({ ok: true, message: '' })
    await flushPromises()
    expect(dialog()).toBeNull()
  })

  it('does not send a second retry while the first is running', async () => {
    const pending = deferred<{ ok: boolean; message: string }>()
    const api = apiWith([listItem(1, { status: 'failed' })], { retryJob: vi.fn(() => pending.promise) })
    const wrapper = await mountPage(api)
    const button = wrapper.get('[data-action="retry"]')
    await button.trigger('click')
    expect(button.attributes('disabled')).toBeDefined()
    await button.trigger('click')
    expect(api.retryJob).toHaveBeenCalledTimes(1)
    pending.resolve({ ok: true, message: '' })
    await flushPromises()
  })

  it('hands over after confirming with the cooldown wording, and says so', async () => {
    const api = apiWith([listItem(1)])
    const wrapper = await mountPage(api)
    await wrapper.get('[data-action="escalate"]').trigger('click')
    const text = dialog()?.textContent ?? ''
    expect(text).toContain('转人工后，Agent 不再答复这张工单。工单会加上 human_requested 标签，并通过飞书通知值班同事（同一张工单短时间内只通知一次）。客户不会收到自动回复。')
    dialogButton('confirm').click()
    await flushPromises()
    expect(api.escalateJob).toHaveBeenCalledWith('job-1')
    expect(toastTexts()).toContain('#1 已转人工')
    expect(api.getTrace).toHaveBeenCalledTimes(2)
  })

  it('treats a logged delivery result like a successful action', async () => {
    const items = [listItem(1)]
    const detail = detailOf(items[0], {
      final_reply: 'Hello',
      delivery: { channel: 'browser-relay', status: 'uncertain', delivery_id: 'dlv-1' },
    })
    const api = apiWith(items, { getTrace: vi.fn(async () => detail) })
    const wrapper = await mountPage(api)
    const reply = wrapper.findAll('nav.tree .tn').find((node) => node.text().startsWith('答复'))!
    await reply.trigger('click')
    const register = wrapper.findAll('button').find((button) => button.text() === '登记结果')!
    await register.trigger('click')
    const input = document.body.querySelector<HTMLInputElement>('[role="dialog"] input')!
    input.value = 'msg-1'
    input.dispatchEvent(new Event('input'))
    await flushPromises()
    dialogButton('confirm').click()
    await flushPromises()
    expect(api.resolveDeliveryByStaff).toHaveBeenCalledWith('dlv-1', 'msg-1')
    expect(api.getTraces).toHaveBeenCalledTimes(2)
    expect(api.getTrace).toHaveBeenCalledTimes(2)
    // The reply node stays selected: only a different ticket sends the tree back to the overview.
    expect(wrapper.get('nav.tree [aria-current="true"]').text()).toContain('答复')
  })
})

describe('TicketsPage · header', () => {
  it('shows what the run has and links to Zendesk in a new tab', async () => {
    const items = [listItem(3726)]
    const detail = detailOf(items[0], {
      requester_email: 'customer@acme.com',
      steps: [toolStep({ round: 1 })],
      rounds: [{ round: 1, duration_ms: 1000, tool_call_count: 1, tool_calls: [] }],
    })
    const wrapper = await mountPage(apiWith(items, { getTrace: vi.fn(async () => detail) }))
    const head = wrapper.get('.head')
    expect(head.text()).toContain('#3726')
    expect(head.text()).toContain('已完成')
    expect(head.text()).toContain('customer@acme.com')
    expect(head.text()).toContain('用时 25 秒')
    expect(head.text()).toContain('1 轮 · 1 次工具')
    const link = head.get('a')
    expect(link.attributes('href')).toBe('https://langgenius.zendesk.com/agent/tickets/3726')
    expect(link.attributes('target')).toBe('_blank')
    expect(link.attributes('rel')).toContain('noopener')
  })

  it('leaves out what has no data', async () => {
    const items = [listItem(5)]
    const detail = detailOf(items[0], { requester_email: '', duration_ms: null, created_at: '' })
    const wrapper = await mountPage(apiWith(items, { getTrace: vi.fn(async () => detail) }))
    const meta = wrapper.get('.head .m')
    expect(meta.text()).not.toContain('用时')
    expect(meta.text()).not.toContain('—')
    expect(meta.text()).not.toContain('轮')
  })

  it('shows no duration or counts for a run that has not finished', async () => {
    const items = [listItem(7, { status: 'running' })]
    const detail = detailOf(items[0], { duration_ms: 3000 })
    const wrapper = await mountPage(apiWith(items, { getTrace: vi.fn(async () => detail) }))
    expect(wrapper.get('.head .m').text()).not.toContain('用时')
    expect(wrapper.get('.head .m').text()).not.toContain('次工具')
  })
})

describe('TicketsPage · narrow screens', () => {
  it('shows the list or the run below 1024 px, with a way back', async () => {
    installFakeMatchMedia(900)
    const items = [listItem(1), listItem(2)]
    const wrapper = await mountPage(apiWith(items))
    // Opening the page does not switch to the run the first row was selected for.
    expect(wrapper.find('.list').isVisible()).toBe(true)
    expect(wrapper.find('.main').exists() && wrapper.get('.main').isVisible()).toBe(false)

    await row(wrapper, 'job-2').trigger('click')
    await flushPromises()
    expect(wrapper.get('.list').isVisible()).toBe(false)
    expect(wrapper.get('.main').isVisible()).toBe(true)
    expect(headerTitle(wrapper)).toBe('#2')

    const back = wrapper.get('[data-back]')
    expect(back.text()).toContain('返回列表')
    await back.trigger('click')
    expect(wrapper.get('.list').isVisible()).toBe(true)
    expect(wrapper.get('.main').isVisible()).toBe(false)
    expect(selectedJob(wrapper)).toBe('job-2')
  })

  it('shows all columns and no back button at 1024 px and wider', async () => {
    installFakeMatchMedia(1100)
    const wrapper = await mountPage(apiWith([listItem(1)]))
    expect(wrapper.get('.list').isVisible()).toBe(true)
    expect(wrapper.get('.main').isVisible()).toBe(true)
    expect(wrapper.find('[data-back]').exists()).toBe(false)
  })
})
