// jsdom has no matchMedia. This installs a fake one that answers `(max-width: Npx)`
// queries for a window of the given width, and returns a function that resizes it.
export function installFakeMatchMedia(width: number): (next: number) => void {
  const listeners = new Set<() => void>()
  let current = width
  window.matchMedia = ((query: string) => {
    const max = Number(/max-width:\s*([\d.]+)px/.exec(query)?.[1])
    let callback: (() => void) | null = null
    return {
      get matches() { return current <= max },
      media: query,
      addEventListener: (_type: string, fn: () => void) => { callback = fn; listeners.add(fn) },
      removeEventListener: () => { if (callback) listeners.delete(callback) },
    } as unknown as MediaQueryList
  }) as typeof window.matchMedia
  return (next) => {
    current = next
    for (const fn of listeners) fn()
  }
}
