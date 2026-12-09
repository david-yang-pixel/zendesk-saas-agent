import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import StepTree from './StepTree.vue'
import { buildStepTree } from '../../lib/step-tree'
import type { TraceDetail } from '../../api/contracts'
import { textStep, thinkingStep, toolStep, traceDetail } from '../../test/trace-detail'

const rounded = () =>
  traceDetail({
    steps: [
      thinkingStep({ round: 1 }),
      toolStep({ call_id: 'c1', round: 1, display_name: 'zendesk.get_ticket', status: 'succeeded', duration_ms: 1_800 }),
      toolStep({ call_id: 'c2', round: 1, toolName: 'raw_name', status: null, duration_ms: null }),
      textStep({ round: 2 }),
    ],
    rounds: [
      { round: 1, duration_ms: 8_200, tool_call_count: 2, tool_calls: [] },
      { round: 2, duration_ms: 4_600, tool_call_count: 0, tool_calls: [] },
    ],
  })

function mountTree(detail: TraceDetail, selectedKey = 'overview') {
  return mount(StepTree, { props: { nodes: buildStepTree(detail), detail, selectedKey } })
}

// A row's label, then its meta (duration, status) after a space.
const rowText = (wrapper: ReturnType<typeof mountTree>) =>
  wrapper.findAll('.tn').map((row) => [row.find('.lbl').text(), row.find('.meta').exists() ? row.find('.meta').text() : ''].join(' ').trim())

describe('StepTree', () => {
  it('shows every round expanded, with its tool count and duration', () => {
    const rows = rowText(mountTree(rounded()))
    expect(rows).toEqual([
      '概览 25.0s',
      '客户提问',
      '第 1 轮 · 2 个工具 8.2s',
      '思考',
      'zendesk.get_ticket 1.8s',
      'raw_name',
      '第 2 轮 · 没有调用工具 4.6s',
      '说明',
      '答复 已发给客户',
      '原始日志',
    ])
  })

  it('shows a status dot for every tool of a run with round data, grey when the status is unknown', () => {
    const dots = mountTree(rounded()).findAll('.tn .tool ~ .meta .dot')
    expect(dots.map((dot) => dot.attributes('aria-label'))).toEqual(['成功', '未知'])
    expect(dots.map((dot) => dot.classes()).map((c) => c.find((x) => ['ok', 'fail', 'run', 'warn', 'idle'].includes(x)))).toEqual(['ok', 'idle'])
  })

  it('shows no dot for a tool without a status when the run has no round data', () => {
    const detail = traceDetail({ steps: [toolStep({ status: null, duration_ms: null, round: null })], rounds: null })
    const wrapper = mountTree(detail)
    expect(wrapper.findAll('.tn .dot')).toHaveLength(1) // the reply's delivery dot only
    expect(wrapper.find('.tn .tool').text()).toBe('zendesk_get_ticket')
  })

  it('collapses and expands a round without selecting it', async () => {
    const wrapper = mountTree(rounded())
    const group = wrapper.findAll('.tn.grp')[0]
    expect(group.attributes('aria-expanded')).toBe('true')
    await group.trigger('click')
    expect(group.attributes('aria-expanded')).toBe('false')
    expect(rowText(wrapper)).not.toContain('思考')
    expect(wrapper.emitted('select')).toBeUndefined()
    await group.trigger('click')
    expect(rowText(wrapper)).toContain('思考')
  })

  it('emits select with the node key and highlights the selected row', async () => {
    const wrapper = mountTree(rounded(), 'tool-1')
    expect(wrapper.find('.tn.on').text()).toContain('zendesk.get_ticket')
    expect(wrapper.find('.tn.on').attributes('aria-current')).toBe('true')
    await wrapper.findAll('.tn').find((row) => row.text().includes('原始日志'))!.trigger('click')
    expect(wrapper.emitted('select')).toEqual([['logs']])
  })

  it('expands every round again when another run is shown', async () => {
    const wrapper = mountTree(rounded())
    await wrapper.findAll('.tn.grp')[0].trigger('click')
    expect(rowText(wrapper)).not.toContain('思考')
    const next = { ...rounded(), job_id: 'job-43' }
    await wrapper.setProps({ detail: next, nodes: buildStepTree(next) })
    expect(rowText(wrapper)).toContain('思考')
  })

  it('shows the steps that fit no round under 其他步骤', () => {
    const detail = rounded()
    detail.steps.push(toolStep({ call_id: null, round: null, toolName: 'orphan' }))
    const rows = rowText(mountTree(detail))
    expect(rows).toContain('其他步骤')
    expect(rows.some((row) => row.startsWith('orphan'))).toBe(true)
  })

  it('says the tool name was not recorded instead of showing a blank or an invented name', () => {
    const detail = traceDetail({ steps: [toolStep({ toolName: null, display_name: null, round: null, call_id: null })], rounds: null })
    const rows = rowText(mountTree(detail))
    expect(rows.some((row) => row.startsWith('未记录工具名'))).toBe(true)
  })

  it('shows a draft reply as 仅内部备注', () => {
    const rows = rowText(mountTree(traceDetail({ reply_kind: 'internal_draft' })))
    expect(rows).toContain('答复 仅内部备注')
  })
})
