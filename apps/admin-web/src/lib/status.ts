import type { TraceDelivery } from '../api/contracts'

export type Tone = 'ok' | 'fail' | 'run' | 'warn' | 'idle'
export type Translate = (key: string) => string
export interface StatusView { label: string; tone: Tone }

const IN_PROGRESS = new Set(['queued', 'claimed', 'sandbox_creating', 'running', 'finalizing'])

/** Queued or being worked on: the run record is only written when it finishes. */
export function isInProgress(status: string): boolean {
  return IN_PROGRESS.has(status)
}

/** Job status wording and colour (spec 5.5). An unknown status keeps its raw text. */
export function jobStatusView(status: string, t: Translate): StatusView {
  switch (status) {
    case 'queued': return { label: t('common.status.queued'), tone: 'idle' }
    case 'claimed':
    case 'sandbox_creating':
    case 'running':
    case 'finalizing': return { label: t('common.status.in_progress'), tone: 'run' }
    case 'completed': return { label: t('common.status.completed'), tone: 'ok' }
    case 'awaiting_customer': return { label: t('common.status.awaiting_customer'), tone: 'idle' }
    case 'human_takeover': return { label: t('common.status.human_takeover'), tone: 'idle' }
    case 'failed': return { label: t('common.status.failed'), tone: 'fail' }
    case 'cancelled': return { label: t('common.status.cancelled'), tone: 'idle' }
    default: return { label: status, tone: 'idle' }
  }
}

/** Tool call status (spec 5.5): anything but succeeded / failed is 未知. */
export function toolStatusView(status: string | null, t: Translate): StatusView {
  if (status === 'succeeded') return { label: t('common.tool_status.succeeded'), tone: 'ok' }
  if (status === 'failed') return { label: t('common.tool_status.failed'), tone: 'fail' }
  return { label: t('common.tool_status.unknown'), tone: 'idle' }
}

/**
 * Reply delivery wording and colour (spec 6.1.3). An internal draft ignores the
 * delivery status. Returns null when there is neither a reply nor delivery info.
 */
export function deliveryView(
  delivery: TraceDelivery | null,
  replyKind: 'public' | 'internal_draft',
  hasReply: boolean,
  t: Translate,
): StatusView | null {
  if (!hasReply && !delivery) return null
  if (replyKind === 'internal_draft') return { label: t('common.delivery.internal_note'), tone: 'warn' }
  const status = delivery?.status
  switch (status) {
    case 'sent':
    case 'confirmed': return { label: t('common.delivery.delivered'), tone: 'ok' }
    case 'staff_handled': return { label: t('common.delivery.staff_handled'), tone: 'idle' }
    case 'pending':
    case 'attempted':
    case 'attempting': return { label: t('common.delivery.sending'), tone: 'run' }
    case 'uncertain':
    case 'ambiguous': return { label: t('common.delivery.uncertain'), tone: 'warn' }
    case 'reserved':
    case 'abandoned':
    case 'cancelled': return { label: t('common.delivery.not_sent'), tone: 'idle' }
  }
  if (typeof status === 'string' && status) return { label: status, tone: 'idle' }
  return hasReply ? { label: t('common.delivery.not_sent'), tone: 'idle' } : null
}

/** Delivery channel wording (spec 6.1.4); unknown channels are shown as they are. */
export function channelLabel(channel: string | undefined, t: Translate): string {
  if (!channel) return ''
  if (channel === 'browser-relay') return t('common.channel.browser_relay')
  if (channel === 'zendesk-internal-note') return t('common.channel.internal_note')
  return channel
}
