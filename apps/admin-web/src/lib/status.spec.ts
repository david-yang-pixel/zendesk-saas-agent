import { useI18n } from '../composables/useI18n'
import {
  channelLabel,
  deliveryView,
  isInProgress,
  jobStatusView,
  toolStatusView,
} from './status'

const { t, setLocale } = useI18n()
beforeAll(() => setLocale('zh-CN'))

describe('jobStatusView (spec 5.5)', () => {
  it.each([
    ['queued', '排队中', 'idle'],
    ['claimed', '处理中', 'run'],
    ['sandbox_creating', '处理中', 'run'],
    ['running', '处理中', 'run'],
    ['finalizing', '处理中', 'run'],
    ['completed', '已完成', 'ok'],
    ['awaiting_customer', '等待客户回复', 'idle'],
    ['human_takeover', '人工接管', 'idle'],
    ['failed', '失败', 'fail'],
    ['cancelled', '已取消', 'idle'],
  ])('%s → %s (%s)', (status, label, tone) => {
    expect(jobStatusView(status, t)).toEqual({ label, tone })
  })

  it('keeps the raw text of an unknown status, in grey', () => {
    expect(jobStatusView('weird_state', t)).toEqual({ label: 'weird_state', tone: 'idle' })
  })
})

describe('toolStatusView (spec 5.5)', () => {
  it('maps succeeded and failed, everything else is 未知', () => {
    expect(toolStatusView('succeeded', t)).toEqual({ label: '成功', tone: 'ok' })
    expect(toolStatusView('failed', t)).toEqual({ label: '失败', tone: 'fail' })
    expect(toolStatusView('running', t)).toEqual({ label: '未知', tone: 'idle' })
    expect(toolStatusView('unknown', t)).toEqual({ label: '未知', tone: 'idle' })
    expect(toolStatusView(null, t)).toEqual({ label: '未知', tone: 'idle' })
  })
})

describe('deliveryView (spec 6.1.3)', () => {
  const view = (status: string) => deliveryView({ status }, 'public', true, t)

  it.each([
    ['sent', '已发给客户', 'ok'],
    ['confirmed', '已发给客户', 'ok'],
    ['staff_handled', '已由人工登记', 'idle'],
    ['pending', '正在发送', 'run'],
    ['attempted', '正在发送', 'run'],
    ['attempting', '正在发送', 'run'],
    ['uncertain', '不确定是否发出', 'warn'],
    ['ambiguous', '不确定是否发出', 'warn'],
    ['reserved', '没有发出', 'idle'],
    ['abandoned', '没有发出', 'idle'],
    ['cancelled', '没有发出', 'idle'],
  ])('%s → %s (%s)', (status, label, tone) => {
    expect(view(status)).toEqual({ label, tone })
  })

  it('keeps the raw text of an unknown delivery status, in grey', () => {
    expect(view('mystery')).toEqual({ label: 'mystery', tone: 'idle' })
  })

  it('an internal draft is always 仅内部备注 (warn), whatever the delivery status', () => {
    expect(deliveryView({ status: 'sent' }, 'internal_draft', true, t)).toEqual({ label: '仅内部备注', tone: 'warn' })
    expect(deliveryView(null, 'internal_draft', true, t)).toEqual({ label: '仅内部备注', tone: 'warn' })
    expect(deliveryView(null, 'internal_draft', false, t)).toEqual({ label: '仅内部备注', tone: 'warn' })
  })

  it('a reply with no delivery info is 没有发出 (idle)', () => {
    expect(deliveryView(null, 'public', true, t)).toEqual({ label: '没有发出', tone: 'idle' })
    expect(deliveryView({}, 'public', true, t)).toEqual({ label: '没有发出', tone: 'idle' })
  })

  it('has nothing to show without a reply and without delivery info', () => {
    expect(deliveryView(null, 'public', false, t)).toBeNull()
  })
})

describe('channelLabel (spec 6.1.4)', () => {
  it('translates the known channels and keeps the rest', () => {
    expect(channelLabel('browser-relay', t)).toBe('Zendesk 网页')
    expect(channelLabel('zendesk-internal-note', t)).toBe('Zendesk 内部备注')
    expect(channelLabel('carrier-pigeon', t)).toBe('carrier-pigeon')
    expect(channelLabel(undefined, t)).toBe('')
  })
})

describe('isInProgress', () => {
  it('is true only for the in-flight statuses', () => {
    for (const s of ['queued', 'claimed', 'sandbox_creating', 'running', 'finalizing']) {
      expect(isInProgress(s)).toBe(true)
    }
    for (const s of ['completed', 'failed', 'cancelled', 'awaiting_customer', 'human_takeover', 'x']) {
      expect(isInProgress(s)).toBe(false)
    }
  })
})
