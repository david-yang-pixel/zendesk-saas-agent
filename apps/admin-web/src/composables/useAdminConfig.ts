import { ref, shallowRef, type Ref } from 'vue'
import { AdminApiHttpError, type AdminApiClient } from '../api/client'
import type { AdminConfig, AdminConfigSnapshot, AgentDesiredState } from '../types'

// One config and one revision for the whole console (spec 5.3): the sidebar's
// run / pause switch and the Rules page read and write through this store.
// A shallow ref: the snapshot is replaced as a whole, never edited in place, and
// stays a plain object, so pages can `structuredClone(snapshot.config)` for a draft.
const snapshot = shallowRef<AdminConfigSnapshot | null>(null)
const loadError = ref('')

// Bumped by every load start and every successful save. A load only applies its
// result when nothing newer has happened since it started.
let epoch = 0
// Saves run one at a time, so each one sees the revision the previous one returned.
let queue: Promise<unknown> = Promise.resolve()

function enqueue<T>(task: () => Promise<T>): Promise<T> {
  const run = queue.then(task)
  queue = run.catch(() => undefined)
  return run
}

/**
 * Forgets everything the store holds (sign-out, password change): the next session
 * must not see the previous one's run state. A load still in flight is dropped too.
 */
export function clearAdminConfig(): void {
  epoch += 1
  snapshot.value = null
  loadError.value = ''
}

/** Tests only. */
export function resetAdminConfigStore(): void {
  clearAdminConfig()
  epoch = 0
  queue = Promise.resolve()
}

export function useAdminConfig(api: AdminApiClient): {
  snapshot: Readonly<Ref<AdminConfigSnapshot | null>>
  loadError: Readonly<Ref<string>>
  load(): Promise<void>
  save(edit: (latest: AdminConfig) => AdminConfig): Promise<AdminConfigSnapshot>
  setDesiredState(state: AgentDesiredState): Promise<void>
} {
  async function load(): Promise<void> {
    const mine = ++epoch
    try {
      const loaded = await api.getConfig()
      if (mine !== epoch) return
      snapshot.value = loaded
      loadError.value = ''
    } catch (error) {
      if (mine !== epoch) return
      loadError.value = error instanceof Error ? error.message : String(error)
    }
  }

  /** Saves against the latest revision and adopts what the server returns. */
  function commit(build: (current: AdminConfigSnapshot) => AdminConfig): Promise<AdminConfigSnapshot> {
    return enqueue(async () => {
      const current = snapshot.value
      if (!current) throw new Error('The configuration has not been loaded yet')
      const saved = await api.saveConfig({ expectedRevision: current.revision, config: build(current) })
      epoch += 1
      snapshot.value = saved
      loadError.value = ''
      return saved
    })
  }

  /**
   * Applies `edit` to the latest saved config when this save's turn comes, so a
   * run / pause change still in flight is kept instead of being written back.
   */
  function save(edit: (latest: AdminConfig) => AdminConfig): Promise<AdminConfigSnapshot> {
    return commit((current) => edit(current.config))
  }

  /** Saves the last saved config with only `desiredState` changed, never an unsaved draft. */
  async function setDesiredState(state: AgentDesiredState): Promise<void> {
    try {
      await commit((current) => ({ ...current.config, desiredState: state }))
    } catch (error) {
      if (error instanceof AdminApiHttpError && error.status === 409) await load()
      throw error
    }
  }

  return { snapshot, loadError, load, save, setDesiredState }
}
