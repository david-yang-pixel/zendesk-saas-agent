import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { nextTick } from 'vue'
import { createMemoryHistory } from 'vue-router'
import App from './App.vue'
import { ADMIN_API_KEY, type AdminApiClient } from './api/client'
import { resetAdminConfigStore, useAdminConfig } from './composables/useAdminConfig'
import { createAppRouter } from './router'
import { fakeApi } from './test/fake-api'
import { installFakeMatchMedia } from './test/match-media'
import { installMemoryStorage } from './test/memory-storage'

const PAUSED_BANNER = 'Agent 已暂停：新来的客户消息不会交给 Agent。'
const original = window.matchMedia
const mounted: VueWrapper[] = []

async function mountConsole(path = '/', api: AdminApiClient = fakeApi()) {
  const router = createAppRouter(createMemoryHistory())
  router.push(path)
  await router.isReady()
  const wrapper = mount(App, {
    props: { skipAuthentication: true },
    global: { plugins: [router], provide: { [ADMIN_API_KEY as symbol]: api } },
    attachTo: document.body,
  })
  mounted.push(wrapper)
  await flushPromises()
  return { wrapper, router, api }
}

describe('Casework 管理后台壳', () => {
  beforeAll(() => {
    window.scrollTo = () => undefined
  })

  beforeEach(() => {
    resetAdminConfigStore()
    installMemoryStorage()
  })

  afterEach(() => {
    while (mounted.length) mounted.pop()!.unmount()
    document.body.innerHTML = ''
    window.matchMedia = original
    vi.unstubAllGlobals()
  })

  it('按顺序展示五个导航菜单', async () => {
    const { wrapper } = await mountConsole()

    expect(wrapper.get('nav[aria-label="主导航"]')).toBeTruthy()
    const items = wrapper.findAll('[data-nav]')
    expect(items.map((item) => item.attributes('data-nav'))).toEqual(['tickets', 'model', 'skills', 'rules', 'tools'])
    expect(items.map((item) => item.text())).toEqual(['工单', '模型', '技能', '规则', '工具'])
  })

  it('侧栏从上到下：品牌、运行状态、菜单、用户按钮', async () => {
    const { wrapper } = await mountConsole()
    const side = wrapper.get('aside')
    const order = ['.brand', '[data-run-trigger]', 'nav', '[data-user-trigger]'].map((selector) => {
      const node = side.get(selector).element
      return Array.from(side.element.querySelectorAll('*')).indexOf(node)
    })
    expect(order).toEqual([...order].sort((a, b) => a - b))
    expect(side.get('.brand').text()).toContain('Zendesk Agent')
    expect(side.get('[data-user-trigger]').text()).toContain('admin')
  })

  it('默认进入工单页面', async () => {
    const { wrapper, router } = await mountConsole()

    expect(router.currentRoute.value.path).toBe('/tickets')
    expect(wrapper.find('[data-page="tickets"]').exists()).toBe(true)
  })

  it('点击导航后更新 URL 与当前页面', async () => {
    const { wrapper, router } = await mountConsole()

    await wrapper.get('[data-nav="skills"]').trigger('click')
    await flushPromises()
    await nextTick()

    expect(router.currentRoute.value.path).toBe('/skills')
    expect(wrapper.find('[data-page="skills"]').exists()).toBe(true)
    expect(wrapper.get('[data-nav="skills"]').classes()).toContain('on')
    expect(wrapper.get('[data-nav="tickets"]').classes()).not.toContain('on')
  })

  it.each(['tickets', 'model', 'skills', 'rules', 'tools'])('路由 /%s 渲染对应页面', async (name) => {
    const { wrapper } = await mountConsole(`/${name}`)

    expect(wrapper.find(`[data-page="${name}"]`).exists()).toBe(true)
  })

  it('未知路径回退到工单页面', async () => {
    const { wrapper, router } = await mountConsole('/not-a-page')

    expect(router.currentRoute.value.path).toBe('/tickets')
    expect(wrapper.find('[data-page="tickets"]').exists()).toBe(true)
  })

  describe('暂停提示', () => {
    it('配置是暂停时显示通栏提示，「恢复运行」打开确认框', async () => {
      const { wrapper, api } = await mountConsole()

      expect(wrapper.get('[data-paused-banner]').text()).toContain(PAUSED_BANNER)
      expect(document.body.querySelector('.dlg')).toBeNull()

      await wrapper.get('[data-paused-banner] button').trigger('click')
      const dialog = document.body.querySelector('.dlg')!
      expect(dialog.textContent).toContain('新来的客户消息会交给 Agent 处理。')
      expect(api.saveConfig).not.toHaveBeenCalled()

      document.body.querySelector<HTMLButtonElement>('[data-confirm]')!.click()
      await flushPromises()
      expect(api.saveConfig).toHaveBeenCalledTimes(1)
      expect(wrapper.find('[data-paused-banner]').exists()).toBe(false)
      expect(wrapper.get('[data-run-trigger]').text()).toBe('运行中')
    })

    it('运行中不显示', async () => {
      const base = await fakeApi().getConfig()
      const api = fakeApi({ getConfig: vi.fn(async () => ({ ...base, config: { ...base.config, desiredState: 'running' as const } })) })
      const { wrapper } = await mountConsole('/', api)
      expect(wrapper.find('[data-paused-banner]').exists()).toBe(false)
    })

    it('读取失败时也不显示（状态未知，不能说已暂停）', async () => {
      const api = fakeApi({ getConfig: vi.fn(async () => { throw new Error('offline') }) })
      const { wrapper } = await mountConsole('/', api)
      expect(wrapper.find('[data-paused-banner]').exists()).toBe(false)
      expect(wrapper.get('[data-run-trigger]').text()).toBe('状态未知')
    })
  })

  describe('侧栏', () => {
    it('用存下来的宽度', async () => {
      localStorage.setItem('zd_sidebar_width', '250')
      const { wrapper } = await mountConsole()
      expect(wrapper.get('aside').attributes('style')).toContain('width: 250px')
      expect(wrapper.get('aside').classes()).not.toContain('icon-rail')
    })

    it('存的是 0 时收成 56 像素的图标栏，菜单项带名称提示', async () => {
      localStorage.setItem('zd_sidebar_width', '0')
      const { wrapper } = await mountConsole()
      expect(wrapper.get('aside').attributes('style')).toContain('width: 56px')
      expect(wrapper.get('aside').classes()).toContain('icon-rail')
      expect(wrapper.get('[data-nav="rules"]').attributes('title')).toBe('规则')
    })

    it('拖右边缘调宽并存下来；双击在图标栏和上次宽度之间切换', async () => {
      const { wrapper } = await mountConsole()
      const handle = wrapper.get('[data-sidebar-handle]')

      handle.element.dispatchEvent(new MouseEvent('pointerdown', { clientX: 208, bubbles: true }))
      window.dispatchEvent(new MouseEvent('pointermove', { clientX: 280 }))
      window.dispatchEvent(new MouseEvent('pointerup', { clientX: 280 }))
      await nextTick()
      expect(wrapper.get('aside').attributes('style')).toContain('width: 280px')
      expect(localStorage.getItem('zd_sidebar_width')).toBe('280')

      await handle.trigger('dblclick')
      expect(wrapper.get('aside').classes()).toContain('icon-rail')
      expect(localStorage.getItem('zd_sidebar_width')).toBe('0')
      await handle.trigger('dblclick')
      expect(wrapper.get('aside').attributes('style')).toContain('width: 280px')
    })

    it('窗口小于 1280 自动收成图标栏，不改存下来的宽度，也不能拖', async () => {
      localStorage.setItem('zd_sidebar_width', '250')
      const resize = installFakeMatchMedia(1200)
      const { wrapper } = await mountConsole()
      expect(wrapper.get('aside').classes()).toContain('icon-rail')
      expect(wrapper.find('[data-sidebar-handle]').exists()).toBe(false)
      expect(localStorage.getItem('zd_sidebar_width')).toBe('250')

      resize(1400)
      await nextTick()
      expect(wrapper.get('aside').classes()).not.toContain('icon-rail')
      expect(wrapper.get('aside').attributes('style')).toContain('width: 250px')
    })

    it('窗口小于 820 变成抽屉：汉堡按钮打开，点遮罩或切换路由关闭', async () => {
      installFakeMatchMedia(700)
      const { wrapper, router } = await mountConsole()
      const side = wrapper.get('aside')
      expect(side.classes()).toContain('drawer')
      expect(side.classes()).not.toContain('open')
      expect(side.classes()).not.toContain('icon-rail')
      expect(wrapper.find('[data-sidebar-handle]').exists()).toBe(false)

      await wrapper.get('[data-menu-button]').trigger('click')
      expect(side.classes()).toContain('open')
      await wrapper.get('[data-drawer-backdrop]').trigger('click')
      expect(side.classes()).not.toContain('open')

      await wrapper.get('[data-menu-button]').trigger('click')
      await wrapper.get('[data-nav="model"]').trigger('click')
      await flushPromises()
      expect(router.currentRoute.value.path).toBe('/model')
      expect(side.classes()).not.toContain('open')
    })
  })

  describe('用户菜单', () => {
    it('语言、外观、退出登录', async () => {
      const { wrapper } = await mountConsole()
      await wrapper.get('[data-user-trigger]').trigger('click')
      const menu = wrapper.get('[data-user-menu]')
      expect(menu.text()).toContain('语言')
      expect(menu.text()).toContain('中文')
      expect(menu.text()).toContain('English')
      expect(menu.text()).toContain('外观')
      expect(menu.text()).toContain('浅色')
      expect(menu.text()).toContain('深色')
      expect(menu.text()).toContain('退出登录')
    })

    it('退出登录调用接口并回到登录页，表单顶部提示已退出', async () => {
      const { wrapper, api } = await mountConsole()
      await wrapper.get('[data-user-trigger]').trigger('click')
      await wrapper.get('[data-sign-out]').trigger('click')
      await flushPromises()

      expect(api.logout).toHaveBeenCalledTimes(1)
      expect(wrapper.find('aside').exists()).toBe(false)
      expect(wrapper.get('form').text()).not.toBe('')
      expect(wrapper.text()).toContain('已安全退出管理后台。')
    })

    it('退出后重新登录，若读不到运行状态就显示状态未知，而不是上一个会话的状态', async () => {
      const running = await fakeApi().getConfig()
      const getConfig = vi.fn<AdminApiClient['getConfig']>()
      getConfig.mockResolvedValueOnce({ ...running, config: { ...running.config, desiredState: 'running' } })
      getConfig.mockRejectedValue(new Error('offline'))
      const { wrapper } = await mountConsole('/', fakeApi({ getConfig }))
      expect(wrapper.get('[data-run-trigger]').text()).toBe('运行中')

      await wrapper.get('[data-user-trigger]').trigger('click')
      await wrapper.get('[data-sign-out]').trigger('click')
      await flushPromises()
      await wrapper.get('#auth-pass').setValue('secret')
      await wrapper.get('form').trigger('submit')
      await flushPromises()

      expect(wrapper.find('aside').exists()).toBe(true)
      expect(wrapper.get('[data-run-trigger]').text()).toBe('状态未知')
      expect(wrapper.text()).not.toContain('运行中')
    })

    it('最近一次读取失败时不再声称已暂停', async () => {
      const paused = await fakeApi().getConfig()
      const getConfig = vi.fn<AdminApiClient['getConfig']>()
      getConfig.mockResolvedValueOnce(paused)
      getConfig.mockRejectedValue(new Error('offline'))
      const { wrapper } = await mountConsole('/', fakeApi({ getConfig }))
      expect(wrapper.find('[data-paused-banner]').exists()).toBe(true)

      await wrapper.get('[data-run-trigger]').trigger('click')
      await flushPromises()

      expect(wrapper.get('[data-run-trigger]').text()).toBe('状态未知')
      expect(wrapper.find('[data-paused-banner]').exists()).toBe(false)
    })

    it('改密码后清掉共享的配置快照', async () => {
      const api = fakeApi({
        getSession: vi.fn(async () => ({ username: 'admin', csrfToken: 'csrf', forcePasswordChange: true })),
      })
      await useAdminConfig(api).load()
      expect(useAdminConfig(api).snapshot.value).not.toBeNull()

      const router = createAppRouter(createMemoryHistory())
      router.push('/')
      await router.isReady()
      const wrapper = mount(App, { global: { plugins: [router], provide: { [ADMIN_API_KEY as symbol]: api } }, attachTo: document.body })
      mounted.push(wrapper)
      await flushPromises()

      await wrapper.get('#auth-cur-pwd').setValue('old-password')
      await wrapper.get('#auth-new-pwd').setValue('new-password-1')
      await wrapper.get('#auth-cfm-pwd').setValue('new-password-1')
      await wrapper.get('form').trigger('submit')
      await flushPromises()

      expect(api.changePassword).toHaveBeenCalledTimes(1)
      expect(wrapper.text()).toContain('密码已更新')
      expect(useAdminConfig(api).snapshot.value).toBeNull()
    })
  })
})
