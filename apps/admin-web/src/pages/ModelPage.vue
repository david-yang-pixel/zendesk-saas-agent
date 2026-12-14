<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import Notice from '../components/Notice.vue'
import PageHeader from '../components/PageHeader.vue'
import SegmentedControl from '../components/SegmentedControl.vue'
import { ADMIN_API_KEY } from '../api/client'
import type { AdminApiClient } from '../api/client'
import { useI18n } from '../composables/useI18n'
import { useToast } from '../composables/useToast'
import { useUnsavedGuard } from '../composables/useUnsavedGuard'
import { fill } from '../lib/interpolate'

const injectedApi = inject(ADMIN_API_KEY)
if (!injectedApi) throw new Error('Admin API client is not provided')
const api: AdminApiClient = injectedApi
const { t } = useI18n()
const toast = useToast()

function messageOf(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

// The agent speaks one of two protocols; each has its own official address.
type Provider = 'openai' | 'anthropic'
const DEFAULT_BASE_URL: Record<Provider, string> = {
  openai: 'https://api.openai.com/v1',
  anthropic: 'https://api.anthropic.com',
}

// ---- form state ----
const provider = ref<Provider>('openai')
const baseUrl = ref('')
const model = ref('')
const apiKey = ref('')
const apiKeyMasked = ref('')
const hasKey = ref(false)
const showKey = ref(false)
const reasoningEffort = ref('')

// What the server last had. The save button and the unsaved guard compare against it.
const saved = ref<{
  provider: Provider
  baseUrl: string
  model: string
  effort: string
  levels: string[] | null
  refusalFallback: boolean
}>({
  provider: 'openai',
  baseUrl: '',
  model: '',
  effort: '',
  levels: null,
  refusalFallback: false,
})
const loaded = ref(false)
const loadError = ref('')
const saveError = ref('')
const saving = ref(false)

// ---- reasoning levels: only valid for the API type + address + model they were detected for ----
const reasoningLevels = ref<string[] | null>(null)
// Anthropic only, detected with the levels: the model has a recommended fallback.
const refusalFallback = ref(false)
const levelsDetectedFor = ref('')
const levelsError = ref<{ key: string; message: string } | null>(null)
const detecting = ref(false)
let detectToken = 0

const modelKey = computed(() => `${provider.value}|${baseUrl.value.trim().replace(/\/+$/, '')}|${model.value.trim()}`)
const detectedLevels = computed(() => (levelsDetectedFor.value === modelKey.value ? reasoningLevels.value : null))
const detectError = computed(() => (levelsError.value?.key === modelKey.value ? levelsError.value.message : ''))

// Priority: detection error > not detected > no levels > nothing chosen > fine.
const effortHint = computed(() => {
  const levels = detectedLevels.value
  if (detectError.value) return { text: detectError.value, warn: true }
  if (levels === null) return { text: t('model.effort.undetected'), warn: true }
  if (levels.length === 0) return { text: t('model.effort.none'), warn: false }
  if (!levels.includes(reasoningEffort.value)) return { text: t('model.effort.choose'), warn: true }
  return { text: fill(t('model.effort.chosen'), { count: levels.length }), warn: false }
})

const detectedFallback = computed(() => provider.value === 'anthropic' && detectedLevels.value !== null && refusalFallback.value)

const providerOptions = computed(() =>
  (['openai', 'anthropic'] as const).map((value) => ({ value, label: t(`model.provider.${value}`) })),
)

// Switching the API type swaps an empty or official address for the new type's official one.
function chooseProvider(value: string) {
  const next: Provider = value === 'anthropic' ? 'anthropic' : 'openai'
  if (next === provider.value) return
  const current = baseUrl.value.trim().replace(/\/+$/, '')
  if (!current || current === DEFAULT_BASE_URL[provider.value]) baseUrl.value = DEFAULT_BASE_URL[next]
  provider.value = next
}

function originOf(url: string): string {
  try {
    return new URL(url.trim()).origin.toLowerCase()
  } catch {
    return url.trim().toLowerCase()
  }
}

// The server keeps a saved key only for the API type and host it was saved for.
const keyReusable = computed(
  () => hasKey.value && provider.value === saved.value.provider && originOf(baseUrl.value) === originOf(saved.value.baseUrl),
)

const effortOptions = computed(() =>
  (detectedLevels.value ?? []).map((value) => ({ value, label: t(`model.effort.level.${value}`, value) })),
)

const keyPlaceholder = computed(() => {
  if (keyReusable.value) {
    return apiKeyMasked.value ? fill(t('model.key.saved'), { masked: apiKeyMasked.value }) : t('model.key.saved_plain')
  }
  if (hasKey.value) return t('model.key.required')
  return t(provider.value === 'anthropic' ? 'model.key.placeholder_anthropic' : 'model.key.placeholder')
})

const dirty = computed(() => {
  if (!loaded.value) return false
  const base = saved.value
  return (
    apiKey.value.trim() !== '' ||
    provider.value !== base.provider ||
    baseUrl.value !== base.baseUrl ||
    model.value !== base.model ||
    reasoningEffort.value !== base.effort ||
    JSON.stringify(detectedLevels.value) !== JSON.stringify(base.levels) ||
    detectedFallback.value !== base.refusalFallback
  )
})

useUnsavedGuard(() => dirty.value, t('common.leave_unsaved'))

// A message about the previous input no longer applies once the input changes.
watch([provider, baseUrl, model, apiKey, reasoningEffort, detectedLevels], () => {
  saveError.value = ''
})

// ---- connection test ----
const testing = ref(false)
const testResult = ref<{
  ok: boolean
  statusCode: number | null
  latencyMs: number
  message: string
  sampleText: string
} | null>(null)
let testToken = 0

// A result belongs to the API type, address, model and key it was run with.
watch([provider, baseUrl, model, apiKey], () => {
  testToken += 1
  testResult.value = null
})

const testText = computed(() => {
  const result = testResult.value
  if (!result) return ''
  if (result.ok) return fill(t('model.test.ok'), { ms: result.latencyMs })
  if (result.statusCode) return fill(t('model.test.fail_http'), { status: result.statusCode, message: result.message })
  return fill(t('model.test.fail'), { message: result.message })
})

async function loadSettings() {
  loadError.value = ''
  try {
    const data = await api.getModelSettings()
    provider.value = data.provider === 'anthropic' ? 'anthropic' : 'openai'
    baseUrl.value = data.base_url || ''
    model.value = data.model || ''
    apiKeyMasked.value = data.api_key_masked || ''
    hasKey.value = Boolean(data.has_key)
    reasoningLevels.value = Array.isArray(data.reasoning_levels) ? data.reasoning_levels : null
    reasoningEffort.value = data.reasoning_effort || ''
    refusalFallback.value = data.refusal_fallback === true
    levelsDetectedFor.value = reasoningLevels.value ? modelKey.value : ''
    levelsError.value = null
    saved.value = {
      provider: provider.value,
      baseUrl: baseUrl.value,
      model: model.value,
      effort: reasoningEffort.value,
      levels: reasoningLevels.value ? [...reasoningLevels.value] : null,
      refusalFallback: detectedFallback.value,
    }
    loaded.value = true
  } catch (err) {
    loadError.value = fill(t('model.load_failed'), { message: messageOf(err) })
  }
}

async function testConnection() {
  const token = ++testToken
  testing.value = true
  testResult.value = null
  try {
    const res = await api.testModelConnection({
      provider: provider.value,
      base_url: baseUrl.value,
      model: model.value,
      api_key: apiKey.value || undefined,
    })
    if (token !== testToken) return
    testResult.value = {
      ok: res.ok,
      statusCode: res.status_code || null,
      latencyMs: res.latency_ms,
      message: res.message,
      sampleText: res.sample_text,
    }
    if (res.ok) void detectReasoningLevels()
  } catch (err) {
    if (token !== testToken) return
    testResult.value = { ok: false, statusCode: null, latencyMs: 0, message: messageOf(err), sampleText: '' }
  } finally {
    testing.value = false
  }
}

async function detectReasoningLevels() {
  const token = ++detectToken
  const detectedFor = modelKey.value
  detecting.value = true
  levelsError.value = null
  try {
    const res = await api.detectReasoningLevels({
      provider: provider.value,
      base_url: baseUrl.value,
      model: model.value,
      api_key: apiKey.value || undefined,
    })
    if (token !== detectToken) return
    if (!res.ok) {
      levelsError.value = { key: detectedFor, message: res.message }
      return
    }
    reasoningLevels.value = res.levels
    refusalFallback.value = res.refusal_fallback === true
    levelsDetectedFor.value = detectedFor
    if (!res.levels.includes(reasoningEffort.value)) reasoningEffort.value = ''
  } catch (err) {
    if (token === detectToken) levelsError.value = { key: detectedFor, message: messageOf(err) }
  } finally {
    if (token === detectToken) detecting.value = false
  }
}

async function saveSettings() {
  if (saving.value) return
  const levels = detectedLevels.value
  if (levels === null) {
    saveError.value = t('model.effort.undetected')
    return
  }
  if (levels.length > 0 && !levels.includes(reasoningEffort.value)) {
    saveError.value = t('model.effort.choose')
    return
  }
  if (hasKey.value && !keyReusable.value && !apiKey.value.trim()) {
    saveError.value = t('model.key.required')
    return
  }
  saving.value = true
  saveError.value = ''
  try {
    const effort = levels.length > 0 ? reasoningEffort.value : null
    const payload: Record<string, unknown> = {
      provider: provider.value,
      base_url: baseUrl.value,
      model: model.value,
      reasoning_levels: levels,
      reasoning_effort: effort,
    }
    if (provider.value === 'anthropic') payload.refusal_fallback = detectedFallback.value
    if (apiKey.value.trim()) payload.api_key = apiKey.value.trim()
    await api.saveModelSettings(payload)
    // Saved now; whatever the re-read below does, the form matches the server.
    saved.value = {
      provider: provider.value,
      baseUrl: baseUrl.value,
      model: model.value,
      effort: effort ?? '',
      levels: [...levels],
      refusalFallback: detectedFallback.value,
    }
    apiKey.value = ''
    toast.show(t('model.saved'))
    await loadSettings()
  } catch (err) {
    saveError.value = fill(t('model.save_failed'), { message: messageOf(err) })
  } finally {
    saving.value = false
  }
}

onMounted(loadSettings)
</script>

<template>
  <section class="model-page" data-page="model">
    <PageHeader
      :title="t('model.title')"
      :description="t('model.subtitle')"
      save-visible
      :dirty="dirty"
      :saving="saving"
      @save="saveSettings"
    />

    <div class="model-scroll">
      <div v-if="saveError || loadError" class="model-notices">
        <Notice v-if="saveError" tone="error">{{ saveError }}</Notice>
        <Notice v-if="loadError" tone="error">
          {{ loadError }}
          <template #action>
            <button type="button" class="link-btn" @click="loadSettings">{{ t('model.retry') }}</button>
          </template>
        </Notice>
      </div>

      <div v-if="loaded" class="form">
        <h2>{{ t('model.service.title') }}</h2>
        <div class="field" data-field="provider">
          <label id="model-provider-label">{{ t('model.provider.label') }}</label>
          <SegmentedControl
            :model-value="provider"
            :options="providerOptions"
            aria-labelledby="model-provider-label"
            @update:model-value="chooseProvider"
          />
          <p v-if="provider === 'anthropic'" class="note model-provider-note">{{ t('model.provider.anthropic_note') }}</p>
        </div>
        <div class="field">
          <label for="model-base-url">{{ t('model.base_url.label') }}</label>
          <div class="fi">
            <input id="model-base-url" v-model="baseUrl" type="text" autocomplete="off" spellcheck="false" :placeholder="DEFAULT_BASE_URL[provider]" />
          </div>
        </div>
        <div class="field">
          <label for="model-name">{{ t('model.name.label') }}</label>
          <div class="fi">
            <input id="model-name" v-model="model" type="text" autocomplete="off" spellcheck="false" />
          </div>
        </div>
        <div class="field">
          <label for="model-api-key">{{ t('model.key.label') }}</label>
          <div class="fi">
            <input
              id="model-api-key"
              v-model="apiKey"
              :type="showKey ? 'text' : 'password'"
              autocomplete="new-password"
              spellcheck="false"
              :placeholder="keyPlaceholder"
            />
            <button
              type="button"
              class="fi-r link-btn"
              data-test="toggle-key"
              :aria-label="showKey ? t('model.key.hide') : t('model.key.show')"
              :title="showKey ? t('model.key.hide') : t('model.key.show')"
              @click="showKey = !showKey"
            >
              <AppIcon :name="showKey ? 'eye-off' : 'eye'" :size="15" />
            </button>
          </div>
        </div>
        <div class="field-row model-test">
          <button type="button" class="btn" :disabled="testing" @click="testConnection">
            <AppIcon v-if="testing" name="refresh" :size="13" class="spinning" />
            {{ testing ? t('model.test.testing') : t('model.test.button') }}
          </button>
          <span v-if="testResult" :class="['st', testResult.ok ? 'ok' : 'fail']" role="status">
            <span class="dot" />{{ testText }}
          </span>
        </div>
        <p v-if="testResult?.sampleText" class="note model-sample">
          {{ fill(t('model.test.sample'), { text: testResult.sampleText }) }}
        </p>

        <div class="divider" />

        <h2>{{ t('model.effort.title') }}</h2>
        <p class="help">{{ t('model.effort.help') }}</p>
        <div data-field="effort">
          <SegmentedControl v-if="effortOptions.length" v-model="reasoningEffort" :options="effortOptions" />
        </div>
        <p :class="['note', 'model-hint', { warn: effortHint.warn }]" data-test="effort-hint">{{ effortHint.text }}</p>
        <p v-if="detectedFallback" class="note model-hint" data-test="fallback-note">{{ t('model.effort.fallback') }}</p>
        <div class="field-row">
          <button
            type="button"
            class="btn ghost model-detect"
            :disabled="detecting || !baseUrl.trim() || !model.trim()"
            @click="detectReasoningLevels"
          >
            <AppIcon name="refresh" :size="13" :class="{ spinning: detecting }" />
            {{ detecting ? t('model.effort.detecting') : t('model.effort.detect') }}
          </button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.model-page { flex: 1; min-height: 0; display: flex; flex-direction: column; }
.model-scroll { flex: 1; min-height: 0; overflow-y: auto; }
.model-notices { width: 620px; max-width: 100%; padding: 16px 28px 0; display: flex; flex-direction: column; gap: 8px; }
.model-provider-note { margin: 6px 0 0; }
.fi .app-icon { color: var(--muted); }
.fi-r { cursor: pointer; }
.model-test { flex-wrap: wrap; margin-bottom: 8px; }
.model-test .st { white-space: normal; overflow-wrap: anywhere; min-width: 0; }
.model-sample { margin: 0 0 14px; overflow-wrap: anywhere; }
.model-hint { margin: 0 0 10px; }
.model-hint.warn { color: var(--amber); }
.model-detect { padding-left: 0; }
</style>
