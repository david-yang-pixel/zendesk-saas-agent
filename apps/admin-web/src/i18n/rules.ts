import type { AreaMessages } from './types'

// Keys use the `rules.` prefix. Wording follows spec 6.4: it states only what the
// ingress service (`processing_rules.py`) really checks.
const messages: AreaMessages = {
  'zh-CN': {
    'rules.title': '规则',
    'rules.description': '决定哪些工单交给 Agent，以及什么时候转给人工。',

    'rules.loading': '正在读取规则…',
    'rules.load_failed': '读取规则失败：',
    'rules.retry': '重试',

    'rules.dispatch.title': '哪些工单交给 Agent',
    'rules.dispatch.help': '工单没有指派给具体的人，并且同时满足下面三项时，才会交给 Agent。',
    'rules.tag.label': '工单标签',
    'rules.assignee.label': 'Zendesk 组 ID',
    'rules.statuses.label': '工单状态',

    'rules.human.title': '什么时候转人工',
    'rules.human.help': '客户的整条消息就是其中一个词时（不计标点和大小写）转给人工。系统内置的关键词始终生效，不在这里显示。',
    'rules.aliases.label': '转人工关键词',
    'rules.aliases.placeholder': '输入后按回车添加',
    'rules.aliases.remove': '删除',

    'rules.invalid.tag': '工单标签不能为空。',
    'rules.invalid.assignee': 'Zendesk 组 ID 不能为空。',
    'rules.invalid.statuses': '至少选择一个工单状态。',

    'rules.saved': '规则已保存',
    'rules.save_failed': '保存失败：',
    'rules.conflict': '规则已被其他人修改，请重新加载后再改。',
    'rules.reload': '重新加载',
  },
  'en-US': {
    'rules.title': 'Rules',
    'rules.description': 'Decide which tickets go to the Agent, and when they go to a person.',

    'rules.loading': 'Loading rules…',
    'rules.load_failed': 'Could not load the rules: ',
    'rules.retry': 'Retry',

    'rules.dispatch.title': 'Which tickets go to the Agent',
    'rules.dispatch.help': 'A ticket goes to the Agent only when it is not assigned to a specific person and meets all three conditions below.',
    'rules.tag.label': 'Ticket tag',
    'rules.assignee.label': 'Zendesk group ID',
    'rules.statuses.label': 'Ticket status',

    'rules.human.title': 'When to hand over to a person',
    'rules.human.help': 'A ticket is handed to a person when the customer’s whole message is one of these words (punctuation and letter case are ignored). The built-in keywords always apply and are not shown here.',
    'rules.aliases.label': 'Handover keywords',
    'rules.aliases.placeholder': 'Type a word and press Enter',
    'rules.aliases.remove': 'Remove',

    'rules.invalid.tag': 'The ticket tag cannot be empty.',
    'rules.invalid.assignee': 'The Zendesk group ID cannot be empty.',
    'rules.invalid.statuses': 'Select at least one ticket status.',

    'rules.saved': 'Rules saved',
    'rules.save_failed': 'Could not save: ',
    'rules.conflict': 'The rules were changed by someone else. Reload and try again.',
    'rules.reload': 'Reload',
  },
}

export default messages
