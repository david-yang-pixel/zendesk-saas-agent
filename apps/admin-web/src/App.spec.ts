import { flushPromises, mount } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createMemoryHistory } from 'vue-router'
import App from './App.vue'
import { createAppRouter } from './router'

async function mountConsole(path = '/') {
  const router = createAppRouter(createMemoryHistory())
  router.push(path)
  await router.isReady()
  const wrapper = mount(App, { props: { skipAuthentication: true }, global: { plugins: [router] } })
  return { wrapper, router }
}

describe('Casework 管理后台壳', () => {
  beforeAll(() => {
    window.scrollTo = () => undefined
  })

  it('按顺序展示五个导航菜单', async () => {
    const { wrapper } = await mountConsole()

    expect(wrapper.get('nav[aria-label="主导航"]')).toBeTruthy()
    const items = wrapper.findAll('[data-nav]')
    expect(items.map((item) => item.attributes('data-nav'))).toEqual(['tickets', 'model', 'skills', 'rules', 'tools'])
    expect(items.map((item) => item.text())).toEqual(['工单', '模型', '技能', '规则', '工具'])
  })

  it('默认进入工单页面', async () => {
    const { wrapper, router } = await mountConsole()

    expect(router.currentRoute.value.path).toBe('/tickets')
    expect(wrapper.get('[data-page="tickets"]').text()).toContain('工单')
  })

  it('点击导航后更新 URL 与当前页面', async () => {
    const { wrapper, router } = await mountConsole()

    await wrapper.get('[data-nav="skills"]').trigger('click')
    await flushPromises()
    await nextTick()

    expect(router.currentRoute.value.path).toBe('/skills')
    expect(wrapper.find('[data-page="skills"]').exists()).toBe(true)
  })

  it.each(['tickets', 'model', 'skills', 'rules', 'tools'])('路由 /%s 渲染对应页面', async (name) => {
    const { wrapper } = await mountConsole(`/${name}`)
    await flushPromises()

    expect(wrapper.find(`[data-page="${name}"]`).exists()).toBe(true)
  })

  it('未知路径回退到工单页面', async () => {
    const { wrapper, router } = await mountConsole('/not-a-page')

    expect(router.currentRoute.value.path).toBe('/tickets')
    expect(wrapper.find('[data-page="tickets"]').exists()).toBe(true)
  })
})
