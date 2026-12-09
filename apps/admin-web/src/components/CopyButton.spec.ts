import { flushPromises, mount } from '@vue/test-utils'
import { useToast } from '../composables/useToast'
import CopyButton from './CopyButton.vue'

const writeText = vi.fn()

beforeEach(() => {
  writeText.mockReset()
  Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
})

afterEach(() => vi.useRealTimers())

describe('CopyButton', () => {
  it('copies the text and shows 已复制 for 1.5 seconds', async () => {
    vi.useFakeTimers()
    writeText.mockResolvedValue(undefined)
    const wrapper = mount(CopyButton, { props: { text: '{"a":1}' } })
    expect(wrapper.text()).toBe('复制')

    await wrapper.trigger('click')
    await flushPromises()
    expect(writeText).toHaveBeenCalledWith('{"a":1}')
    expect(wrapper.text()).toBe('已复制')

    vi.advanceTimersByTime(1499)
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toBe('已复制')
    vi.advanceTimersByTime(1)
    await wrapper.vm.$nextTick()
    expect(wrapper.text()).toBe('复制')
  })

  it('does not claim success when the clipboard refuses', async () => {
    writeText.mockRejectedValue(new Error('denied'))
    const { toasts, dismiss } = useToast()
    const wrapper = mount(CopyButton, { props: { text: 'x' } })
    await wrapper.trigger('click')
    await flushPromises()
    expect(wrapper.text()).toBe('复制')
    expect(toasts.value.map((toast) => [toast.message, toast.tone])).toEqual([['复制失败', 'fail']])
    toasts.value.forEach((toast) => dismiss(toast.id))
  })
})
