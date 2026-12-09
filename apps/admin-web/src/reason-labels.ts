import type { Locale } from './composables/useI18n'

const labels = new Map<string, Record<Locale, string>>([
  ['human_takeover', {
    'zh-CN': '工单已转人工，Agent 不再处理',
    'en-US': 'A person has taken over this ticket, so the agent stopped working on it',
  }],
  ['human_request', {
    'zh-CN': '客户要求转人工',
    'en-US': 'The customer asked to speak to a person',
  }],
  ['ticket_assigned_to_human', {
    'zh-CN': '工单已分配给人工',
    'en-US': 'The ticket was assigned to a person',
  }],
  ['ticket_status_ineligible', {
    'zh-CN': '工单状态不再需要 Agent 处理',
    'en-US': 'The ticket status no longer calls for the agent to act',
  }],
  ['customer_message_already_answered', {
    'zh-CN': '客户的消息已经有人答复',
    'en-US': 'The customer’s message already has a reply',
  }],
  ['customer_conversation_snapshot_unconfirmed', {
    'zh-CN': '对话记录还没同步完整，暂时无法处理',
    'en-US': 'The conversation hasn’t finished syncing, so the agent can’t process it yet',
  }],
  ['customer_message_identity_unconfirmed', {
    'zh-CN': '无法确认客户消息的编号，没有发送',
    'en-US': 'The agent couldn’t verify the customer’s message ID, so it didn’t send a reply',
  }],
  ['customer_conversation_changed_during_processing', {
    'zh-CN': '处理过程中客户又发了消息，交给下一次处理',
    'en-US': 'The customer sent another message during processing. The next run will handle it',
  }],
  ['customer_conversation_changed_before_delivery', {
    'zh-CN': '发送前客户又发了消息，交给下一次处理',
    'en-US': 'The customer sent another message before the reply went out. The next run will handle it',
  }],
  ['customer_coverage_changed_before_delivery', {
    'zh-CN': '发送前这些消息已被答复，交给下一次处理',
    'en-US': 'These messages received a reply before the agent could send its own. The next run will pick up from here',
  }],
  ['customer_delivery_superseded', {
    'zh-CN': '发送前任务被接替，没有发送',
    'en-US': 'Another run took over before the reply was sent',
  }],
  ['processing_interrupted', {
    'zh-CN': '处理被中断（例如部署重启），交给下一次处理',
    'en-US': 'Processing was interrupted, for example by a restart. The next run will pick up from here',
  }],
  ['handoff_resume_changed', {
    'zh-CN': '人工恢复了 Agent，重新处理',
    'en-US': 'A person resumed the agent, so the ticket will be processed again',
  }],
  ['waiting_for_ticket_state', {
    'zh-CN': '等待读取工单的指派和状态',
    'en-US': 'Waiting to read the ticket’s assignee and status',
  }],
  ['waiting_for_conversation_snapshot', {
    'zh-CN': '等待对话记录同步',
    'en-US': 'Waiting for the conversation to sync',
  }],
  ['waiting_for_public_delivery_confirmation', {
    'zh-CN': '等待上一条回复的发送结果',
    'en-US': 'Waiting to confirm whether the previous reply was sent',
  }],
  ['public_delivery_uncertain', {
    'zh-CN': '不确定回复是否已发出，请到 Zendesk 核对',
    'en-US': 'The reply may have been sent. Check Zendesk to confirm',
  }],
  ['lease_expired_max_attempts_exceeded', {
    'zh-CN': '多次处理都没有完成，已停止重试',
    'en-US': 'Several attempts ended without finishing. Retries have stopped',
  }],
  ['stale_ticket_generation', {
    'zh-CN': '工单已进入新一轮处理，本任务作废',
    'en-US': 'A new round of processing has started for this ticket, so this run is out of date',
  }],
  ['coalesced_into_model_quota_successor', {
    'zh-CN': '模型额度暂停期间，并入下一次处理',
    'en-US': 'This run was merged into the next one while processing was paused due to the model quota',
  }],
  ['agent_paused', {
    'zh-CN': 'Agent 已暂停',
    'en-US': 'The agent is paused',
  }],
  ['public_delivery_receipt_persistence_failed', {
    'zh-CN': '已收到发送回执，但未能保存',
    'en-US': 'The reply was confirmed, but its delivery receipt could not be saved',
  }],
  ['browser_relay_confirmation_missing', {
    'zh-CN': '未收到浏览器中继的发送确认',
    'en-US': 'The browser relay did not confirm that the reply was sent',
  }],
  ['public_delivery_confirmation_missing_after_dispatch', {
    'zh-CN': '发起发送后，未能确认回复是否已发出',
    'en-US': 'Delivery was attempted, but the reply could not be confirmed',
  }],
  ['public_delivery_history_unavailable', {
    'zh-CN': '无法读取对话记录来核实回复是否已发出',
    'en-US': 'The conversation history could not be read to confirm delivery',
  }],
  ['customer_messages_pending_after_delivery', {
    'zh-CN': '回复发出后仍有客户消息待答复',
    'en-US': 'Customer messages still need a reply after delivery',
  }],
  ['skipped_by_operator', {
    'zh-CN': '管理员跳过',
    'en-US': 'Skipped by an admin',
  }],
  ['escalated_by_operator', {
    'zh-CN': '管理员转人工',
    'en-US': 'Handed to a human by an admin',
  }],
  ['human', {
    'zh-CN': '客户要求转人工',
    'en-US': 'The customer asked to speak to a person',
  }],
])

export function reasonLabel(code: string | null | undefined, lang: Locale): string {
  if (!code) return ''
  return labels.get(code)?.[lang] ?? code
}
