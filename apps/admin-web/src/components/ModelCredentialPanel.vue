<script setup lang="ts">
import { inject, onMounted, reactive, ref } from 'vue'
import { ADMIN_API_KEY } from '../api/client'
import type { AdminApiClient } from '../api/client'
import AppIcon from './AppIcon.vue'
import StatusBadge from './StatusBadge.vue'
import type { ModelCredentialStatus } from '../types'

const injectedApi = inject(ADMIN_API_KEY)
if (!injectedApi) throw new Error('Admin API client is not provided')
const api: AdminApiClient = injectedApi

const credentials = ref<ModelCredentialStatus[]>([])
const secrets = reactive<Record<string, string>>({})
const busyRef = ref<string | null>(null)
const errorMessage = ref('')
const successMessage = ref('')
const loading = ref(true)

async function loadCredentials() {
  loading.value = true
  errorMessage.value = ''
  try {
    credentials.value = await api.getModelCredentials()
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '读取模型凭据失败'
  } finally {
    loading.value = false
  }
}

async function replaceCredential(item: ModelCredentialStatus) {
  const secret = secrets[item.credentialRef] ?? ''
  if (secret.length < 8) {
    errorMessage.value = '请输入完整的新密钥。'
    return
  }
  busyRef.value = item.credentialRef
  errorMessage.value = ''
  successMessage.value = ''
  try {
    const result = await api.replaceModelCredential({ credentialRef: item.credentialRef, secret })
    const index = credentials.value.findIndex((entry) => entry.credentialRef === item.credentialRef)
    if (index >= 0) credentials.value[index] = result.credential
    secrets[item.credentialRef] = ''
    successMessage.value = `${item.credentialRef} 已验证并更换，后续新沙箱立即使用。`
  } catch (error) {
    secrets[item.credentialRef] = ''
    errorMessage.value = error instanceof Error ? error.message : '验证或更换模型凭据失败'
  } finally {
    busyRef.value = null
  }
}

onMounted(() => {
  void loadCredentials()
})
</script>

<template>
  <section class="credential-section" data-testid="model-credential-panel">
    <div class="credential-head">
      <div>
        <h2>模型凭据</h2>
        <p>候选密钥会先调用当前模型验证；失败不会覆盖现有值，明文也不会再次显示。</p>
      </div>
      <button
        type="button"
        class="btn btn--secondary btn--sm"
        :disabled="loading || busyRef !== null"
        @click="loadCredentials"
      >
        <AppIcon name="refresh" :size="14" :class="{ spinning: loading }" />
        <span>刷新状态</span>
      </button>
    </div>

    <div v-if="errorMessage" class="alert-strip alert-strip--danger credential-alert" role="alert">
      <AppIcon name="alert" :size="15" class="alert-strip__icon" />
      <span>{{ errorMessage }}</span>
    </div>
    <div v-if="successMessage" class="alert-strip alert-strip--success credential-alert" role="status">
      <AppIcon name="check-circle" :size="15" class="alert-strip__icon" />
      <span>{{ successMessage }}</span>
    </div>

    <div v-if="loading" class="credential-empty">正在读取脱敏凭据状态…</div>
    <div v-else-if="credentials.length === 0" class="credential-empty">当前模型配置没有 Credential ref。</div>
    <div v-else class="credential-list">
      <article
        v-for="item in credentials"
        :key="item.credentialRef"
        class="credential-row"
        :data-testid="`credential-${item.credentialRef}`"
      >
        <div class="credential-identity">
          <div class="credential-title">
            <code class="mono">{{ item.credentialRef }}</code>
            <StatusBadge :label="item.configured ? '已配置' : '未配置'" :tone="item.configured ? 'success' : 'warning'" />
          </div>
          <span class="credential-mask mono">{{ item.maskedValue ?? '尚无可用凭据' }}</span>
          <small class="credential-bindings">{{ item.bindings.map((b) => `${b.provider} / ${b.model}`).join(' · ') }}</small>
        </div>
        <div class="credential-replace">
          <label class="field-label" :for="`credential-secret-${item.credentialRef}`">新密钥</label>
          <div class="credential-input-row">
            <input
              :id="`credential-secret-${item.credentialRef}`"
              v-model="secrets[item.credentialRef]"
              class="field-input mono"
              type="password"
              autocomplete="new-password"
              placeholder="输入完整新密钥"
              :disabled="busyRef !== null"
              :data-testid="`credential-input-${item.credentialRef}`"
            />
            <button
              type="button"
              class="btn btn--primary"
              :disabled="busyRef !== null || !(secrets[item.credentialRef]?.length >= 8)"
              :data-testid="`credential-replace-${item.credentialRef}`"
              @click="replaceCredential(item)"
            >
              {{ busyRef === item.credentialRef ? '验证中…' : '验证并更换' }}
            </button>
          </div>
        </div>
      </article>
    </div>
  </section>
</template>

<style scoped>
.credential-section {
  padding-top: 20px;
  border-top: 1px solid var(--border-subtle);
}

.credential-head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  margin-bottom: 16px;
}

.credential-head h2 {
  margin: 0 0 4px;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-primary);
}

.credential-head p {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.credential-alert {
  margin-bottom: 12px;
}

.credential-empty {
  padding: 14px 16px;
  border: 1px dashed var(--border-default);
  border-radius: var(--radius-md);
  font-size: 13px;
  color: var(--ink-muted);
}

.credential-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.credential-row {
  display: grid;
  grid-template-columns: minmax(220px, 0.85fr) minmax(300px, 1.15fr);
  gap: 20px;
  align-items: end;
  padding: 16px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
}

.credential-identity {
  display: flex;
  flex-direction: column;
  gap: 4px;
  min-width: 0;
}

.credential-title {
  display: flex;
  align-items: center;
  gap: 8px;
}

.credential-title code {
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
  overflow: hidden;
  text-overflow: ellipsis;
}

.credential-mask {
  font-size: 12px;
  color: var(--ink-secondary);
}

.credential-bindings {
  font-size: 11.5px;
  color: var(--ink-muted);
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.credential-replace {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.credential-input-row {
  display: grid;
  grid-template-columns: minmax(160px, 1fr) auto;
  gap: 8px;
}

@media (max-width: 760px) {
  .credential-row {
    grid-template-columns: 1fr;
    align-items: stretch;
  }

  .credential-input-row {
    grid-template-columns: 1fr;
  }
}
</style>
