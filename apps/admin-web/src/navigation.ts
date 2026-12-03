import type { NavItem } from './types'

export const navItems = [
  { label: '工单日志', path: '/runs', icon: 'runs', hint: '工单推演流水与容器日志' },
  { label: '模型配置', path: '/model', icon: 'cpu', hint: '上游模型与人设 Prompt' },
  { label: '规则与安全', path: '/rules', icon: 'shield', hint: '运行模式、准入与隔离' },
  { label: '工具中心', path: '/tools', icon: 'server', hint: 'MCP 服务目录与连接探测' },
] as const satisfies readonly NavItem[]
