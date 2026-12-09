import { vi } from 'vitest'

// Node 25 ships its own `localStorage` global that has no methods unless it is started with
// --localstorage-file, and it shadows jsdom's. Tests that touch storage install this instead.
export function installMemoryStorage(): Storage {
  const data = new Map<string, string>()
  const storage: Storage = {
    get length() { return data.size },
    key: (index) => Array.from(data.keys())[index] ?? null,
    getItem: (key) => data.get(key) ?? null,
    setItem: (key, value) => { data.set(key, String(value)) },
    removeItem: (key) => { data.delete(key) },
    clear: () => data.clear(),
  }
  vi.stubGlobal('localStorage', storage)
  return storage
}
