import type { TraceDetail, TraceRound, TraceStep } from '../api/contracts'
import { isInProgress } from './status'

export type StepNode =
  | { key: 'overview'; kind: 'overview' }
  | { key: 'question'; kind: 'question' }
  | { key: string; kind: 'round'; round: number | null; durationMs: number | null; toolCount: number; children: StepNode[] }
  | { key: string; kind: 'thinking' | 'text' | 'tool'; stepIndex: number; round: number | null }
  | { key: 'reply'; kind: 'reply' }
  | { key: 'logs'; kind: 'logs' }

type StepKind = 'thinking' | 'text' | 'tool'

const STEP_KINDS: Record<string, StepKind> = { thinking: 'thinking', text: 'text', tool_call: 'tool' }

function stepNode(step: TraceStep, stepIndex: number): Extract<StepNode, { stepIndex: number }> | null {
  const kind = STEP_KINDS[step.type]
  // An unknown step type has nothing a pane could show.
  if (!kind) return null
  const round = typeof step.round === 'number' ? step.round : null
  return { key: `${kind}-${stepIndex}`, kind, stepIndex, round }
}

/** Telemetry rounds as the API sends them, but tolerant of legacy or malformed data. */
function usableRounds(rounds: unknown): TraceRound[] | null {
  if (!Array.isArray(rounds)) return null
  const seen = new Set<number>()
  const usable: TraceRound[] = []
  for (const item of rounds) {
    const round = item?.round
    if (typeof round !== 'number' || !Number.isFinite(round) || seen.has(round)) continue
    seen.add(round)
    usable.push(item)
  }
  return usable
}

function toolCountOf(children: StepNode[]): number {
  return children.filter((child) => child.kind === 'tool').length
}

function stepNodes(steps: TraceStep[]): Extract<StepNode, { stepIndex: number }>[] {
  return steps.flatMap((step, index) => stepNode(step, index) ?? [])
}

/** The ticket page's step tree, top to bottom (spec 6.1.3). */
export function buildStepTree(detail: TraceDetail): StepNode[] {
  const nodes: StepNode[] = [{ key: 'overview', kind: 'overview' }]
  if (detail.customer_message.trim()) nodes.push({ key: 'question', kind: 'question' })

  // The run record is only written when the run finishes, so there are no steps yet.
  if (isInProgress(detail.status)) {
    nodes.push({ key: 'logs', kind: 'logs' })
    return nodes
  }

  const steps = stepNodes(detail.steps)
  const rounds = usableRounds(detail.rounds)
  if (rounds === null) {
    nodes.push(...steps)
  } else {
    const known = new Set(rounds.map((round) => round.round))
    for (const round of rounds) {
      const children = steps.filter((step) => step.round === round.round)
      nodes.push({
        key: `round-${round.round}`,
        kind: 'round',
        round: round.round,
        durationMs: typeof round.duration_ms === 'number' ? round.duration_ms : null,
        toolCount: typeof round.tool_call_count === 'number' ? round.tool_call_count : toolCountOf(children),
        children,
      })
    }
    // A step that fits no round is shown last rather than dropped.
    const other = steps.filter((step) => step.round === null || !known.has(step.round))
    if (other.length > 0) {
      nodes.push({ key: 'round-other', kind: 'round', round: null, durationMs: null, toolCount: toolCountOf(other), children: other })
    }
  }

  if (detail.final_reply.trim() || detail.delivery !== null) nodes.push({ key: 'reply', kind: 'reply' })
  nodes.push({ key: 'logs', kind: 'logs' })
  return nodes
}

/** Round and tool counts for headings. `rounds` is null when the run has no round data. */
export function runCounts(detail: TraceDetail): { rounds: number | null; tools: number } {
  const rounds = usableRounds(detail.rounds)
  return {
    rounds: rounds === null ? null : rounds.length,
    tools: detail.steps.filter((step) => step.type === 'tool_call').length,
  }
}
