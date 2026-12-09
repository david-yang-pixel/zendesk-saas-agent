import { flushPromises, mount } from '@vue/test-utils'
import { describe, expect, it, vi } from 'vitest'
import { ADMIN_API_KEY } from '../api/client'
import type { McpService } from '../api/contracts'
import { fakeApi } from '../test/fake-api'
import ToolsPage from './ToolsPage.vue'

function service(overrides: Partial<McpService> = {}): McpService {
  return {
    id: 'openconnector',
    name: 'openconnector',
    label: 'OpenConnector',
    service_type: 'query',
    endpoint: 'https://oc.example.com/mcp',
    online: true,
    latency_ms: 45,
    tool_count: 2,
    error: null,
    tools: [
      {
        name: 'search_actions',
        description: 'Search actions by a focused query.',
        inputSchema: { properties: { query: { type: 'string', description: 'Search text' } }, required: ['query'] },
      },
      { name: 'list_connections' },
    ],
    ...overrides,
  }
}

const relay = (overrides: Partial<McpService> = {}) =>
  service({
    id: 'relay',
    name: 'zendesk-browser-relay',
    service_type: 'action',
    endpoint: 'https://relay.example.com/mcp',
    latency_ms: 68,
    tool_count: 1,
    tools: [{ name: 'send_zendesk_native_message', description: 'Send a reply.' }],
    ...overrides,
  })

async function mountPage(services: McpService[] | Error) {
  const getMcpMesh = vi.fn(async () => {
    if (services instanceof Error) throw services
    return { services, total_tools: services.reduce((n, s) => n + s.tools.length, 0) }
  })
  const wrapper = mount(ToolsPage, { global: { provide: { [ADMIN_API_KEY as symbol]: fakeApi({ getMcpMesh }) } } })
  await flushPromises()
  return { wrapper, getMcpMesh }
}

describe('ToolsPage', () => {
  it('selects the first tool of the first service by default', async () => {
    const { wrapper } = await mountPage([service(), relay()])
    expect(wrapper.findAll('.tn.on')).toHaveLength(1)
    expect(wrapper.get('.tn.on').text()).toContain('search_actions')
    expect(wrapper.get('.dt-title').text()).toContain('search_actions')
    expect(wrapper.text()).toContain('Search actions by a focused query.')
    expect(wrapper.get('table.grid').text()).toContain('query')
    expect(wrapper.get('table.grid').text()).toContain('Search text')
  })

  it('selects the first service when it has no tools, and says so in the tree', async () => {
    const { wrapper } = await mountPage([service({ tools: [], tool_count: 0 })])
    expect(wrapper.get('.tn.grp').classes()).toContain('on')
    expect(wrapper.get('.tree').text()).toContain('没有可用的工具')
  })

  it('summarises a healthy mesh in the header', async () => {
    const { wrapper } = await mountPage([service(), relay()])
    expect(wrapper.get('.ph-r .st.ok').text()).toContain('2 个服务全部在线')
  })

  it('summarises offline services in red', async () => {
    const { wrapper } = await mountPage([service(), relay({ online: false, error: 'connect refused' })])
    const summary = wrapper.get('.ph-r .st.fail')
    expect(summary.text()).toContain('1 个服务离线')
    expect(wrapper.find('.ph-r .st.ok').exists()).toBe(false)
  })

  it('shows type, status, endpoint and the error when a service is selected', async () => {
    const { wrapper } = await mountPage([service(), relay({ online: false, error: 'connect refused' })])
    const groups = wrapper.findAll('.tn.grp')
    await groups[1].trigger('click')
    const detail = wrapper.get('.detail').text()
    expect(detail).toContain('发送答复')
    expect(detail).toContain('离线')
    expect(detail).toContain('https://relay.example.com/mcp')
    expect(wrapper.get('.detail .notice--error').text()).toContain('connect refused')

    await groups[0].trigger('click')
    expect(wrapper.get('.detail').text()).toContain('查询数据')
    expect(wrapper.get('.detail').text()).toContain('在线，45 毫秒')
    expect(wrapper.find('.detail .notice').exists()).toBe(false)
  })

  it('shows 暂无说明 and 不需要参数 for a bare tool, and no raw schema', async () => {
    const { wrapper } = await mountPage([service()])
    const tools = wrapper.findAll('.tn.l1')
    await tools[1].trigger('click')
    const detail = wrapper.get('.detail').text()
    expect(detail).toContain('暂无说明')
    expect(detail).toContain('不需要参数')
    expect(wrapper.find('.detail table.grid').exists()).toBe(false)
    expect(wrapper.find('.detail details').exists()).toBe(false)
  })

  it('offers the raw schema as formatted JSON', async () => {
    const { wrapper } = await mountPage([service()])
    const raw = wrapper.get('.detail details')
    expect(raw.get('pre.code').text()).toContain('"required": [')
  })

  it('does not throw on a tool whose schema cannot be read, and does not claim it takes no parameters', async () => {
    const odd = service({
      tools: [{ name: 'weird', inputSchema: { properties: ['x'] } as unknown as McpService['tools'][0]['inputSchema'] }],
    })
    const { wrapper } = await mountPage([odd])
    expect(wrapper.get('.dt-title').text()).toContain('weird')
    expect(wrapper.text()).toContain('参数格式无法识别，见下方原始定义。')
    expect(wrapper.text()).not.toContain('不需要参数')
    expect(wrapper.get('.detail details pre.code').text()).toContain('"properties"')
  })

  it('says 不需要参数 for a schema that declares no properties', async () => {
    const empty = service({ tools: [{ name: 'ping', inputSchema: { type: 'object', properties: {} } }] })
    const { wrapper } = await mountPage([empty])
    expect(wrapper.text()).toContain('不需要参数')
    expect(wrapper.text()).not.toContain('参数格式无法识别')
  })

  it('clears the tree when loading fails, and 重试 asks again', async () => {
    const { wrapper, getMcpMesh } = await mountPage(new Error('mesh down'))
    expect(wrapper.find('.tn').exists()).toBe(false)
    expect(wrapper.text()).toContain('mesh down')
    expect(wrapper.find('.ph-r .st').exists()).toBe(false)

    getMcpMesh.mockResolvedValueOnce({ services: [service()], total_tools: 2 })
    const retry = wrapper.findAll('button').find((b) => b.text() === '重试')
    expect(retry).toBeDefined()
    await retry!.trigger('click')
    await flushPromises()
    expect(getMcpMesh).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.tn').exists()).toBe(true)
    expect(wrapper.text()).not.toContain('mesh down')
  })

  it('shows a loading line first, and disables 重新检测 while loading', async () => {
    let release: (v: { services: McpService[]; total_tools: number }) => void = () => {}
    const getMcpMesh = vi.fn(() => new Promise<{ services: McpService[]; total_tools: number }>((r) => { release = r }))
    const wrapper = mount(ToolsPage, { global: { provide: { [ADMIN_API_KEY as symbol]: fakeApi({ getMcpMesh }) } } })
    expect(wrapper.text()).toContain('正在读取工具状态…')
    const recheck = wrapper.findAll('button').find((b) => b.text().includes('重新检测'))!
    expect(recheck.attributes('disabled')).toBeDefined()
    release({ services: [service()], total_tools: 2 })
    await flushPromises()
    expect(recheck.attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).not.toContain('正在读取工具状态…')
  })

  it('keeps the selection across a re-check and falls back when it vanished', async () => {
    const { wrapper, getMcpMesh } = await mountPage([service(), relay()])
    await wrapper.findAll('.tn.l1')[2].trigger('click')
    expect(wrapper.get('.tn.on').text()).toContain('send_zendesk_native_message')
    await wrapper.findAll('button').find((b) => b.text().includes('重新检测'))!.trigger('click')
    await flushPromises()
    expect(getMcpMesh).toHaveBeenCalledTimes(2)
    expect(wrapper.get('.tn.on').text()).toContain('send_zendesk_native_message')

    getMcpMesh.mockResolvedValueOnce({ services: [service()], total_tools: 2 })
    await wrapper.findAll('button').find((b) => b.text().includes('重新检测'))!.trigger('click')
    await flushPromises()
    expect(wrapper.get('.tn.on').text()).toContain('search_actions')
  })
})
