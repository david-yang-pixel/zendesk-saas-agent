import { flushPromises, mount } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import type { VueWrapper } from '@vue/test-utils'
import { RouterView, createMemoryHistory, createRouter } from 'vue-router'
import { useUnsavedGuard } from './useUnsavedGuard'

const mounted: VueWrapper[] = []

async function mountGuarded(dirty: { value: boolean }) {
  const Guarded = defineComponent({
    setup() {
      useUnsavedGuard(() => dirty.value, '有修改未保存，确定离开吗？')
      return () => h('div', 'rules')
    },
  })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/rules', component: Guarded },
      { path: '/tools', component: { render: () => h('div', 'tools') } },
    ],
  })
  router.push('/rules')
  await router.isReady()
  const wrapper = mount(defineComponent({ render: () => h(RouterView) }), { global: { plugins: [router] } })
  mounted.push(wrapper)
  return { router, wrapper }
}

afterEach(() => {
  vi.restoreAllMocks()
  // a mounted guard keeps its beforeunload listener, which would leak into the next test
  mounted.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('useUnsavedGuard', () => {
  it('leaves without asking when nothing changed', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { router } = await mountGuarded({ value: false })
    await router.push('/tools')
    await flushPromises()
    expect(confirm).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/tools')
  })

  it('asks before leaving with unsaved changes, and stays when the user says no', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { router } = await mountGuarded({ value: true })
    await router.push('/tools')
    await flushPromises()
    expect(confirm).toHaveBeenCalledWith('有修改未保存，确定离开吗？')
    expect(router.currentRoute.value.path).toBe('/rules')
  })

  it('leaves when the user confirms', async () => {
    vi.spyOn(window, 'confirm').mockReturnValue(true)
    const { router } = await mountGuarded({ value: true })
    await router.push('/tools')
    await flushPromises()
    expect(router.currentRoute.value.path).toBe('/tools')
  })

  it('asks the browser to confirm a reload or tab close only while dirty, and stops after unmount', async () => {
    const dirty = { value: true }
    const { wrapper } = await mountGuarded(dirty)

    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)

    dirty.value = false
    const cleanEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(cleanEvent)
    expect(cleanEvent.defaultPrevented).toBe(false)

    dirty.value = true
    wrapper.unmount()
    const afterUnmount = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(afterUnmount)
    expect(afterUnmount.defaultPrevented).toBe(false)
  })
})
