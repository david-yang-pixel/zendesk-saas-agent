import { useToast } from './useToast'

afterEach(() => {
  vi.useRealTimers()
})

describe('useToast', () => {
  it('stacks toasts, and an ok toast closes itself after 3 seconds', () => {
    vi.useFakeTimers()
    const { toasts, show } = useToast()
    show('已保存')
    show('已跳过 #5868')
    expect(toasts.value.map((toast) => toast.message)).toEqual(['已保存', '已跳过 #5868'])
    expect(toasts.value.every((toast) => toast.tone === 'ok')).toBe(true)

    vi.advanceTimersByTime(2999)
    expect(toasts.value).toHaveLength(2)
    vi.advanceTimersByTime(1)
    expect(toasts.value).toHaveLength(0)
  })

  it('a failure stays until it is dismissed', () => {
    vi.useFakeTimers()
    const { toasts, show, dismiss } = useToast()
    show('保存失败', 'fail')
    vi.advanceTimersByTime(60_000)
    expect(toasts.value).toHaveLength(1)
    expect(toasts.value[0].tone).toBe('fail')
    dismiss(toasts.value[0].id)
    expect(toasts.value).toHaveLength(0)
  })
})
