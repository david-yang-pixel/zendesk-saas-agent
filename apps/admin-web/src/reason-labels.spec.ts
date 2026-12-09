import { describe, expect, it } from 'vitest'
import { reasonLabel } from './reason-labels'

describe('reasonLabel', () => {
  it('translates a known code in either language', () => {
    expect(reasonLabel('human_request', 'zh-CN')).toBe('客户要求转人工')
    expect(reasonLabel('human_request', 'en-US')).toBe('The customer asked to speak to a person')
  })

  it.each([
    ['skipped_by_operator', '管理员跳过', 'Skipped by an admin'],
    ['escalated_by_operator', '管理员转人工', 'Handed to a human by an admin'],
  ])('labels the admin action %s instead of showing the raw code', (code, zh, en) => {
    expect(reasonLabel(code, 'zh-CN')).toBe(zh)
    expect(reasonLabel(code, 'en-US')).toBe(en)
  })

  it.each(['unknown_reason', 'constructor', '模式 B 人工优先保护：该工单此前已转人工客服，AI 坚决不介入。'])(
    'returns the unrecognized value %s unchanged', value => {
      expect(reasonLabel(value, 'zh-CN')).toBe(value)
    },
  )

  it.each([null, undefined, ''])('returns an empty string for %s', value => {
    expect(reasonLabel(value, 'zh-CN')).toBe('')
  })
})
