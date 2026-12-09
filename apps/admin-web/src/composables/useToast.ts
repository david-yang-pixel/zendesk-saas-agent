import { readonly, ref, type Ref } from 'vue'

export type ToastTone = 'ok' | 'fail'
export interface Toast { id: number; message: string; tone: ToastTone }

const OK_TOAST_MS = 3000

// Module-level on purpose: every caller shares one stack, shown by <ToastHost/>.
const toasts = ref<Toast[]>([])
let nextId = 1

function dismiss(id: number) {
  toasts.value = toasts.value.filter((toast) => toast.id !== id)
}

function show(message: string, tone: ToastTone = 'ok') {
  const id = nextId++
  toasts.value = [...toasts.value, { id, message, tone }]
  // A failure stays until it is dismissed, so it cannot be missed.
  if (tone === 'ok') setTimeout(() => dismiss(id), OK_TOAST_MS)
}

export function useToast(): {
  toasts: Readonly<Ref<readonly Toast[]>>
  show: (message: string, tone?: ToastTone) => void
  dismiss: (id: number) => void
} {
  return { toasts: readonly(toasts), show, dismiss }
}
