import type { AreaMessages } from './types'

const messages: AreaMessages = {
  'zh-CN': {
    'common.cancel': '取消',
    'common.close': '关闭',
    'common.copy': '复制',
    'common.copied': '已复制',
    'common.copy_failed': '复制失败',
    'common.save': '保存',
    'common.unsaved': '有修改未保存',
    'common.leave_unsaved': '有修改未保存，确定离开吗？',

    // Job status (spec 5.5)
    'common.status.queued': '排队中',
    'common.status.in_progress': '处理中',
    'common.status.completed': '已完成',
    'common.status.awaiting_customer': '等待客户回复',
    'common.status.human_takeover': '人工接管',
    'common.status.failed': '失败',
    'common.status.cancelled': '已取消',

    // Tool call status (spec 5.5)
    'common.tool_status.succeeded': '成功',
    'common.tool_status.failed': '失败',
    'common.tool_status.unknown': '未知',

    // Reply delivery (spec 6.1.3)
    'common.delivery.delivered': '已发给客户',
    'common.delivery.staff_handled': '已由人工登记',
    'common.delivery.sending': '正在发送',
    'common.delivery.uncertain': '不确定是否发出',
    'common.delivery.not_sent': '没有发出',
    'common.delivery.internal_note': '仅内部备注',

    // Delivery channels (spec 6.1.4)
    'common.channel.browser_relay': 'Zendesk 网页',
    'common.channel.internal_note': 'Zendesk 内部备注',
  },
  'en-US': {
    'common.cancel': 'Cancel',
    'common.close': 'Close',
    'common.copy': 'Copy',
    'common.copied': 'Copied',
    'common.copy_failed': 'Copy failed',
    'common.save': 'Save',
    'common.unsaved': 'Unsaved changes',
    'common.leave_unsaved': 'You have unsaved changes. Leave anyway?',

    'common.status.queued': 'Queued',
    'common.status.in_progress': 'In progress',
    'common.status.completed': 'Completed',
    'common.status.awaiting_customer': 'Awaiting customer reply',
    'common.status.human_takeover': 'Human takeover',
    'common.status.failed': 'Failed',
    'common.status.cancelled': 'Cancelled',

    'common.tool_status.succeeded': 'Succeeded',
    'common.tool_status.failed': 'Failed',
    'common.tool_status.unknown': 'Unknown',

    'common.delivery.delivered': 'Sent to customer',
    'common.delivery.staff_handled': 'Logged by staff',
    'common.delivery.sending': 'Sending',
    'common.delivery.uncertain': 'Delivery uncertain',
    'common.delivery.not_sent': 'Not sent',
    'common.delivery.internal_note': 'Internal note only',

    'common.channel.browser_relay': 'Zendesk web',
    'common.channel.internal_note': 'Zendesk internal note',
  },
}

export default messages
