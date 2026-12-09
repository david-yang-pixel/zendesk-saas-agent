import { onBeforeUnmount, onMounted } from 'vue'
import { onBeforeRouteLeave } from 'vue-router'

/**
 * Warns before the user throws away unsaved edits (spec 5.4): a confirm dialog when
 * leaving through the router, the browser's own prompt on reload or tab close.
 */
export function useUnsavedGuard(isDirty: () => boolean, message: string): void {
  onBeforeRouteLeave(() => (isDirty() ? window.confirm(message) : true))

  function warnBeforeUnload(event: BeforeUnloadEvent) {
    if (!isDirty()) return
    event.preventDefault()
    event.returnValue = ''
  }

  onMounted(() => window.addEventListener('beforeunload', warnBeforeUnload))
  onBeforeUnmount(() => window.removeEventListener('beforeunload', warnBeforeUnload))
}
