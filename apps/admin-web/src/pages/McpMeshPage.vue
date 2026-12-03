<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import EmptyState from '../components/EmptyState.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { ADMIN_API_KEY } from '../api/client'
import type { AdminApiClient } from '../api/client'
import { useI18n } from '../composables/useI18n'

const { t } = useI18n()

const injectedApi = inject(ADMIN_API_KEY)
if (!injectedApi) throw new Error('Admin API client is not provided')
const api: AdminApiClient = injectedApi

interface McpService {
  id: string
  name: string
  label: string
  service_type: 'query' | 'action'
  endpoint: string
  online: boolean
  latency_ms: number
  tool_count: number
  tools: any[]
  error?: string
}

const services = ref<McpService[]>([])
const loading = ref(true)
const errorMessage = ref('')
const selectedService = ref<McpService | null>(null)
const selectedTool = ref<any | null>(null)
const copiedSchema = ref(false)

const onlineCount = computed(() => services.value.filter((s) => s.online).length)
const totalToolsCount = computed(() => services.value.reduce((acc, s) => acc + (s.tool_count || 0), 0))

// Compute vertical anchor Y (0..100 coordinate space) for SVG Bezier edges
function serviceAnchorY(index: number, count: number): number {
  if (count <= 1) return 50
  const step = 100 / count
  return step * index + step / 2
}

function edgePath(index: number, count: number): string {
  const y = serviceAnchorY(index, count)
  return `M 0 50 C 68 50, 72 ${y}, 140 ${y}`
}

function applyMesh(nextServices: McpService[]) {
  const previousServiceId = selectedService.value?.id
  const previousToolName = selectedTool.value?.name
  services.value = nextServices
  selectedService.value = nextServices.find((service) => service.id === previousServiceId) || nextServices[0] || null
  selectedTool.value =
    selectedService.value?.tools.find((tool) => tool.name === previousToolName) ||
    selectedService.value?.tools[0] ||
    null
}

async function loadMesh() {
  loading.value = true
  errorMessage.value = ''
  probeResult.value = null
  try {
    const res = await api.getMcpMesh()
    applyMesh(res.services || [])
  } catch (err: any) {
    applyMesh([])
    errorMessage.value = err.message || '无法获取实时工具状态'
  } finally {
    loading.value = false
  }
}

const probing = ref(false)
const probeResult = ref<{
  ok: boolean
  latency_ms: number
  status: string
  detail: string
} | null>(null)

function selectService(s: McpService) {
  selectedService.value = s
  selectedTool.value = s.tools.length > 0 ? s.tools[0] : null
  probeResult.value = null
}

function selectTool(tool: any) {
  selectedTool.value = tool
  probeResult.value = null
}

function copySchema() {
  if (!selectedTool.value) return
  const text = JSON.stringify(selectedTool.value.inputSchema || {}, null, 2)
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    navigator.clipboard.writeText(text).catch(() => {})
  }
  copiedSchema.value = true
  setTimeout(() => {
    copiedSchema.value = false
  }, 2000)
}

async function runToolProbe() {
  if (!selectedService.value) return
  const serviceId = selectedService.value.id
  probing.value = true
  probeResult.value = null
  errorMessage.value = ''
  try {
    const res = await api.getMcpMesh()
    applyMesh(res.services || [])
    const current = services.value.find((service) => service.id === serviceId)
    probeResult.value = {
      ok: current?.online === true,
      latency_ms: current?.latency_ms || 0,
      status: current?.online ? '连接可用' : '连接不可用',
      detail: current?.online
        ? `工具目录已返回 ${current.tool_count} 个工具；未执行选中工具。`
        : current?.error || '无法获取该服务的工具目录。',
    }
  } catch (err: any) {
    applyMesh([])
    errorMessage.value = err.message || '连接探测失败'
    probeResult.value = {
      ok: false,
      latency_ms: 0,
      status: '连接探测失败',
      detail: errorMessage.value,
    }
  } finally {
    probing.value = false
  }
}

onMounted(() => {
  void loadMesh()
})
</script>

<template>
  <div class="mesh-studio">
    <!-- Top Bar -->
    <header class="mesh-topbar">
      <div class="mesh-topbar__copy">
        <h1>{{ t('tools.title') }}</h1>
        <p>{{ t('tools.subtitle') }}</p>
      </div>
      <div class="mesh-topbar__actions">
        <span v-if="services.length > 0" class="mesh-kpi mono tabular">
          {{ onlineCount }}/{{ services.length }} 在线 · {{ totalToolsCount }} 工具
        </span>
        <button type="button" class="btn btn--primary btn--sm" :disabled="loading" @click="loadMesh">
          <AppIcon name="refresh" :size="14" :class="{ spinning: loading }" />
          <span>{{ loading ? t('tools.btn.probing') : t('tools.btn.refresh') }}</span>
        </button>
      </div>
    </header>

    <div class="mesh-scroll">
      <div v-if="errorMessage" class="alert-strip alert-strip--danger mesh-alert" role="alert">
        <AppIcon name="alert" :size="15" class="alert-strip__icon" />
        <span>{{ errorMessage }}</span>
      </div>

      <!-- Loading / Empty -->
      <div v-if="services.length === 0" class="mesh-empty-stage dot-canvas">
        <div v-if="loading" class="mesh-loading">
          <AppIcon name="refresh" :size="16" class="spinning" />
          <span>{{ t('tools.empty.loading') }}</span>
        </div>
        <EmptyState v-else icon="server" :title="t('tools.empty.unavailable')" :description="errorMessage || undefined">
          <template #action>
            <button type="button" class="btn btn--secondary btn--sm" @click="loadMesh">
              <AppIcon name="refresh" :size="13" />
              <span>{{ t('tools.btn.refresh') }}</span>
            </button>
          </template>
        </EmptyState>
      </div>

      <template v-else>
        <!-- Agent → MCP Interactive Visual Topology Canvas -->
        <section class="topology-stage dot-canvas" aria-label="Agent 到 MCP 链路拓扑图">
          <div class="topology-graph">
            <!-- Hub Node: Pi Agent Runtime -->
            <div class="hub-node">
              <div class="hub-node__badge">
                <AppIcon name="cpu" :size="18" />
              </div>
              <div class="hub-node__copy">
                <strong>Pi Agent Runtime</strong>
                <span>核心推理与调度沙箱</span>
              </div>
              <div class="hub-node__foot">
                <span class="hub-stat tabular">{{ onlineCount }} 链路活跃</span>
                <span class="hub-stat mono tabular">{{ totalToolsCount }} tools</span>
              </div>
            </div>

            <!-- Dynamic Curved SVG Bezier Connectors -->
            <div class="topology-edges" aria-hidden="true">
              <svg viewBox="0 0 140 100" preserveAspectRatio="none" class="edges-svg">
                <g v-for="(s, idx) in services" :key="'edge-' + s.id">
                  <path
                    :d="edgePath(idx, services.length)"
                    fill="none"
                    :stroke="
                      !s.online
                        ? 'var(--status-danger)'
                        : selectedService?.id === s.id
                          ? 'var(--accent)'
                          : 'var(--border-strong)'
                    "
                    :stroke-width="selectedService?.id === s.id ? 2.2 : 1.5"
                    :stroke-dasharray="!s.online ? '4 4' : selectedService?.id === s.id ? 'none' : '5 4'"
                    vector-effect="non-scaling-stroke"
                  />
                </g>
              </svg>
            </div>

            <!-- Right Column: Clickable MCP Service Plane Nodes -->
            <div class="service-nodes-col" role="tablist" aria-label="MCP 服务节点">
              <button
                v-for="s in services"
                :key="s.id"
                type="button"
                role="tab"
                :aria-selected="selectedService?.id === s.id"
                :class="['mcp-node', { active: selectedService?.id === s.id, offline: !s.online }]"
                @click="selectService(s)"
              >
                <div class="mcp-node__top">
                  <span :class="['plane-chip', s.service_type === 'action' ? 'plane-chip--action' : 'plane-chip--query']">
                    {{ s.service_type === 'action' ? t('tools.type.action') : t('tools.type.query') }}
                  </span>
                  <span :class="['edge-latency', s.online ? 'edge-latency--ok' : 'edge-latency--off']">
                    <span class="edge-latency__dot" aria-hidden="true" />
                    <span class="mono tabular">{{ s.online ? `${s.latency_ms}ms` : t('tools.status.offline') }}</span>
                  </span>
                </div>
                <strong class="mcp-node__label">{{ s.label }}</strong>
                <div class="mcp-node__foot">
                  <code class="mono">{{ s.id }}</code>
                  <span class="tabular">{{ s.tool_count }} {{ t('tools.count.tools') }}</span>
                </div>
              </button>
            </div>
          </div>
        </section>

        <!-- Bottom Inspector Dock -->
        <section v-if="selectedService" class="inspector-dock-wrap">
          <div class="inspector-dock">
            <!-- Left: Tool Directory -->
            <aside class="dock-rail">
              <div class="dock-rail__head">
                <h2>{{ t('tools.list.header') }}</h2>
                <span class="rail-count tabular">{{ selectedService.tools.length }}</span>
              </div>

              <div v-if="selectedService.tools.length > 0" class="dock-tools">
                <button
                  v-for="tool in selectedService.tools"
                  :key="tool.name"
                  type="button"
                  :class="['dock-tool-item', { active: selectedTool?.name === tool.name }]"
                  @click="selectTool(tool)"
                >
                  <span class="dock-tool-item__name mono">{{ tool.name }}</span>
                  <span class="dock-tool-item__desc">{{ tool.description || t('tools.nodesc') }}</span>
                </button>
              </div>
              <div v-else class="dock-empty">{{ t('tools.empty.no_tools') }}</div>
            </aside>

            <!-- Right: Tool Schema & Live Probe -->
            <div class="dock-detail">
              <header class="dock-detail__head">
                <div class="dock-title-line">
                  <h3 class="mono">{{ selectedTool?.name || selectedService.label }}</h3>
                  <StatusBadge
                    :label="selectedService.online ? t('tools.status.online') : t('tools.status.offline')"
                    :tone="selectedService.online ? 'success' : 'danger'"
                  />
                </div>
                <div class="dock-endpoint">
                  <AppIcon name="link" :size="12" />
                  <span>{{ t('tools.endpoint') }}</span>
                  <code class="mono">{{ selectedService.endpoint }}</code>
                </div>
              </header>

              <div v-if="selectedService.error" class="alert-strip alert-strip--danger" role="alert">
                <AppIcon name="alert" :size="15" class="alert-strip__icon" />
                <span>{{ selectedService.error }}</span>
              </div>

              <div v-if="selectedTool" class="dock-sections">
                <div class="dock-section">
                  <h4>{{ t('tools.desc.title') }}</h4>
                  <p>{{ selectedTool.description || t('tools.nodesc') }}</p>
                </div>

                <div class="dock-section">
                  <div class="dock-section__row">
                    <h4>{{ t('tools.schema.title') }}</h4>
                    <button type="button" class="copy-schema-btn" @click="copySchema">
                      <AppIcon :name="copiedSchema ? 'check' : 'copy'" :size="12" />
                      <span>{{ copiedSchema ? t('common.copied') : t('common.copy') }}</span>
                    </button>
                  </div>
                  <pre class="schema-well mono">{{ JSON.stringify(selectedTool.inputSchema || {}, null, 2) }}</pre>
                </div>
              </div>
              <p v-else class="dock-empty">{{ t('tools.empty.no_tools') }}</p>

              <!-- Inline Connection Probe -->
              <div class="probe-card">
                <div class="probe-card__head">
                  <div>
                    <h4>{{ t('tools.probe.title') }}</h4>
                    <p>{{ t('tools.probe.subtitle') }}</p>
                  </div>
                  <button type="button" class="btn btn--secondary btn--sm btn-run-probe" :disabled="probing" @click="runToolProbe">
                    <AppIcon name="refresh" :size="13" :class="{ spinning: probing }" />
                    <span>{{ probing ? t('tools.probe.running') : t('tools.probe.btn.run') }}</span>
                  </button>
                </div>

                <div
                  v-if="probeResult"
                  :class="['probe-result', probeResult.ok ? 'probe-result--ok' : 'probe-result--fail']"
                  role="status"
                >
                  <div class="probe-result__top">
                    <StatusBadge :label="probeResult.status" :tone="probeResult.ok ? 'success' : 'danger'" />
                    <span class="mono tabular probe-ms">{{ probeResult.latency_ms }} ms</span>
                  </div>
                  <pre class="probe-detail mono">{{ probeResult.detail }}</pre>
                </div>
              </div>
            </div>
          </div>
        </section>
      </template>
    </div>
  </div>
</template>

<style scoped>
.mesh-studio {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--bg-canvas);
}

.mesh-topbar {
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

.mesh-topbar__copy h1 {
  margin: 0 0 2px;
  font-size: 16.5px;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--ink-primary);
}

.mesh-topbar__copy p {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-secondary);
}

.mesh-topbar__actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.mesh-kpi {
  padding: 4px 10px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: 600;
}

.mesh-scroll {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
}

.mesh-alert {
  margin: 16px 24px 0;
}

.mesh-empty-stage {
  flex: 1;
  display: grid;
  place-items: center;
  padding: 36px 24px;
}

.mesh-loading {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  padding: 12px 18px;
  border-radius: var(--radius-md);
  background: var(--bg-surface);
  border: 1px solid var(--border-subtle);
  font-size: 13px;
  color: var(--ink-secondary);
}

/* Visual Topology Graph Stage */
.topology-stage {
  padding: 24px 28px;
  border-bottom: 1px solid var(--border-subtle);
}

.topology-graph {
  max-width: 980px;
  margin: 0 auto;
  display: grid;
  grid-template-columns: 230px 140px minmax(0, 1fr);
  align-items: stretch;
}

.hub-node {
  position: relative;
  align-self: center;
  padding: 18px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--accent-border);
  background: var(--bg-surface);
  box-shadow: 0 6px 24px -10px rgba(67, 83, 255, 0.22), var(--shadow-xs);
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.hub-node::after {
  content: '';
  position: absolute;
  right: -5px;
  top: 50%;
  width: 9px;
  height: 9px;
  transform: translateY(-50%);
  border-radius: 50%;
  background: var(--accent);
  border: 2px solid var(--bg-surface);
}

.hub-node__badge {
  width: 38px;
  height: 38px;
  border-radius: 10px;
  background: var(--accent-solid);
  color: #ffffff;
  display: grid;
  place-items: center;
  box-shadow: 0 4px 12px rgba(67, 83, 255, 0.3);
}

.hub-node__copy strong {
  display: block;
  font-size: 14.5px;
  font-weight: 700;
  color: var(--ink-primary);
}

.hub-node__copy span {
  display: block;
  font-size: 12px;
  color: var(--ink-muted);
}

.hub-node__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 10px;
  border-top: 1px solid var(--border-subtle);
}

.hub-stat {
  font-size: 11.5px;
  font-weight: 600;
  color: var(--accent);
}

.topology-edges {
  display: flex;
  align-items: stretch;
}

.edges-svg {
  width: 100%;
  height: 100%;
  overflow: visible;
}

.service-nodes-col {
  display: flex;
  flex-direction: column;
  justify-content: center;
  gap: 12px;
}

.mcp-node {
  position: relative;
  width: 100%;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 7px;
  padding: 14px 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  box-shadow: var(--shadow-xs);
  transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
}

.mcp-node::before {
  content: '';
  position: absolute;
  left: -5px;
  top: 50%;
  width: 9px;
  height: 9px;
  transform: translateY(-50%);
  border-radius: 50%;
  background: var(--status-success);
  border: 2px solid var(--bg-surface);
}

.mcp-node.active::before {
  background: var(--accent);
}

.mcp-node.offline::before {
  background: var(--status-danger);
}

.mcp-node:hover {
  border-color: var(--border-strong);
  transform: translateX(2px);
}

.mcp-node.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft), var(--shadow-sm);
}

.mcp-node.offline {
  opacity: 0.78;
  border-color: var(--status-danger-border);
}

.mcp-node__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.plane-chip {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 8px;
  border-radius: var(--radius-full);
}

.plane-chip--query { background: var(--status-info-soft); color: var(--status-info); }
.plane-chip--action { background: var(--accent-soft); color: var(--accent); }

.edge-latency {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  padding: 2px 8px;
  border-radius: var(--radius-full);
  font-size: 11.5px;
  font-weight: 600;
}

.edge-latency--ok {
  background: var(--status-success-soft);
  color: var(--status-success);
}

.edge-latency--off {
  background: var(--status-danger-soft);
  color: var(--status-danger);
}

.edge-latency__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: currentColor;
}

.mcp-node__label {
  font-size: 14px;
  font-weight: 650;
  color: var(--ink-primary);
}

.mcp-node__foot {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding-top: 8px;
  border-top: 1px solid var(--border-subtle);
  font-size: 12px;
  color: var(--ink-muted);
}

/* Inspector Dock */
.inspector-dock-wrap {
  padding: 20px 28px 40px;
  flex: 1;
}

.inspector-dock {
  max-width: 1080px;
  margin: 0 auto;
  display: grid;
  grid-template-columns: 290px minmax(0, 1fr);
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  box-shadow: var(--shadow-sm);
  overflow: hidden;
  min-height: 360px;
}

.dock-rail {
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
}

.dock-rail__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 13px 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.dock-rail__head h2 {
  margin: 0;
  font-size: 13px;
  font-weight: 650;
  color: var(--ink-primary);
}

.rail-count {
  padding: 1px 7px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 11px;
  font-weight: 600;
}

.dock-tools {
  flex: 1;
  overflow-y: auto;
  padding: 8px;
  display: flex;
  flex-direction: column;
  gap: 4px;
}

.dock-tool-item {
  width: 100%;
  text-align: left;
  display: flex;
  flex-direction: column;
  gap: 3px;
  padding: 10px 12px;
  border: 1px solid transparent;
  border-radius: var(--radius-sm);
  background: transparent;
  transition: background-color 0.12s ease, border-color 0.12s ease;
}

.dock-tool-item:hover {
  background: var(--bg-hover);
}

.dock-tool-item.active {
  background: var(--bg-surface);
  border-color: var(--accent-border);
  box-shadow: var(--shadow-xs);
}

.dock-tool-item__name {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-primary);
}

.dock-tool-item.active .dock-tool-item__name {
  color: var(--accent);
}

.dock-tool-item__desc {
  font-size: 11.5px;
  color: var(--ink-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.dock-empty {
  padding: 20px 16px;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.dock-detail {
  padding: 22px 24px;
  display: flex;
  flex-direction: column;
  gap: 16px;
  min-width: 0;
}

.dock-detail__head {
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border-subtle);
}

.dock-title-line {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 6px;
  flex-wrap: wrap;
}

.dock-title-line h3 {
  margin: 0;
  font-size: 16px;
  font-weight: 650;
  color: var(--ink-primary);
}

.dock-endpoint {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 12px;
  color: var(--ink-muted);
  flex-wrap: wrap;
}

.dock-endpoint code {
  color: var(--accent);
  overflow-wrap: anywhere;
}

.dock-sections {
  display: flex;
  flex-direction: column;
  gap: 14px;
}

.dock-section h4 {
  margin: 0 0 6px;
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.dock-section p {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.6;
  color: var(--ink-primary);
}

.dock-section__row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.dock-section__row h4 {
  margin: 0;
}

.copy-schema-btn {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  height: 24px;
  padding: 0 8px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-xs);
  background: var(--bg-surface);
  color: var(--ink-secondary);
  font-size: 11.5px;
}

.schema-well {
  margin: 0;
  padding: 13px 14px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
  color: var(--ink-primary);
  font-size: 12px;
  line-height: 1.55;
  overflow-x: auto;
  max-height: 260px;
}

.probe-card {
  margin-top: auto;
  padding: 14px 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
}

.probe-card__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  flex-wrap: wrap;
}

.probe-card__head h4 {
  margin: 0 0 2px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
}

.probe-card__head p {
  margin: 0;
  font-size: 12px;
  color: var(--ink-muted);
}

.probe-result {
  margin-top: 12px;
  padding: 11px 13px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  border-left-width: 3px;
  background: var(--bg-surface);
}

.probe-result--ok { border-left-color: var(--status-success); }
.probe-result--fail { border-left-color: var(--status-danger); }

.probe-result__top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 6px;
}

.probe-ms {
  font-size: 12px;
  color: var(--ink-secondary);
}

.probe-detail {
  margin: 0;
  font-size: 12px;
  line-height: 1.55;
  white-space: pre-wrap;
  color: var(--ink-primary);
}

@media (max-width: 900px) {
  .topology-graph {
    grid-template-columns: 1fr;
    gap: 14px;
  }

  .topology-edges {
    display: none;
  }

  .inspector-dock {
    grid-template-columns: 1fr;
  }

  .dock-rail {
    border-right: none;
    border-bottom: 1px solid var(--border-subtle);
    max-height: 220px;
  }
}
</style>
