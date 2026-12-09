import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue'

export const SIDEBAR_MIN = 180
export const SIDEBAR_MAX = 320
export const SIDEBAR_DEFAULT = 208
export const SIDEBAR_COLLAPSE_AT = 120
export const SIDEBAR_ICON = 56

const STORAGE_KEY = 'zd_sidebar_width'

/**
 * Turns the width the pointer asks for into what the sidebar does (spec 5.2): below
 * COLLAPSE_AT it folds into the icon rail and remembers `lastWidth`; otherwise it is
 * clamped to [MIN, MAX].
 */
export function resolveDragWidth(raw: number, lastWidth: number): { width: number; collapsed: boolean } {
  if (raw < SIDEBAR_COLLAPSE_AT) return { width: lastWidth, collapsed: true }
  return { width: Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, raw)), collapsed: false }
}

function readStored(): { width: number; collapsed: boolean } {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    if (stored !== null) {
      const value = Number(stored)
      if (stored.trim() !== '' && Number.isFinite(value)) {
        if (value <= 0) return { width: SIDEBAR_DEFAULT, collapsed: true }
        return { width: Math.min(SIDEBAR_MAX, Math.max(SIDEBAR_MIN, value)), collapsed: false }
      }
    }
  } catch {
    // storage unavailable: use the default
  }
  return { width: SIDEBAR_DEFAULT, collapsed: false }
}

export function useSidebarWidth(): {
  /** The width when expanded; while collapsed, the width it returns to. */
  width: Ref<number>
  collapsed: Ref<boolean>
  dragging: Ref<boolean>
  onPointerDown(event: PointerEvent): void
  toggle(): void
} {
  const initial = readStored()
  const width = ref(initial.width)
  const collapsed = ref(initial.collapsed)
  const dragging = ref(false)

  function persist() {
    try {
      localStorage.setItem(STORAGE_KEY, String(collapsed.value ? 0 : width.value))
    } catch {
      // storage unavailable: the width just won't survive a reload
    }
  }

  let stopDrag: (() => void) | null = null

  function onPointerDown(event: PointerEvent) {
    if (event.button !== 0) return
    event.preventDefault()
    stopDrag?.()

    const startX = event.clientX
    const startWidth = collapsed.value ? SIDEBAR_ICON : width.value

    function onMove(move: PointerEvent) {
      const next = resolveDragWidth(startWidth + (move.clientX - startX), width.value)
      width.value = next.width
      collapsed.value = next.collapsed
    }
    function end() {
      stopDrag = null
      dragging.value = false
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      persist()
    }

    stopDrag = end
    dragging.value = true
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  function toggle() {
    collapsed.value = !collapsed.value
    persist()
  }

  if (getCurrentScope()) onScopeDispose(() => stopDrag?.())

  return { width, collapsed, dragging, onPointerDown, toggle }
}
