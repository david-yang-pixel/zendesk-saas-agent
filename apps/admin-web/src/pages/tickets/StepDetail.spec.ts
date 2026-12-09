import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, describe, expect, it, vi } from 'vitest'
import StepDetail from './StepDetail.vue'
import type { StepNode } from '../../lib/step-tree'
import { ADMIN_API_KEY, type AdminApiClient } from '../../api/client'
import type { TraceDetail } from '../../api/contracts'
import { fakeApi } from '../../test/fake-api'
import { textStep, thinkingStep, toolStep, traceDetail } from '../../test/trace-detail'

function mountDetail(detail: TraceDetail, node: StepNode, api: AdminApiClient = fakeApi()) {
  return mount(StepDetail, {
    props: { detail, node },
    attachTo: document.body,
    global: { provide: { [ADMIN_API_KEY as symbol]: api } },
  })
}

const toolNode = (stepIndex = 0): StepNode => ({ key: `tool-${stepIndex}`, kind: 'tool', stepIndex, round: 1 })
const overview: StepNode = { key: 'overview', kind: 'overview' }
const reply: StepNode = { key: 'reply', kind: 'reply' }
const logs: StepNode = { key: 'logs', kind: 'logs' }

const rows = (n: number) => Array.from({ length: n }, (_, i) => ({ id: i + 1, name: `row-${i + 1}` }))

afterEach(() => {
  document.body.innerHTML = ''
})

describe('StepDetail · tool', () => {
  it('shows the first 10 rows of a table result and expands the rest on request', async () => {
    const wrapper = mountDetail(traceDetail({ steps: [toolStep({ result: rows(25) })] }), toolNode())
    expect(wrapper.findAll('table.grid tbody tr')).toHaveLength(10)
    expect(wrapper.text()).toContain('展开全部 25 条')
    expect(wrapper.text()).toContain('结果 · 25')
    await wrapper.findAll('button').find((b) => b.text().includes('展开全部 25 条'))!.trigger('click')
    expect(wrapper.findAll('table.grid tbody tr')).toHaveLength(25)
    expect(wrapper.text()).not.toContain('展开全部')
    wrapper.unmount()
  })

  it('does not offer to expand a table that already fits', () => {
    const wrapper = mountDetail(traceDetail({ steps: [toolStep({ result: rows(3) })] }), toolNode())
    expect(wrapper.findAll('table.grid tbody tr')).toHaveLength(3)
    expect(wrapper.text()).not.toContain('展开全部')
    wrapper.unmount()
  })

  it('says 未记录工具名 in the title of a tool whose name was not recorded, outside monospace', () => {
    const wrapper = mountDetail(traceDetail({ steps: [toolStep({ toolName: null, display_name: null })] }), toolNode())
    const title = wrapper.get('.dt-title')
    expect(title.text()).toContain('未记录工具名')
    expect(title.find('.mono').exists()).toBe(false)
    wrapper.unmount()
  })

  it('keeps a recorded tool name in monospace', () => {
    const wrapper = mountDetail(traceDetail({ steps: [toolStep({ toolName: 'raw_name' })] }), toolNode())
    expect(wrapper.get('.dt-title .mono').text()).toBe('raw_name')
    wrapper.unmount()
  })

  it('shows 未知 when the tool has no status', () => {
    const wrapper = mountDetail(traceDetail({ steps: [toolStep({ status: null })] }), toolNode())
    expect(wrapper.find('.dt-sub').text()).toContain('未知')
    wrapper.unmount()
  })

  it('shows 未知 for a status it does not recognise', () => {
    const wrapper = mountDetail(traceDetail({ steps: [toolStep({ status: 'running' })] }), toolNode())
    expect(wrapper.find('.dt-sub').text()).toContain('未知')
    wrapper.unmount()
  })

  it.each([
    ['a string', 'plain text', 'plain text'],
    ['a number', 42, '42'],
    ['an image block', [{ type: 'image' }], 'image'],
    ['null', null, '—'],
    ['an empty array', [], '[]'],
  ])('renders %s as a result without throwing', (_name, result, expected) => {
    const wrapper = mountDetail(traceDetail({ steps: [toolStep({ result })] }), toolNode())
    const section = wrapper.findAll('.sec').find((s) => s.find('.sec-h').text().startsWith('结果'))!
    expect(section.text()).toContain(expected)
    wrapper.unmount()
  })

  it('renders string, missing and nested arguments without throwing', () => {
    for (const args of ['{"raw":1}', undefined, 7, { a: { b: [1, 2] } }]) {
      const wrapper = mountDetail(traceDetail({ steps: [toolStep({ arguments: args })] }), toolNode())
      expect(wrapper.find('pre.code').exists()).toBe(true)
      wrapper.unmount()
    }
  })

  it('switches the input between indented and single-line JSON', async () => {
    const wrapper = mountDetail(traceDetail({ steps: [toolStep({ arguments: { a: 1, b: [2] } })] }), toolNode())
    const input = () => wrapper.find('pre.code').text()
    expect(input()).toBe('{\n  "a": 1,\n  "b": [\n    2\n  ]\n}')
    await wrapper.findAll('button').find((b) => b.text() === '原始')!.trigger('click')
    expect(input()).toBe('{"a":1,"b":[2]}')
    wrapper.unmount()
  })

  it('shows the display name, call id and evidence ids, and hides absent rows', () => {
    const step = toolStep({ display_name: 'zendesk.get_ticket', call_id: 'call-9', evidence_ids: ['ev-1', 'ev-2'] })
    const wrapper = mountDetail(traceDetail({ steps: [step] }), toolNode())
    expect(wrapper.find('.dt-title').text()).toContain('zendesk.get_ticket')
    expect(wrapper.text()).toContain('call-9')
    expect(wrapper.text()).toContain('ev-1, ev-2')
    wrapper.unmount()

    const bare = mountDetail(traceDetail({ steps: [toolStep({ call_id: null, evidence_ids: [], service: '' })] }), toolNode())
    expect(bare.text()).not.toContain('调用编号')
    expect(bare.text()).not.toContain('证据编号')
    bare.unmount()
  })

  it('renders a 5,000-row result without throwing', () => {
    const wrapper = mountDetail(traceDetail({ steps: [toolStep({ result: rows(5_000) })] }), toolNode())
    expect(wrapper.findAll('table.grid tbody tr')).toHaveLength(10)
    expect(wrapper.text()).toContain('展开全部 5000 条')
    wrapper.unmount()
  })

  it('shows nothing, rather than throwing, when the node points at a missing step', () => {
    const wrapper = mountDetail(traceDetail(), toolNode(3))
    expect(wrapper.find('.dt-head').exists()).toBe(false)
    wrapper.unmount()
  })
})

describe('StepDetail · text steps', () => {
  it('shows the round and the original text of a thinking step', () => {
    const wrapper = mountDetail(traceDetail({ steps: [thinkingStep({ thinking: 'line 1\nline 2', round: 2 })] }), {
      key: 'thinking-0', kind: 'thinking', stepIndex: 0, round: 2,
    })
    expect(wrapper.find('.dt-title').text()).toBe('思考')
    expect(wrapper.find('.dt-sub').text()).toContain('第 2 轮')
    expect(wrapper.text()).toContain('line 1\nline 2')
    wrapper.unmount()
  })

  it('shows a text step as 说明, with no round line when it has none', () => {
    const wrapper = mountDetail(traceDetail({ steps: [textStep({ round: null })] }), {
      key: 'text-0', kind: 'text', stepIndex: 0, round: null,
    })
    expect(wrapper.find('.dt-title').text()).toBe('说明')
    expect(wrapper.find('.dt-sub').exists()).toBe(false)
    wrapper.unmount()
  })

  it('shows the whole customer message', () => {
    const wrapper = mountDetail(traceDetail({ customer_message: 'first\nsecond' }), { key: 'question', kind: 'question' })
    expect(wrapper.find('.dt-title').text()).toBe('客户提问')
    expect(wrapper.text()).toContain('first\nsecond')
    wrapper.unmount()
  })
})

describe('StepDetail · overview', () => {
  it('marks an internal draft as an internal note that was not sent to the customer', () => {
    const wrapper = mountDetail(
      traceDetail({ reply_kind: 'internal_draft', delivery: { channel: 'zendesk-internal-note', status: 'sent' } }),
      overview,
    )
    expect(wrapper.text()).toContain('仅内部备注，没有发给客户')
    expect(wrapper.text()).toContain('答复草稿')
    expect(wrapper.find('.reply.draft').exists()).toBe(true)
    wrapper.unmount()
  })

  it('shows a sent reply with its channel and no duration', () => {
    const wrapper = mountDetail(traceDetail(), overview)
    expect(wrapper.text()).toContain('已发给客户')
    expect(wrapper.text()).toContain('通过 Zendesk 网页 发送')
    expect(wrapper.text()).not.toContain('用时 1')
    wrapper.unmount()
  })

  it('translates the end reason, titles it by status, and shows an untranslated one raw', () => {
    const failed = mountDetail(traceDetail({ status: 'failed', error: 'processing_interrupted', final_reply: '', delivery: null }), overview)
    expect(failed.text()).toContain('处理失败')
    expect(failed.text()).toContain('处理被中断')
    expect(failed.text()).not.toContain('这次处理没有生成答复')
    failed.unmount()

    const other = mountDetail(traceDetail({ status: 'cancelled', error: 'some_new_code', final_reply: '', delivery: null }), overview)
    expect(other.text()).toContain('这次处理已取消')
    expect(other.text()).toContain('some_new_code')
    other.unmount()
  })

  it('says so when a finished run produced no reply and has no explanation', () => {
    const wrapper = mountDetail(traceDetail({ final_reply: '', delivery: null }), overview)
    expect(wrapper.text()).toContain('这次处理没有生成答复。')
    wrapper.unmount()
  })

  it('says a queued or running run has not produced anything, without claiming there is no reply', () => {
    const queued = mountDetail(traceDetail({ status: 'queued', final_reply: '', delivery: null }), overview)
    expect(queued.text()).toContain('还在排队，尚未开始处理。')
    expect(queued.text()).not.toContain('这次处理没有生成答复')
    queued.unmount()
    const running = mountDetail(traceDetail({ status: 'running', final_reply: '', delivery: null }), overview)
    expect(running.text()).toContain('Agent 正在处理，处理过程会在完成后显示。')
    running.unmount()
  })

  it('shows only the queued / processing sentence while a retried job still carries the old run record', () => {
    const stale = { final_reply: 'Old reply from the first attempt.', error: 'model_timeout', delivery: null }
    for (const [status, sentence] of [['queued', '还在排队，尚未开始处理。'], ['running', 'Agent 正在处理，处理过程会在完成后显示。']] as const) {
      const wrapper = mountDetail(traceDetail({ status, ...stale }), overview)
      const text = wrapper.text()
      expect(text).toContain(sentence)
      expect(text).not.toContain('Old reply from the first attempt.')
      expect(text).not.toContain('model_timeout')
      expect(wrapper.find('.reason').exists()).toBe(false)
      expect(wrapper.find('dl.kv').text()).not.toContain('model_timeout')
      wrapper.unmount()
    }
  })

  it('still shows the end reason and the reply once the run has finished', () => {
    const wrapper = mountDetail(
      traceDetail({ status: 'failed', final_reply: 'Draft reply', error: 'model_timeout' }), overview,
    )
    expect(wrapper.find('.reason').text()).toContain('model_timeout')
    expect(wrapper.text()).toContain('Draft reply')
    wrapper.unmount()
  })

  it('warns that the customer is waiting, or that a person has taken over', () => {
    const coverage = traceDetail().ticket_coverage
    const waiting = mountDetail(
      traceDetail({ ticket_coverage: { ...coverage, status: 'pending', pending_age_seconds: 540, human_takeover: false } }),
      overview,
    )
    expect(waiting.text()).toContain('客户最新的消息还没有答复，已等待 9 分钟。')
    waiting.unmount()
    const human = mountDetail(
      traceDetail({ ticket_coverage: { ...coverage, status: 'pending', pending_age_seconds: 540, human_takeover: true } }),
      overview,
    )
    expect(human.text()).toContain('人工已接管这张工单，Agent 不再答复。')
    human.unmount()
  })

  it('lists the details, with a dash where there is no data', () => {
    const wrapper = mountDetail(traceDetail({ requester_email: '', finished_at: null, model: '', delivery: null }), overview)
    const kv = wrapper.find('dl.kv')
    expect(kv.text()).toContain('客户邮箱')
    expect(kv.text()).toContain('job-42')
    const dd = (label: string) => {
      const dts = kv.findAll('dt')
      const i = dts.findIndex((dt) => dt.text() === label)
      return kv.findAll('dd')[i].text()
    }
    expect(dd('客户邮箱')).toBe('—')
    expect(dd('结束时间')).toBe('—')
    expect(dd('模型')).toBe('—')
    expect(dd('投递编号')).toBe('—')
    expect(dd('任务编号')).toBe('job-42')
    wrapper.unmount()
  })
})

describe('StepDetail · reply', () => {
  const uncertain = () =>
    traceDetail({ delivery: { channel: 'browser-relay', status: 'uncertain', delivery_id: 'd1' } })

  it('asks the operator to check Zendesk when delivery is uncertain', () => {
    const wrapper = mountDetail(uncertain(), reply)
    expect(wrapper.text()).toContain('不确定这条回复有没有发出去。请到 Zendesk 核对，再登记结果。')
    expect(wrapper.text()).not.toContain('通过 Zendesk 网页 发送')
    wrapper.unmount()
  })

  it('offers 登记结果 only when there is a delivery id', () => {
    const wrapper = mountDetail(traceDetail({ delivery: { status: 'uncertain' } }), reply)
    expect(wrapper.findAll('button').some((b) => b.text() === '登记结果')).toBe(false)
    wrapper.unmount()
  })

  it('requires a message id, calls resolveDeliveryByStaff, then emits changed', async () => {
    const api = fakeApi()
    const wrapper = mountDetail(uncertain(), reply, api)
    await wrapper.findAll('button').find((b) => b.text() === '登记结果')!.trigger('click')

    const dialog = document.body.querySelector('[role="dialog"]')!
    expect(dialog.textContent).toContain('请到 Zendesk 找到这条回复，填入它的消息 ID。登记后这张工单转为人工处理，Agent 不再答复。')
    const confirm = () => document.body.querySelector<HTMLButtonElement>('[data-confirm]')!
    expect(confirm().disabled).toBe(true)

    const input = document.body.querySelector<HTMLInputElement>('#dlg-input')!
    input.value = 'm1'
    input.dispatchEvent(new Event('input'))
    await flushPromises()
    expect(confirm().disabled).toBe(false)
    confirm().click()
    await flushPromises()

    expect(api.resolveDeliveryByStaff).toHaveBeenCalledWith('d1', 'm1')
    expect(wrapper.emitted('changed')).toHaveLength(1)
    expect(document.body.querySelector('[role="dialog"]')).toBeNull()
    wrapper.unmount()
  })

  it('keeps the dialog open and does not emit changed when registering fails', async () => {
    const resolveDeliveryByStaff = vi.fn(async () => { throw new Error('boom') })
    const wrapper = mountDetail(uncertain(), reply, fakeApi({ resolveDeliveryByStaff }))
    await wrapper.findAll('button').find((b) => b.text() === '登记结果')!.trigger('click')
    const input = document.body.querySelector<HTMLInputElement>('#dlg-input')!
    input.value = 'm1'
    input.dispatchEvent(new Event('input'))
    await flushPromises()
    document.body.querySelector<HTMLButtonElement>('[data-confirm]')!.click()
    await flushPromises()

    expect(wrapper.emitted('changed')).toBeUndefined()
    expect(document.body.querySelector('[role="dialog"]')).not.toBeNull()
    expect(document.body.querySelector<HTMLButtonElement>('[data-confirm]')!.disabled).toBe(false)
    wrapper.unmount()
  })

  it('shows only the delivery line when there is delivery info but no reply text', () => {
    const wrapper = mountDetail(traceDetail({ final_reply: '' }), reply)
    expect(wrapper.find('.reply').exists()).toBe(false)
    expect(wrapper.text()).toContain('通过 Zendesk 网页 发送')
    wrapper.unmount()
  })

  it('does not say "sent via" for a delivery that did not go out', () => {
    const wrapper = mountDetail(traceDetail({ delivery: { channel: 'browser-relay', status: 'abandoned' } }), reply)
    expect(wrapper.text()).toContain('没有发出')
    expect(wrapper.text()).not.toContain('发送')
    wrapper.unmount()
  })
})

describe('StepDetail · logs', () => {
  const lines = ['10:00 ticket #42 started', '10:01 ticket #421 started', '10:02 WARN ticket #42 slow']

  it('shows only this ticket’s lines by default and reads the last 200 lines', async () => {
    const api = fakeApi({ getLiveLogs: vi.fn(async () => ({ lines, total: 3, available: true })) })
    const wrapper = mountDetail(traceDetail(), logs, api)
    await flushPromises()
    expect(api.getLiveLogs).toHaveBeenCalledWith(200)
    const shown = wrapper.findAll('[data-log-line]').map((l) => l.text())
    expect(shown).toEqual(['10:00 ticket #42 started', '10:02 WARN ticket #42 slow'])
    expect(wrapper.text()).toContain('显示 2 行，共 3 行')
    wrapper.unmount()
  })

  it('offers all lines after the ticket filter is turned off', async () => {
    const wrapper = mountDetail(traceDetail(), logs, fakeApi({ getLiveLogs: vi.fn(async () => ({ lines, total: 3, available: true })) }))
    await flushPromises()
    await wrapper.find('[data-ticket-filter]').trigger('click')
    expect(wrapper.findAll('[data-log-line]')).toHaveLength(3)
    wrapper.unmount()
  })

  it('says there are no logs for the ticket, and lets the operator see all of them', async () => {
    const wrapper = mountDetail(
      traceDetail(),
      logs,
      fakeApi({ getLiveLogs: vi.fn(async () => ({ lines: ['10:00 ticket #7 started'], total: 1, available: true })) }),
    )
    await flushPromises()
    expect(wrapper.text()).toContain('最近 200 行里没有这张工单的日志')
    await wrapper.findAll('button').find((b) => b.text() === '查看全部日志')!.trigger('click')
    expect(wrapper.findAll('[data-log-line]')).toHaveLength(1)
    wrapper.unmount()
  })

  it('says no lines match when a keyword filters everything out', async () => {
    const wrapper = mountDetail(traceDetail(), logs, fakeApi({ getLiveLogs: vi.fn(async () => ({ lines, total: 3, available: true })) }))
    await flushPromises()
    await wrapper.find('input[type="search"]').setValue('nothing like this')
    expect(wrapper.text()).toContain('没有匹配的日志')
    wrapper.unmount()
  })

  it('filters by level', async () => {
    const wrapper = mountDetail(traceDetail(), logs, fakeApi({ getLiveLogs: vi.fn(async () => ({ lines, total: 3, available: true })) }))
    await flushPromises()
    await wrapper.find('select').setValue('warn')
    expect(wrapper.findAll('[data-log-line]').map((l) => l.text())).toEqual(['10:02 WARN ticket #42 slow'])
    wrapper.unmount()
  })

  it('says the logs cannot be read when the API reports them unavailable', async () => {
    const wrapper = mountDetail(
      traceDetail(),
      logs,
      fakeApi({ getLiveLogs: vi.fn(async () => ({ lines: [], total: 0, available: false })) }),
    )
    await flushPromises()
    expect(wrapper.text()).toContain('现在读不到处理进程的日志。')
    expect(wrapper.text()).not.toContain('没有这张工单的日志')
    wrapper.unmount()
  })

  it('shows an error with a retry when reading fails, and recovers on retry', async () => {
    const getLiveLogs = vi
      .fn()
      .mockRejectedValueOnce(new Error('network'))
      .mockResolvedValueOnce({ lines, total: 3, available: true })
    const wrapper = mountDetail(traceDetail(), logs, fakeApi({ getLiveLogs }))
    await flushPromises()
    expect(wrapper.find('.notice--error').exists()).toBe(true)
    await wrapper.findAll('button').find((b) => b.text() === '重试')!.trigger('click')
    await flushPromises()
    expect(wrapper.find('.notice--error').exists()).toBe(false)
    expect(wrapper.findAll('[data-log-line]')).toHaveLength(2)
    wrapper.unmount()
  })

  it('reads again on 刷新, and ignores an older response that arrives late', async () => {
    let resolveFirst: (v: { lines: string[]; total: number; available: boolean }) => void = () => {}
    const getLiveLogs = vi
      .fn()
      .mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve }))
      .mockResolvedValueOnce({ lines: ['new ticket #42 line'], total: 1, available: true })
    const wrapper = mountDetail(traceDetail(), logs, fakeApi({ getLiveLogs }))
    await wrapper.findAll('button').find((b) => b.text().includes('刷新'))!.trigger('click')
    await flushPromises()
    resolveFirst({ lines: ['old ticket #42 line'], total: 1, available: true })
    await flushPromises()
    expect(getLiveLogs).toHaveBeenCalledTimes(2)
    expect(wrapper.findAll('[data-log-line]').map((l) => l.text())).toEqual(['new ticket #42 line'])
    wrapper.unmount()
  })
})
