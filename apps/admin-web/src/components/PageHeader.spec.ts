import { mount } from '@vue/test-utils'
import PageHeader from './PageHeader.vue'

const mountHeader = (props: Record<string, unknown>) =>
  mount(PageHeader, { props: { title: '规则', ...props }, slots: { actions: '<button class="extra">导出</button>' } })

describe('PageHeader', () => {
  it('shows the title, description and the actions slot', () => {
    const wrapper = mountHeader({ description: '决定哪些工单交给 Agent' })
    expect(wrapper.get('h1').text()).toBe('规则')
    expect(wrapper.text()).toContain('决定哪些工单交给 Agent')
    expect(wrapper.find('.extra').exists()).toBe(true)
  })

  it('has no save button unless asked for', () => {
    expect(mountHeader({}).find('button.primary').exists()).toBe(false)
  })

  it('save is greyed out and silent while nothing changed', async () => {
    const wrapper = mountHeader({ saveVisible: true, dirty: false })
    const save = wrapper.get('button.primary')
    expect(save.text()).toBe('保存')
    expect(save.attributes('disabled')).toBeDefined()
    expect(wrapper.find('.dirty').exists()).toBe(false)
    await save.trigger('click')
    expect(wrapper.emitted('save')).toBeUndefined()
  })

  it('shows the amber hint and an enabled save when dirty', async () => {
    const wrapper = mountHeader({ saveVisible: true, dirty: true })
    expect(wrapper.get('.dirty').text()).toBe('有修改未保存')
    const save = wrapper.get('button.primary')
    expect(save.attributes('disabled')).toBeUndefined()
    await save.trigger('click')
    expect(wrapper.emitted('save')).toHaveLength(1)
  })

  it('disables save while saving', () => {
    const wrapper = mountHeader({ saveVisible: true, dirty: true, saving: true })
    expect(wrapper.get('button.primary').attributes('disabled')).toBeDefined()
  })
})
