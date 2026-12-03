<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import EmptyState from '../components/EmptyState.vue'
import { ADMIN_API_KEY } from '../api/client'
import type { AdminApiClient } from '../api/client'
import { useI18n } from '../composables/useI18n'

const injectedApi = inject(ADMIN_API_KEY)
if (!injectedApi) throw new Error('Admin API client is not provided')
const api: AdminApiClient = injectedApi
const { t, locale } = useI18n()

const provider = ref('openai')
const baseUrl = ref('')
const model = ref('')
const apiKey = ref('')
const apiKeyMasked = ref('********')
const hasKey = ref(false)
const showKey = ref(false)

const reasoningLevels = ref<string[] | null>(null)
const reasoningEffort = ref('')
const levelsDetectedFor = ref('')
const detecting = ref(false)
const levelsError = ref('')
const modelKey = computed(() => `${baseUrl.value.trim().replace(/\/+$/, '')}|${model.value.trim()}`)
const detectedLevels = computed(() => (levelsDetectedFor.value === modelKey.value ? reasoningLevels.value : null))
const effortHint = computed(() => {
  const levels = detectedLevels.value
  if (levelsError.value) return levelsError.value
  if (levels === null) return t('model.effort.undetected')
  if (levels.length === 0) return t('model.effort.none')
  if (!levels.includes(reasoningEffort.value)) return t('model.effort.choose')
  return t('model.effort.chosen').replace('{count}', String(levels.length))
})
const effortHintWarning = computed(() => {
  const levels = detectedLevels.value
  return Boolean(levelsError.value) || levels === null || (levels.length > 0 && !levels.includes(reasoningEffort.value))
})

const loading = ref(false)
const testing = ref(false)
const testResult = ref<{
  ok: boolean
  status_code: number
  latency_ms: number
  message: string
  sample_text: string
} | null>(null)
const saveMessage = ref('')
const errorMessage = ref('')

const endpointHost = computed(() => {
  if (!baseUrl.value.trim()) return '未配置网关'
  try {
    return new URL(baseUrl.value).host
  } catch {
    return baseUrl.value
  }
})

async function loadSettings() {
  loading.value = true
  errorMessage.value = ''
  try {
    const data = await api.getModelSettings()
    provider.value = data.provider || 'openai'
    baseUrl.value = data.base_url || ''
    model.value = data.model || ''
    apiKeyMasked.value = data.api_key_masked || '********'
    hasKey.value = data.has_key || false
    reasoningLevels.value = Array.isArray(data.reasoning_levels) ? data.reasoning_levels : null
    reasoningEffort.value = data.reasoning_effort || ''
    levelsDetectedFor.value = reasoningLevels.value ? modelKey.value : ''
  } catch (err: any) {
    errorMessage.value = err.message || '获取模型配置失败'
  } finally {
    loading.value = false
  }
}

async function testConnection() {
  testing.value = true
  testResult.value = null
  try {
    const res = await api.testModelConnection({
      base_url: baseUrl.value,
      model: model.value,
      api_key: apiKey.value || undefined,
    })
    testResult.value = res
    if (res.ok) void detectReasoningLevels()
  } catch (err: any) {
    testResult.value = {
      ok: false,
      status_code: 500,
      latency_ms: 0,
      message: err.message || '连接测试异常',
      sample_text: '',
    }
  } finally {
    testing.value = false
  }
}

async function detectReasoningLevels() {
  detecting.value = true
  levelsError.value = ''
  const detectedFor = modelKey.value
  try {
    const res = await api.detectReasoningLevels({
      base_url: baseUrl.value,
      model: model.value,
      api_key: apiKey.value || undefined,
    })
    if (!res.ok) {
      levelsError.value = res.message
      return
    }
    reasoningLevels.value = res.levels
    levelsDetectedFor.value = detectedFor
    if (!res.levels.includes(reasoningEffort.value)) reasoningEffort.value = ''
  } catch (err: any) {
    levelsError.value = err.message || '思考程度检测失败'
  } finally {
    detecting.value = false
  }
}

async function saveSettings() {
  const levels = detectedLevels.value
  if (levels === null) {
    errorMessage.value = t('model.effort.undetected')
    return
  }
  if (levels.length > 0 && !levels.includes(reasoningEffort.value)) {
    errorMessage.value = t('model.effort.choose')
    return
  }
  loading.value = true
  saveMessage.value = ''
  errorMessage.value = ''
  try {
    const payload: any = {
      provider: provider.value,
      base_url: baseUrl.value,
      model: model.value,
      reasoning_levels: levels,
      reasoning_effort: levels.length > 0 ? reasoningEffort.value : null,
    }
    if (apiKey.value.trim()) {
      payload.api_key = apiKey.value.trim()
    }
    await api.saveModelSettings(payload)
    saveMessage.value = '模型配置已保存并立即生效，Pi Agent 无需重启即可应用新模型。'
    apiKey.value = ''
    await loadSettings()
    setTimeout(() => {
      saveMessage.value = ''
    }, 5000)
  } catch (err: any) {
    errorMessage.value = err.message || '保存配置失败'
  } finally {
    loading.value = false
  }
}

interface SkillItem {
  name: string
  description: string
  path: string
  content: string
}

const skills = ref<SkillItem[]>([])
const selectedSkill = ref<SkillItem | null>(null)
const editingPrompt = ref('')
const savingSkill = ref(false)
const skillMessage = ref('')

const isPromptDirty = computed(() => {
  if (!selectedSkill.value) return false
  return editingPrompt.value !== selectedSkill.value.content
})

async function loadSkills() {
  try {
    const list = await api.getSkills()
    skills.value = list || []
    if (skills.value.length > 0 && !selectedSkill.value) {
      selectSkill(skills.value[0])
    }
  } catch (err: any) {
    console.warn('Failed to load skills/prompts:', err)
  }
}

function selectSkill(s: SkillItem) {
  selectedSkill.value = s
  editingPrompt.value = s.content
  skillMessage.value = ''
}

async function saveSkillPrompt() {
  if (!selectedSkill.value) return
  savingSkill.value = true
  skillMessage.value = ''
  try {
    await api.saveSkill(selectedSkill.value.name, editingPrompt.value)
    selectedSkill.value.content = editingPrompt.value
    skillMessage.value = `人设与 Prompt「${selectedSkill.value.name}」已保存并热重载生效。`
    setTimeout(() => {
      skillMessage.value = ''
    }, 4000)
  } catch (err: any) {
    errorMessage.value = `保存 Prompt 失败：${err.message}`
  } finally {
    savingSkill.value = false
  }
}

onMounted(() => {
  loadSettings()
  loadSkills()
})
</script>

<template>
  <div class="model-workbench">
    <!-- Top Studio Header Bar -->
    <header class="studio-topbar">
      <div class="studio-topbar__copy">
        <h1>{{ t('model.title') }}</h1>
        <p>{{ t('model.subtitle') }}</p>
      </div>
      <div class="studio-topbar__actions">
        <button type="button" class="btn btn--secondary btn--sm btn-test" :disabled="testing" @click="testConnection">
          <AppIcon name="activity" :size="14" :class="{ spinning: testing }" />
          <span>{{ testing ? t('model.btn.testing') : t('model.btn.test') }}</span>
        </button>
        <button type="button" class="btn btn--primary btn--sm btn-save" :disabled="loading" @click="saveSettings">
          <AppIcon name="check" :size="14" />
          <span>{{ loading ? t('model.btn.saving') : t('model.btn.save') }}</span>
        </button>
      </div>
    </header>

    <!-- Live Inference Route Strip (Visual Topology Banner) -->
    <section class="route-strip dot-canvas" aria-label="模型推理链路预览">
      <div class="route-flow">
        <div class="route-node route-node--origin">
          <span class="route-node__icon"><AppIcon name="cpu" :size="14" /></span>
          <div>
            <strong>Pi Agent</strong>
            <small>Casework Sandbox</small>
          </div>
        </div>

        <div class="route-edge">
          <span class="route-edge__line" />
          <span class="route-edge__pill mono">{{ provider }}</span>
        </div>

        <div class="route-node">
          <span class="route-node__icon"><AppIcon name="globe" :size="14" /></span>
          <div>
            <strong class="mono">{{ endpointHost }}</strong>
            <small>{{ hasKey ? `Key ${apiKeyMasked}` : '未配置密钥' }}</small>
          </div>
        </div>

        <div class="route-edge">
          <span :class="['route-edge__line', testResult ? (testResult.ok ? 'edge--ok' : 'edge--fail') : '']" />
          <span
            v-if="testResult"
            :class="['route-edge__pill', 'mono', 'tabular', testResult.ok ? 'pill--ok' : 'pill--fail']"
          >
            {{ testResult.ok ? `${testResult.latency_ms} ms` : `HTTP ${testResult.status_code}` }}
          </span>
          <span v-else class="route-edge__pill">Responses</span>
        </div>

        <div class="route-node route-node--target">
          <span class="route-node__icon"><AppIcon name="zap" :size="14" /></span>
          <div>
            <strong class="mono">{{ model || '未选择模型' }}</strong>
            <small>
              {{ reasoningEffort ? `Effort: ${t(`model.effort.level.${reasoningEffort}`, reasoningEffort)} (${reasoningEffort})` : '默认推理深度' }}
            </small>
          </div>
        </div>
      </div>

      <!-- Inline Notices & Ping Result -->
      <div v-if="saveMessage" class="alert-strip alert-strip--success strip-alert" role="status">
        <AppIcon name="check-circle" :size="15" class="alert-strip__icon" />
        <span>{{ saveMessage }}</span>
      </div>
      <div v-if="errorMessage" class="alert-strip alert-strip--danger strip-alert" role="alert">
        <AppIcon name="alert" :size="15" class="alert-strip__icon" />
        <span>{{ errorMessage }}</span>
      </div>

      <div v-if="testResult" :class="['ping-strip', testResult.ok ? 'ping-strip--ok' : 'ping-strip--fail']" role="status">
        <div class="ping-strip__main">
          <AppIcon :name="testResult.ok ? 'check-circle' : 'x-circle'" :size="15" />
          <strong>{{ testResult.ok ? t('model.test.success') : t('model.test.failed') }}</strong>
          <span class="http-pill mono">HTTP {{ testResult.status_code }}</span>
          <span class="mono tabular ping-ms">{{ testResult.latency_ms }} ms</span>
          <span class="ping-msg">{{ testResult.message }}</span>
        </div>
        <div v-if="testResult.sample_text" class="ping-sample">
          <span>{{ t('model.test.sample') }}</span>
          <code class="mono">{{ testResult.sample_text }}</code>
        </div>
      </div>
    </section>

    <!-- Dual-Pane Studio: Left Gateway & Effort | Right Full-Height Prompt Studio -->
    <div class="studio-split">
      <!-- Left Pane: Gateway + Reasoning Effort -->
      <section class="gateway-pane">
        <div class="pane-section">
          <div class="pane-section__head">
            <h2>{{ t('model.card.gateway') }}</h2>
            <p>{{ t('model.card.gateway_desc') }}</p>
          </div>

          <div class="pane-form">
            <div class="field-group">
              <label class="field-label" for="model-provider">{{ t('model.provider.label') }}</label>
              <select id="model-provider" v-model="provider" class="field-select">
                <option value="openai">OpenAI 兼容接口（Tokener / OpenAI / 代理网关）</option>
                <option value="azure">Azure OpenAI</option>
                <option value="anthropic">Anthropic Claude</option>
                <option value="custom">自定义私有网关</option>
              </select>
            </div>

            <div class="field-group">
              <label class="field-label" for="model-base-url">{{ t('model.base_url.label') }}</label>
              <input
                id="model-base-url"
                v-model="baseUrl"
                type="text"
                class="field-input studio-input mono"
                placeholder="https://api.tokener.dev/v1"
              />
              <span class="field-hint">例如 <code>https://api.tokener.dev/v1</code> 或 <code>https://api.openai.com/v1</code></span>
            </div>

            <div class="field-group">
              <label class="field-label" for="model-name">{{ t('model.name.label') }}</label>
              <input
                id="model-name"
                v-model="model"
                type="text"
                class="field-input studio-input mono"
                placeholder="gpt-5.6-terra"
              />
              <span class="field-hint">常用示例：<code>gpt-5.6-terra</code>、<code>gpt-5.5</code>、<code>gpt-4o</code></span>
            </div>

            <div class="field-group">
              <label class="field-label" for="model-api-key">{{ t('model.key.label') }}</label>
              <div class="secret-row">
                <input
                  v-if="!showKey"
                  id="model-api-key"
                  v-model="apiKey"
                  type="password"
                  class="field-input mono"
                  autocomplete="new-password"
                  :placeholder="hasKey ? t('model.key.configured') + apiKeyMasked + ' ' + t('model.key.override') : 'sk-...'"
                />
                <input
                  v-else
                  id="model-api-key"
                  v-model="apiKey"
                  type="text"
                  class="field-input mono"
                  autocomplete="off"
                  placeholder="sk-..."
                />
                <button
                  type="button"
                  class="btn btn--secondary"
                  :title="showKey ? (locale === 'zh-CN' ? '隐藏密钥' : 'Hide key') : (locale === 'zh-CN' ? '显示明文' : 'Show key')"
                  @click="showKey = !showKey"
                >
                  <AppIcon :name="showKey ? 'eye-off' : 'eye'" :size="14" />
                  <span>{{ showKey ? (locale === 'zh-CN' ? '隐藏' : 'Hide') : (locale === 'zh-CN' ? '显示' : 'Show') }}</span>
                </button>
              </div>
              <span class="field-hint">{{ t('model.key.hint') }}</span>
            </div>
          </div>
        </div>

        <div class="pane-section">
          <div class="pane-section__head pane-section__head--row">
            <div>
              <h2>{{ t('model.card.runtime') }}</h2>
              <p>{{ t('model.card.runtime_desc') }}</p>
            </div>
            <button
              type="button"
              class="btn btn--secondary btn--sm btn-detect"
              :disabled="detecting || !baseUrl.trim() || !model.trim()"
              @click="detectReasoningLevels"
            >
              <AppIcon name="refresh" :size="12" :class="{ spinning: detecting }" />
              <span>{{ detecting ? t('model.effort.detecting') : t('model.effort.detect') }}</span>
            </button>
          </div>

          <div v-if="detectedLevels?.length" class="effort-options" role="radiogroup">
            <label
              v-for="level in detectedLevels"
              :key="level"
              :class="['effort-option', { active: reasoningEffort === level }]"
            >
              <input v-model="reasoningEffort" type="radio" name="reasoningEffort" :value="level" />
              <span>{{ t(`model.effort.level.${level}`, level) }}</span>
              <code class="mono">{{ level }}</code>
            </label>
          </div>

          <p :class="['effort-hint', { 'effort-hint--warn': effortHintWarning }]">
            <AppIcon :name="effortHintWarning ? 'alert' : 'check-circle'" :size="13" />
            <span>{{ effortHint }}</span>
          </p>
        </div>
      </section>

      <!-- Right Pane: Full-Height Prompt & Persona Markdown Studio -->
      <section class="prompt-pane">
        <div class="prompt-pane__head">
          <div>
            <h2>{{ t('model.prompt.title') }}</h2>
            <p>{{ t('model.prompt.subtitle') }}</p>
          </div>
          <div class="prompt-pane__actions">
            <span v-if="skillMessage" class="prompt-saved-msg" role="status">
              <AppIcon name="check-circle" :size="14" />
              <span>{{ skillMessage }}</span>
            </span>
            <button
              v-if="selectedSkill"
              type="button"
              class="btn btn--primary btn--sm"
              :disabled="savingSkill"
              @click="saveSkillPrompt"
            >
              <AppIcon name="check" :size="13" />
              <span>{{ savingSkill ? t('model.prompt.saving') : t('model.prompt.btn.save') }}</span>
            </button>
          </div>
        </div>

        <template v-if="skills.length > 0">
          <div class="skill-pill-bar" role="tablist" aria-label="Prompt 列表">
            <button
              v-for="s in skills"
              :key="s.name"
              type="button"
              role="tab"
              :aria-selected="selectedSkill?.name === s.name"
              :class="['skill-pill', { active: selectedSkill?.name === s.name }]"
              @click="selectSkill(s)"
            >
              <AppIcon name="file-text" :size="13" />
              <span class="mono">{{ s.name }}</span>
            </button>
          </div>

          <div v-if="selectedSkill" class="editor-container">
            <div class="editor-meta-bar">
              <div class="editor-meta-left">
                <code class="mono">{{ selectedSkill.path }}</code>
                <span v-if="selectedSkill.description" class="editor-desc">{{ selectedSkill.description }}</span>
              </div>
              <div class="editor-meta-right">
                <span v-if="isPromptDirty" class="dirty-tag">{{ locale === 'zh-CN' ? '未保存' : 'Unsaved' }}</span>
                <span class="mono tabular">{{ editingPrompt.length }} chars</span>
              </div>
            </div>
            <textarea
              v-model="editingPrompt"
              class="prompt-textarea"
              spellcheck="false"
              placeholder="输入 Markdown 格式的 System Prompt 或排障人设准则…"
            />
          </div>
        </template>

        <EmptyState
          v-else
          icon="file-text"
          title="暂未加载到 Skill / Prompt 文件"
          description="连接至后端 Admin API 后，可在此实时编辑并热更新客服排障规约。"
          class="prompt-empty"
        />
      </section>
    </div>
  </div>
</template>

<style scoped>
.model-workbench {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--bg-surface);
}

.studio-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 24px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.studio-topbar__copy h1 {
  margin: 0 0 2px;
  font-size: 17px;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--ink-primary);
}

.studio-topbar__copy p {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-secondary);
}

.studio-topbar__actions {
  display: flex;
  align-items: center;
  gap: 8px;
}

/* Visual Inference Route Strip */
.route-strip {
  padding: 16px 24px;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.route-flow {
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 0;
  max-width: 980px;
  margin: 0 auto;
}

.route-node {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 10px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  box-shadow: var(--shadow-xs);
  min-width: 190px;
}

.route-node--origin {
  border-color: var(--accent-border);
}

.route-node--target {
  border-color: var(--accent);
  background: var(--accent-softer);
}

.route-node__icon {
  width: 30px;
  height: 30px;
  border-radius: var(--radius-sm);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  display: grid;
  place-items: center;
  flex-shrink: 0;
}

.route-node--origin .route-node__icon,
.route-node--target .route-node__icon {
  background: var(--accent-soft);
  color: var(--accent);
}

.route-node strong {
  display: block;
  font-size: 13px;
  font-weight: 650;
  color: var(--ink-primary);
  line-height: 1.25;
}

.route-node small {
  display: block;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.route-edge {
  position: relative;
  flex: 1;
  min-width: 72px;
  max-width: 150px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.route-edge__line {
  position: absolute;
  left: 0;
  right: 0;
  top: 50%;
  height: 2px;
  background: var(--border-default);
}

.route-edge__line.edge--ok {
  background: var(--status-success);
}

.route-edge__line.edge--fail {
  background: var(--status-danger);
}

.route-edge__pill {
  position: relative;
  z-index: 1;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: 600;
}

.route-edge__pill.pill--ok {
  border-color: var(--status-success-border);
  background: var(--status-success-soft);
  color: var(--status-success);
}

.route-edge__pill.pill--fail {
  border-color: var(--status-danger-border);
  background: var(--status-danger-soft);
  color: var(--status-danger);
}

.strip-alert {
  margin-top: 12px;
}

.ping-strip {
  margin-top: 12px;
  padding: 10px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.ping-strip--ok {
  border-left: 3px solid var(--status-success);
}

.ping-strip--fail {
  border-left: 3px solid var(--status-danger);
}

.ping-strip__main {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  font-size: 12.5px;
}

.ping-strip--ok .ping-strip__main strong { color: var(--status-success); }
.ping-strip--fail .ping-strip__main strong { color: var(--status-danger); }

.http-pill {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: 600;
}

.ping-ms {
  font-weight: 600;
  color: var(--ink-primary);
}

.ping-msg {
  color: var(--ink-secondary);
}

.ping-sample {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 6px 10px;
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
  font-size: 12px;
  color: var(--ink-muted);
}

.ping-sample code {
  color: var(--accent);
}

/* Dual-Pane Studio */
.studio-split {
  flex: 1;
  min-height: 0;
  display: grid;
  grid-template-columns: minmax(380px, 44%) minmax(0, 56%);
  overflow: hidden;
}

.gateway-pane {
  overflow-y: auto;
  border-right: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  padding: 20px 24px 36px;
  display: flex;
  flex-direction: column;
  gap: 24px;
}

.pane-section {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.pane-section + .pane-section {
  padding-top: 22px;
  border-top: 1px solid var(--border-subtle);
}

.pane-section__head h2 {
  margin: 0 0 3px;
  font-size: 14.5px;
  font-weight: 650;
  color: var(--ink-primary);
}

.pane-section__head p {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.pane-section__head--row {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
}

.pane-form {
  display: flex;
  flex-direction: column;
  gap: 15px;
}

.secret-row {
  display: flex;
  gap: 8px;
}

.secret-row .field-input {
  flex: 1;
}

.effort-options {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.effort-option {
  position: relative;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  height: 36px;
  padding: 0 13px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--ink-primary);
  font-size: 13px;
  font-weight: 500;
  cursor: pointer;
  transition: border-color 0.14s ease, background-color 0.14s ease, color 0.14s ease;
}

.effort-option:hover {
  border-color: var(--border-strong);
  background: var(--bg-canvas);
}

.effort-option input {
  position: absolute;
  opacity: 0;
  pointer-events: none;
}

.effort-option:has(input:focus-visible) {
  outline: 2px solid var(--accent);
  outline-offset: 2px;
}

.effort-option code {
  font-size: 11px;
  color: var(--ink-muted);
}

.effort-option.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.effort-option.active code {
  color: var(--accent);
}

.effort-hint {
  margin: 0;
  display: flex;
  align-items: flex-start;
  gap: 6px;
  font-size: 12.5px;
  line-height: 1.5;
  color: var(--status-success);
}

.effort-hint :deep(.app-icon) {
  flex-shrink: 0;
  margin-top: 2px;
}

.effort-hint--warn {
  color: var(--status-warning);
}

/* Right Pane: Prompt Studio */
.prompt-pane {
  display: flex;
  flex-direction: column;
  min-height: 0;
  background: var(--bg-canvas);
  padding: 18px 22px 20px;
  gap: 12px;
}

.prompt-pane__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: nowrap;
}

.prompt-pane__head > div:first-child {
  min-width: 0;
  flex: 1;
}

.prompt-pane__head h2 {
  margin: 0 0 2px;
  font-size: 14.5px;
  font-weight: 650;
  color: var(--ink-primary);
}

.prompt-pane__head p {
  margin: 0;
  font-size: 12px;
  color: var(--ink-muted);
}

.prompt-pane__actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.prompt-saved-msg {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  font-size: 12px;
  font-weight: 500;
  color: var(--status-success);
}

.skill-pill-bar {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.skill-pill {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 11px;
  border-radius: var(--radius-full);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: 500;
  transition: border-color 0.14s ease, color 0.14s ease, background-color 0.14s ease;
}

.skill-pill:hover {
  border-color: var(--border-strong);
  color: var(--ink-primary);
}

.skill-pill.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
  font-weight: 600;
}

.editor-container {
  flex: 1;
  min-height: 0;
  display: flex;
  flex-direction: column;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  box-shadow: var(--shadow-xs);
  overflow: hidden;
}

.editor-meta-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 9px 14px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
  font-size: 11.5px;
  color: var(--ink-muted);
}

.editor-meta-left {
  display: flex;
  align-items: center;
  gap: 10px;
  min-width: 0;
}

.editor-meta-left code {
  color: var(--ink-primary);
  font-weight: 500;
  white-space: nowrap;
}

.editor-desc {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.editor-meta-right {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-shrink: 0;
}

.dirty-tag {
  padding: 1px 6px;
  border-radius: var(--radius-xs);
  background: var(--status-warning-soft);
  color: var(--status-warning);
  font-weight: 600;
}

.prompt-textarea {
  flex: 1;
  width: 100%;
  min-height: 240px;
  padding: 16px 18px;
  border: none;
  outline: none;
  background: var(--bg-surface);
  color: var(--ink-primary);
  font-family: var(--font-mono);
  font-size: 12.5px;
  line-height: 1.7;
  resize: none;
  tab-size: 2;
}

.prompt-empty {
  flex: 1;
}

@media (max-width: 1024px) {
  .route-flow {
    flex-direction: column;
    align-items: stretch;
    gap: 8px;
  }

  .route-edge {
    max-width: none;
    height: 24px;
  }

  .studio-split {
    grid-template-columns: 1fr;
    overflow-y: auto;
  }

  .gateway-pane {
    overflow: visible;
    border-right: none;
    border-bottom: 1px solid var(--border-subtle);
  }

  .prompt-textarea {
    min-height: 320px;
  }
}
</style>
