import { describe, expect, it } from 'vitest'
import { buildStepTree } from './step-tree'
import { textStep, thinkingStep, toolStep, traceDetail } from '../test/trace-detail'

const keys = (nodes: { key: string }[]) => nodes.map((node) => node.key)

const twoRounds = () =>
  traceDetail({
    steps: [
      thinkingStep({ round: 1 }),
      toolStep({ call_id: 'c1', round: 1 }),
      textStep({ round: 2 }),
      toolStep({ call_id: 'c2', round: 2 }),
    ],
    rounds: [
      { round: 1, duration_ms: 8_200, tool_call_count: 1, tool_calls: [] },
      { round: 2, duration_ms: 4_600, tool_call_count: 1, tool_calls: [] },
    ],
  })

describe('buildStepTree', () => {
  it('orders a two-round run: overview, question, rounds with their steps, reply, logs', () => {
    const nodes = buildStepTree(twoRounds())
    expect(keys(nodes)).toEqual(['overview', 'question', 'round-1', 'round-2', 'reply', 'logs'])
    const [round1, round2] = [nodes[2], nodes[3]]
    expect(round1).toMatchObject({ kind: 'round', round: 1, durationMs: 8_200, toolCount: 1 })
    expect(round1.kind === 'round' && keys(round1.children)).toEqual(['thinking-0', 'tool-1'])
    expect(round2.kind === 'round' && keys(round2.children)).toEqual(['text-2', 'tool-3'])
  })

  it('keeps a round with no steps and gives it a tool count of 0', () => {
    const detail = twoRounds()
    detail.rounds = [...detail.rounds!, { round: 3, duration_ms: 6_300, tool_call_count: 0, tool_calls: [] }]
    const empty = buildStepTree(detail).find((node) => node.key === 'round-3')
    expect(empty).toMatchObject({ kind: 'round', round: 3, toolCount: 0, children: [] })
  })

  it('puts a step that belongs to no listed round into a final round-other group', () => {
    const detail = twoRounds()
    detail.steps = [...detail.steps, toolStep({ call_id: null, round: null }), toolStep({ call_id: 'x', round: 9 })]
    const nodes = buildStepTree(detail)
    expect(keys(nodes)).toEqual(['overview', 'question', 'round-1', 'round-2', 'round-other', 'reply', 'logs'])
    const other = nodes[4]
    expect(other).toMatchObject({ kind: 'round', round: null, durationMs: null, toolCount: 2 })
    expect(other.kind === 'round' && keys(other.children)).toEqual(['tool-4', 'tool-5'])
  })

  it('has no round-other group when every step is placed', () => {
    expect(keys(buildStepTree(twoRounds()))).not.toContain('round-other')
  })

  it('lays steps out flat between question and reply when there is no round data', () => {
    const detail = traceDetail({ steps: [thinkingStep({ round: null }), toolStep({ round: null })], rounds: null })
    expect(keys(buildStepTree(detail))).toEqual(['overview', 'question', 'thinking-0', 'tool-1', 'reply', 'logs'])
    expect(buildStepTree(detail)[3]).toMatchObject({ kind: 'tool', stepIndex: 1, round: null })
  })

  it('treats malformed rounds like missing round data and keeps every step', () => {
    const detail = traceDetail({ steps: [toolStep({ round: null })] })
    ;(detail as unknown as { rounds: unknown }).rounds = 'oops'
    expect(keys(buildStepTree(detail))).toEqual(['overview', 'question', 'tool-0', 'reply', 'logs'])
  })

  it('skips round entries without a round number and keeps their steps in round-other', () => {
    const detail = traceDetail({ steps: [toolStep({ round: 1 })] })
    detail.rounds = [{ duration_ms: 1, tool_call_count: 1, tool_calls: [] } as unknown as never]
    expect(keys(buildStepTree(detail))).toEqual(['overview', 'question', 'round-other', 'reply', 'logs'])
  })

  it('shows only overview, question and logs while the run is in progress', () => {
    for (const status of ['queued', 'running']) {
      expect(keys(buildStepTree(traceDetail({ status, steps: [toolStep()], final_reply: '', delivery: null })))).toEqual([
        'overview', 'question', 'logs',
      ])
    }
  })

  it('leaves out the question when the customer message is empty', () => {
    expect(keys(buildStepTree(traceDetail({ customer_message: '  ' })))).toEqual(['overview', 'reply', 'logs'])
  })

  it('has no reply node when there is neither a reply nor delivery info', () => {
    expect(keys(buildStepTree(traceDetail({ final_reply: '', delivery: null })))).toEqual(['overview', 'question', 'logs'])
  })

  it('has a reply node for delivery info alone', () => {
    expect(keys(buildStepTree(traceDetail({ final_reply: '' })))).toContain('reply')
  })
})
