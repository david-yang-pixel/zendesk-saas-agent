import { getCurrentScope, onScopeDispose, ref, type Ref } from 'vue'

// "Below N" is strictly narrower than N pixels (spec 5.2), hence the fractional max-width.
function track(query: string): Ref<boolean> {
  const matches = ref(false)
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return matches

  const list = window.matchMedia(query)
  matches.value = list.matches
  const update = () => { matches.value = list.matches }
  list.addEventListener?.('change', update)
  if (getCurrentScope()) onScopeDispose(() => list.removeEventListener?.('change', update))
  return matches
}

/** The three narrow-screen breakpoints of the shell. All false where matchMedia is missing (jsdom). */
export function useViewport(): { below1280: Ref<boolean>; below1024: Ref<boolean>; below820: Ref<boolean> } {
  return {
    below1280: track('(max-width: 1279.98px)'),
    below1024: track('(max-width: 1023.98px)'),
    below820: track('(max-width: 819.98px)'),
  }
}
