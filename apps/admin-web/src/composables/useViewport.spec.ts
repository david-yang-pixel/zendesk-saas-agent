import { installFakeMatchMedia } from '../test/match-media'
import { useViewport } from './useViewport'

const original = window.matchMedia

afterEach(() => {
  window.matchMedia = original
})

describe('useViewport', () => {
  it('is all false when matchMedia does not exist', () => {
    window.matchMedia = undefined as unknown as typeof window.matchMedia
    const v = useViewport()
    expect([v.below1280.value, v.below1024.value, v.below820.value]).toEqual([false, false, false])
  })

  it('tracks the three breakpoints, strictly below each width', () => {
    const resize = installFakeMatchMedia(1300)
    const v = useViewport()
    expect([v.below1280.value, v.below1024.value, v.below820.value]).toEqual([false, false, false])
    resize(1279)
    expect([v.below1280.value, v.below1024.value, v.below820.value]).toEqual([true, false, false])
    resize(1000)
    expect([v.below1280.value, v.below1024.value, v.below820.value]).toEqual([true, true, false])
    resize(800)
    expect([v.below1280.value, v.below1024.value, v.below820.value]).toEqual([true, true, true])
    resize(1280)
    expect(v.below1280.value).toBe(false)
  })
})
