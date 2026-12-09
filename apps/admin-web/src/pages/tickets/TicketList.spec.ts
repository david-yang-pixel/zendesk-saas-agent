import { mount } from '@vue/test-utils'
import { afterEach, describe, expect, it } from 'vitest'
import TicketList from './TicketList.vue'
import type { TraceListItem, TraceStatusFilter } from '../../api/contracts'
import { listItem } from '../../test/trace-list-item'

function mountList(items: TraceListItem[], props: Record<string, unknown> = {}) {
  return mount(TicketList, {
    props: { items, selectedJobId: null, loading: false, error: '', query: '', status: 'all' as TraceStatusFilter, days: 7, ...props },
    attachTo: document.body,
  })
}

const pending = (patch: Record<string, unknown>) => ({
  ticket_coverage: { ...listItem(1).ticket_coverage, status: 'pending' as const, ...patch },
})

afterEach(() => {
  document.body.innerHTML = ''
})

describe('TicketList rows (spec 6.1.1)', () => {
  it('shows the ticket number, status and the first line of the customer message', () => {
    const wrapper = mountList([listItem(42, { customer_message: 'First line\nSecond line', status: 'failed' })])
    const row = wrapper.get('[data-job-id="job-42"]')
    expect(row.get('.no').text()).toBe('#42')
    expect(row.get('.st').text()).toBe('失败')
    expect(row.get('.st').classes()).toContain('fail')
    expect(row.get('.l2').text()).toBe('First line')
  })

  it('falls back to the reply preview, then to a grey note by status', () => {
    const wrapper = mountList([
      listItem(1, { customer_message: '', reply_preview: 'Preview text' }),
      listItem(2, { customer_message: '', status: 'queued' }),
      listItem(3, { customer_message: '', status: 'running' }),
      listItem(4, { customer_message: '  ', status: 'completed' }),
    ])
    const line = (job: string) => wrapper.get(`[data-job-id="${job}"] .l2`)
    expect(line('job-1').text()).toBe('Preview text')
    expect(line('job-2').text()).toBe('处理完成后显示内容')
    expect(line('job-3').text()).toBe('处理完成后显示内容')
    expect(line('job-4').text()).toBe('没有记录客户消息')
    expect(line('job-4').classes()).toContain('muted')
  })

  it('shows the wait in amber, or the human takeover in grey, for an unanswered ticket', () => {
    const wrapper = mountList([
      listItem(1, pending({ pending_age_seconds: 540 })),
      listItem(2, pending({ pending_age_seconds: 540, human_takeover: true })),
      listItem(3, pending({ pending_age_seconds: null })),
    ])
    expect(wrapper.get('[data-job-id="job-1"] .l3').text()).toBe('客户已等待 9 分钟')
    expect(wrapper.get('[data-job-id="job-1"] .l3').classes()).toContain('warn')
    expect(wrapper.get('[data-job-id="job-2"] .l3').text()).toBe('人工已接管')
    expect(wrapper.get('[data-job-id="job-2"] .l3').classes()).not.toContain('warn')
    // No age on record: say it is unanswered, but invent no number.
    expect(wrapper.get('[data-job-id="job-3"] .l3').text()).toBe('客户的消息还没有答复')
  })

  it('shows "customer asked for a person" for end reason human_request, but the wait wins', () => {
    const wrapper = mountList([
      listItem(1, { end_reason: 'human_request' }),
      listItem(2, { end_reason: 'human_request', ...pending({ pending_age_seconds: 120 }) }),
    ])
    expect(wrapper.get('[data-job-id="job-1"] .l3').text()).toBe('客户要求转人工')
    expect(wrapper.get('[data-job-id="job-2"] .l3').text()).toBe('客户已等待 2 分钟')
  })

  it('has no third line when there is nothing to say', () => {
    const wrapper = mountList([listItem(1)])
    expect(wrapper.find('.l3').exists()).toBe(false)
  })

  it('marks the selected row', () => {
    const wrapper = mountList([listItem(1), listItem(2)], { selectedJobId: 'job-2' })
    expect(wrapper.get('[data-job-id="job-2"]').classes()).toContain('on')
    expect(wrapper.get('[data-job-id="job-2"]').attributes('aria-current')).toBe('true')
    expect(wrapper.get('[data-job-id="job-1"]').classes()).not.toContain('on')
  })

  it('emits select with the item when a row is clicked', async () => {
    const items = [listItem(1), listItem(2)]
    const wrapper = mountList(items)
    await wrapper.get('[data-job-id="job-2"]').trigger('click')
    expect(wrapper.emitted('select')).toEqual([[items[1]]])
  })
})

describe('TicketList controls and states', () => {
  it('emits the typed query, the chosen status and the chosen time range', async () => {
    const wrapper = mountList([listItem(1)])
    await wrapper.get('input[type="search"]').setValue('abc')
    await wrapper.get('select[data-filter="status"]').setValue('failed')
    await wrapper.get('select[data-filter="days"]').setValue('all')
    await wrapper.get('select[data-filter="days"]').setValue('30')
    expect(wrapper.emitted('update:query')).toEqual([['abc']])
    expect(wrapper.emitted('update:status')).toEqual([['failed']])
    expect(wrapper.emitted('update:days')).toEqual([[null], [30]])
  })

  it('labels the one-day range as a rolling 24 hours, not as today', () => {
    const wrapper = mountList([])
    const options = wrapper.findAll('select[data-filter="days"] option').map((option) => [option.attributes('value'), option.text()])
    expect(options[0]).toEqual(['1', '最近 24 小时'])
    expect(wrapper.get('select[data-filter="days"]').text()).not.toContain('今天')
  })

  it('shows the current filters', () => {
    const wrapper = mountList([], { status: 'completed', days: null, query: 'xyz' })
    expect((wrapper.get('select[data-filter="status"]').element as HTMLSelectElement).value).toBe('completed')
    expect((wrapper.get('select[data-filter="days"]').element as HTMLSelectElement).value).toBe('all')
    expect((wrapper.get('input[type="search"]').element as HTMLInputElement).value).toBe('xyz')
  })

  it('emits refresh from the refresh button', async () => {
    const wrapper = mountList([listItem(1)])
    await wrapper.get('[data-refresh]').trigger('click')
    expect(wrapper.emitted('refresh')).toHaveLength(1)
  })

  it('shows loading only while there is nothing to show yet', () => {
    expect(mountList([], { loading: true }).text()).toContain('正在读取工单')
    const withRows = mountList([listItem(1)], { loading: true })
    expect(withRows.text()).not.toContain('正在读取工单')
    expect(withRows.find('[data-job-id="job-1"]').exists()).toBe(true)
  })

  it('says so when there are no tickets', () => {
    expect(mountList([]).text()).toContain('没有找到工单')
  })

  it('shows a failure with a retry button, and no empty state', async () => {
    const wrapper = mountList([], { error: 'boom' })
    expect(wrapper.get('[role="alert"]').text()).toContain('读取工单失败：boom')
    expect(wrapper.text()).not.toContain('没有找到工单')
    await wrapper.get('[role="alert"] button').trigger('click')
    expect(wrapper.emitted('retry')).toHaveLength(1)
  })
})
