<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue'
import { ADMIN_API_KEY } from '../api/client'
import type { McpService, McpTool } from '../api/contracts'
import AppIcon from '../components/AppIcon.vue'
import CopyButton from '../components/CopyButton.vue'
import Notice from '../components/Notice.vue'
import PageHeader from '../components/PageHeader.vue'
import { useI18n } from '../composables/useI18n'
import { paramsFromSchema, schemaParamsState } from '../lib/schema-params'

interface ServiceView {
  service: McpService
  tools: McpTool[]
}

interface Selection {
  serviceId: string
  toolName: string | null
}

const { t } = useI18n()
const api = inject(ADMIN_API_KEY)
if (!api) throw new Error('Admin API client is not provided')

const services = ref<ServiceView[]>([])
const loading = ref(true)
const loaded = ref(false)
const errorText = ref<string | null>(null)
const selection = ref<Selection | null>(null)
let requestSeq = 0

function fill(text: string, values: Record<string, string | number>): string {
  return text.replace(/\{(\w+)\}/g, (whole, key: string) => (key in values ? String(values[key]) : whole))
}

function defaultSelection(list: ServiceView[]): Selection | null {
  const first = list[0]
  if (!first) return null
  return { serviceId: first.service.id, toolName: first.tools[0]?.name ?? null }
}

// Keep what the user was looking at across a re-check, if it is still there.
function reconcile(list: ServiceView[], previous: Selection | null): Selection | null {
  const view = previous && list.find((entry) => entry.service.id === previous.serviceId)
  if (!view || !previous) return defaultSelection(list)
  if (previous.toolName === null || view.tools.some((tool) => tool.name === previous.toolName)) return previous
  return defaultSelection(list)
}

async function load() {
  const seq = ++requestSeq
  loading.value = true
  try {
    const mesh = await api!.getMcpMesh()
    if (seq !== requestSeq) return
    const list = (Array.isArray(mesh?.services) ? mesh.services : []).map((service) => ({
      service,
      tools: Array.isArray(service.tools) ? service.tools : [],
    }))
    services.value = list
    errorText.value = null
    selection.value = reconcile(list, selection.value)
  } catch (error) {
    if (seq !== requestSeq) return
    // No stale tree after a failure, and nothing invented in its place.
    services.value = []
    selection.value = null
    errorText.value = error instanceof Error && error.message ? error.message : t('tools.load_failed')
  } finally {
    if (seq === requestSeq) {
      loading.value = false
      loaded.value = true
    }
  }
}

onMounted(load)

const offlineCount = computed(() => services.value.filter((entry) => !entry.service.online).length)
const summary = computed(() => {
  if (errorText.value !== null || services.value.length === 0) return null
  return offlineCount.value > 0
    ? { tone: 'fail', text: fill(t('tools.summary.offline'), { n: offlineCount.value }) }
    : { tone: 'ok', text: fill(t('tools.summary.all_online'), { n: services.value.length }) }
})

const selectedView = computed(() => services.value.find((entry) => entry.service.id === selection.value?.serviceId))
const selectedTool = computed(() => {
  const name = selection.value?.toolName
  return name === null || name === undefined ? undefined : selectedView.value?.tools.find((tool) => tool.name === name)
})
const params = computed(() => paramsFromSchema(selectedTool.value?.inputSchema))
const paramsState = computed(() => schemaParamsState(selectedTool.value?.inputSchema))
const rawSchema = computed(() => {
  const schema = selectedTool.value?.inputSchema
  if (schema === undefined || schema === null) return ''
  try {
    return JSON.stringify(schema, null, 2) ?? ''
  } catch {
    return ''
  }
})

function selectService(view: ServiceView) {
  selection.value = { serviceId: view.service.id, toolName: null }
}

function selectTool(view: ServiceView, tool: McpTool) {
  selection.value = { serviceId: view.service.id, toolName: tool.name }
}

function isOnline(service: McpService): boolean {
  return service.online === true
}

function latencyText(service: McpService): string {
  return fill(t('tools.status.online'), { ms: service.latency_ms })
}

function typeLabel(service: McpService): string {
  return service.service_type === 'action' ? t('tools.type.action') : t('tools.type.query')
}

function treeStatus(service: McpService): string {
  return isOnline(service) ? fill(t('tools.tree.online'), { ms: service.latency_ms }) : t('tools.tree.offline')
}

function errorBody(service: McpService): string {
  return service.error ? service.error : t('tools.error.none_given')
}

function showsError(service: McpService): boolean {
  return !isOnline(service) || Boolean(service.error)
}
</script>

<template>
  <section class="tools-page" data-page="tools">
    <PageHeader :title="t('tools.title')" :description="t('tools.description')">
      <template #actions>
        <span v-if="summary" :class="['st', summary.tone]"><span class="dot" />{{ summary.text }}</span>
        <button type="button" class="btn" :disabled="loading" @click="load">
          <AppIcon name="refresh" :size="14" :class="{ spinning: loading }" />{{ t('tools.recheck') }}
        </button>
      </template>
    </PageHeader>

    <div v-if="!loaded" class="tools-status muted">{{ t('tools.loading') }}</div>

    <div v-else-if="errorText !== null" class="tools-status">
      <Notice tone="error">
        <b>{{ t('tools.load_failed') }}</b>
        <span v-if="errorText !== t('tools.load_failed')"> — {{ errorText }}</span>
        <template #action>
          <button type="button" class="link-btn" :disabled="loading" @click="load">{{ t('tools.retry') }}</button>
        </template>
      </Notice>
    </div>

    <div v-else-if="services.length === 0" class="tools-status muted">{{ t('tools.no_services') }}</div>

    <div v-else class="split bordered">
      <div class="treecol">
        <div class="tree">
          <template v-for="view in services" :key="view.service.id">
            <button
              type="button"
              :class="['tn', 'grp', { on: selection?.serviceId === view.service.id && selection.toolName === null }]"
              @click="selectService(view)"
            >
              <AppIcon name="server" :size="15" />
              <span class="lbl">{{ view.service.name }}</span>
              <span class="meta">
                <span :class="['st', isOnline(view.service) ? 'ok' : 'fail']">
                  <span class="dot" />{{ treeStatus(view.service) }}
                </span>
              </span>
            </button>
            <button
              v-for="(tool, index) in view.tools"
              :key="`${tool.name}-${index}`"
              type="button"
              :class="['tn', 'l1', { on: selection?.serviceId === view.service.id && selection.toolName === tool.name }]"
              @click="selectTool(view, tool)"
            >
              <AppIcon name="wrench" :size="14" />
              <span class="lbl tool">{{ tool.name }}</span>
            </button>
            <div v-if="view.tools.length === 0" class="tn l1 no-tools">{{ t('tools.tree.no_tools') }}</div>
          </template>
        </div>
      </div>

      <div v-if="selectedView" class="detail">
        <template v-if="selectedTool">
          <div class="dt-head">
            <div class="dt-title"><AppIcon name="wrench" :size="16" /><span class="mono">{{ selectedTool.name }}</span></div>
            <div class="dt-sub"><span>{{ selectedView.service.name }}</span>·<span>{{ typeLabel(selectedView.service) }}</span></div>
          </div>
          <div class="dt-body">
            <div class="sec">
              <div class="sec-h">{{ t('tools.section.description') }}</div>
              <p v-if="typeof selectedTool.description === 'string' && selectedTool.description">{{ selectedTool.description }}</p>
              <p v-else class="muted">{{ t('tools.no_description') }}</p>
            </div>
            <div class="sec">
              <div class="sec-h">{{ t('tools.section.params') }}</div>
              <table v-if="paramsState === 'list'" class="grid">
                <thead>
                  <tr>
                    <th class="c-name">{{ t('tools.col.param') }}</th>
                    <th class="c-type">{{ t('tools.col.type') }}</th>
                    <th class="c-req">{{ t('tools.col.required') }}</th>
                    <th>{{ t('tools.col.description') }}</th>
                  </tr>
                </thead>
                <tbody>
                  <tr v-for="param in params" :key="param.name">
                    <td class="mono">{{ param.name }}</td>
                    <td>{{ param.type || '—' }}</td>
                    <td>{{ param.required ? t('tools.required.yes') : t('tools.required.no') }}</td>
                    <td>{{ param.description || '—' }}</td>
                  </tr>
                </tbody>
              </table>
              <p v-else-if="paramsState === 'unreadable'" class="muted">{{ t('tools.params_unreadable') }}</p>
              <p v-else class="muted">{{ t('tools.no_params') }}</p>
              <details v-if="rawSchema" class="raw">
                <summary>{{ t('tools.raw_schema') }}</summary>
                <div class="raw-act"><CopyButton :text="rawSchema" /></div>
                <pre class="code">{{ rawSchema }}</pre>
              </details>
            </div>
            <div class="sec">
              <div class="sec-h">{{ t('tools.section.service') }}</div>
              <dl class="kv">
                <dt>{{ t('tools.field.endpoint') }}</dt><dd class="mono">{{ selectedView.service.endpoint }}</dd>
                <dt>{{ t('tools.field.type') }}</dt><dd>{{ typeLabel(selectedView.service) }}</dd>
              </dl>
            </div>
          </div>
        </template>

        <template v-else>
          <div class="dt-head">
            <div class="dt-title"><AppIcon name="server" :size="16" /><span class="mono">{{ selectedView.service.name }}</span></div>
            <div v-if="selectedView.service.label && selectedView.service.label !== selectedView.service.name" class="dt-sub">
              <span>{{ selectedView.service.label }}</span>
            </div>
          </div>
          <div class="dt-body">
            <div v-if="showsError(selectedView.service)" class="sec">
              <Notice tone="error">{{ errorBody(selectedView.service) }}</Notice>
            </div>
            <div class="sec">
              <dl class="kv">
                <dt>{{ t('tools.field.type') }}</dt><dd>{{ typeLabel(selectedView.service) }}</dd>
                <dt>{{ t('tools.field.status') }}</dt>
                <dd>{{ isOnline(selectedView.service) ? latencyText(selectedView.service) : t('tools.status.offline') }}</dd>
                <dt>{{ t('tools.field.endpoint') }}</dt><dd class="mono">{{ selectedView.service.endpoint }}</dd>
                <dt>{{ t('tools.field.tool_count') }}</dt><dd>{{ selectedView.tools.length }}</dd>
              </dl>
            </div>
          </div>
        </template>
      </div>
    </div>
  </section>
</template>

<style scoped>
.tools-page { flex: 1; min-width: 0; min-height: 0; display: flex; flex-direction: column; }
.tools-status { padding: 24px 28px; }
.treecol, .detail { overflow-y: auto; }
button.tn { width: 100%; text-align: left; }
button.tn:hover:not(.on) { background: var(--hover); }
.tn.no-tools { color: var(--muted); }
.c-name { width: 140px; }
.c-type { width: 90px; }
.c-req { width: 60px; }
.raw { margin-top: 12px; }
.raw > summary { cursor: pointer; color: var(--muted); font-size: 12.5px; }
.raw > summary:hover { color: var(--text); }
.raw-act { display: flex; justify-content: flex-end; margin: 6px 0; font-size: 12px; }
</style>
