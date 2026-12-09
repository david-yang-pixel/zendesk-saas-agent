import { installMemoryStorage } from '../test/memory-storage'
import { useSidebarWidth, resolveDragWidth, SIDEBAR_DEFAULT, SIDEBAR_MAX, SIDEBAR_MIN } from './useSidebarWidth'

const KEY = 'zd_sidebar_width'

let storage: Storage
beforeEach(() => { storage = installMemoryStorage() })
afterEach(() => vi.unstubAllGlobals())

function pointer(type: string, clientX: number, button = 0) {
  return new MouseEvent(type, { clientX, button, cancelable: true }) as PointerEvent
}

describe('resolveDragWidth', () => {
  it('collapses below 120 and keeps the last width', () => {
    expect(resolveDragWidth(100, 240)).toEqual({ width: 240, collapsed: true })
    expect(resolveDragWidth(119, 240).collapsed).toBe(true)
    expect(resolveDragWidth(120, 240).collapsed).toBe(false)
  })

  it('clamps to 180–320 otherwise', () => {
    expect(resolveDragWidth(400, 240)).toEqual({ width: 320, collapsed: false })
    expect(resolveDragWidth(150, 240)).toEqual({ width: 180, collapsed: false })
    expect(resolveDragWidth(250, 240)).toEqual({ width: 250, collapsed: false })
  })
})

describe('useSidebarWidth', () => {
  it('starts at the default width', () => {
    const sidebar = useSidebarWidth()
    expect(sidebar.width.value).toBe(SIDEBAR_DEFAULT)
    expect(sidebar.collapsed.value).toBe(false)
  })

  it('restores a stored width', () => {
    localStorage.setItem(KEY, '250')
    expect(useSidebarWidth().width.value).toBe(250)
  })

  it('clamps a stored width that is out of range and ignores garbage', () => {
    localStorage.setItem(KEY, '900')
    expect(useSidebarWidth().width.value).toBe(SIDEBAR_MAX)
    localStorage.setItem(KEY, '50')
    expect(useSidebarWidth().width.value).toBe(SIDEBAR_MIN)
    localStorage.setItem(KEY, 'wide')
    expect(useSidebarWidth().width.value).toBe(SIDEBAR_DEFAULT)
  })

  it('restores a stored 0 as collapsed', () => {
    localStorage.setItem(KEY, '0')
    const sidebar = useSidebarWidth()
    expect(sidebar.collapsed.value).toBe(true)
    expect(sidebar.width.value).toBe(SIDEBAR_DEFAULT)
  })

  it('ignores the old zd_sidebar_collapsed key', () => {
    localStorage.setItem('zd_sidebar_collapsed', 'true')
    const sidebar = useSidebarWidth()
    expect(sidebar.collapsed.value).toBe(false)
    expect(localStorage.getItem(KEY)).toBeNull()
  })

  it('follows the pointer while dragging and stores the width on release', () => {
    const sidebar = useSidebarWidth()
    sidebar.onPointerDown(pointer('pointerdown', 208))
    window.dispatchEvent(pointer('pointermove', 268))
    expect(sidebar.width.value).toBe(268)
    expect(sidebar.dragging.value).toBe(true)
    window.dispatchEvent(pointer('pointerup', 268))
    expect(sidebar.dragging.value).toBe(false)
    expect(localStorage.getItem(KEY)).toBe('268')

    // Listeners are gone after release.
    window.dispatchEvent(pointer('pointermove', 300))
    expect(sidebar.width.value).toBe(268)
  })

  it('limits the dragged width to 320', () => {
    const sidebar = useSidebarWidth()
    sidebar.onPointerDown(pointer('pointerdown', 208))
    window.dispatchEvent(pointer('pointermove', 900))
    window.dispatchEvent(pointer('pointerup', 900))
    expect(sidebar.width.value).toBe(SIDEBAR_MAX)
    expect(localStorage.getItem(KEY)).toBe('320')
  })

  it('collapses below 120, stores 0, and comes back when dragged past 120', () => {
    const sidebar = useSidebarWidth()
    sidebar.onPointerDown(pointer('pointerdown', 208))
    window.dispatchEvent(pointer('pointermove', 100))
    window.dispatchEvent(pointer('pointerup', 100))
    expect(sidebar.collapsed.value).toBe(true)
    expect(localStorage.getItem(KEY)).toBe('0')

    // From the 56px rail the handle sits at x = 56.
    sidebar.onPointerDown(pointer('pointerdown', 56))
    window.dispatchEvent(pointer('pointermove', 130))
    window.dispatchEvent(pointer('pointerup', 130))
    expect(sidebar.collapsed.value).toBe(false)
    expect(sidebar.width.value).toBe(SIDEBAR_MIN)
    expect(localStorage.getItem(KEY)).toBe('180')
  })

  it('a click without movement changes nothing', () => {
    localStorage.setItem(KEY, '250')
    const sidebar = useSidebarWidth()
    sidebar.onPointerDown(pointer('pointerdown', 250))
    window.dispatchEvent(pointer('pointerup', 250))
    expect(sidebar.width.value).toBe(250)
    expect(sidebar.collapsed.value).toBe(false)
  })

  it('ignores a non-primary button', () => {
    const sidebar = useSidebarWidth()
    sidebar.onPointerDown(pointer('pointerdown', 208, 2))
    expect(sidebar.dragging.value).toBe(false)
  })

  it('toggle switches between the rail and the last width', () => {
    localStorage.setItem(KEY, '260')
    const sidebar = useSidebarWidth()
    sidebar.toggle()
    expect(sidebar.collapsed.value).toBe(true)
    expect(localStorage.getItem(KEY)).toBe('0')
    sidebar.toggle()
    expect(sidebar.collapsed.value).toBe(false)
    expect(sidebar.width.value).toBe(260)
    expect(localStorage.getItem(KEY)).toBe('260')
  })

  it('still works when localStorage throws', () => {
    vi.spyOn(storage, 'getItem').mockImplementation(() => { throw new Error('denied') })
    vi.spyOn(storage, 'setItem').mockImplementation(() => { throw new Error('denied') })
    const sidebar = useSidebarWidth()
    expect(sidebar.width.value).toBe(SIDEBAR_DEFAULT)
    sidebar.toggle()
    expect(sidebar.collapsed.value).toBe(true)
  })
})
