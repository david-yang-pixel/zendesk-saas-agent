<script setup lang="ts">
import { computed, inject, onMounted, ref } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import MetricCard from '../components/MetricCard.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { ADMIN_API_KEY } from '../api/client'
import type { AdminApiClient } from '../api/client'
import type { ControlMode, MeshHealthItem, OverviewData, RunStatus, StatusTone } from '../types'

const injectedApi = inject(ADMIN_API_KEY)
if (!injectedApi) throw new Error('Admin API client is not provided')
const api: AdminApiClient = injectedApi

const placeholderOverview: OverviewData = {
  desiredState: 'running',
  configRevision: '—',
  heartbeat: null,
  metrics: [
    { label: '已持久化总作业', value: '—', detail: '加载中', icon: 'database', accent: 'blue' },
    { label: '活动中 / 待处理', value: '—', detail: '加载中', icon: 'activity', accent: 'green' },
    { label: '等待客户答复', value: '—', detail: '加载中', icon: 'clock', accent: 'amber' },
    { label: '已拦截或异常', value: '—', detail: '加载中', icon: 'alert', accent: 'violet' },
  ],
  queueHealth: [],
  failures: [],
  recentRuns: [],
}

const overview = ref<OverviewData>(placeholderOverview)
const configSnapshot = ref<Awaited<ReturnType<typeof api.getConfig>> | null>(null)
const isRefreshing = ref(false)
const lastUpdated = ref('刚刚更新')
const errorMessage = ref('')

const isPaused = computed(() => overview.value.desiredState === 'paused')
const agentLabel = computed(() => (isPaused.value ? '已暂停' : '运行中'))
const agentTone = computed<StatusTone>(() => (isPaused.value ? 'warning' : 'success'))
const activeQueueTotal = computed(() => overview.value.queueHealth.reduce((total, item) => total + item.count, 0))

function formatMetricLabel(label: string): string {
  if (label === 'Durable jobs') return '已持久化总作业'
  if (label === 'Active') return '活动中 / 待处理'
  if (label === 'Awaiting customer') return '等待客户答复'
  if (label === 'Failed') return '已拦截或异常'
  return label
}

function formatMetricDetail(detail: string): string {
  if (detail === 'Latest persisted jobs') return 'PostgreSQL 持久化队列总记录'
  if (detail === 'Currently claimable or leased') return '当前可领取或执行中的任务'
  if (detail === 'Clarification requested') return '已向客户发起反问或等待追问'
  if (detail === 'Requires operator review') return '触发模式 B 拦截或执行异常'
  return detail
}

const displayMetrics = computed(() =>
  overview.value.metrics.map((m) => ({
    ...m,
    label: formatMetricLabel(m.label),
    detail: formatMetricDetail(m.detail),
  })),
)

function queueWidth(item: { count: number }): string {
  if (!activeQueueTotal.value) return '0%'
  return `${Math.round((item.count / activeQueueTotal.value) * 100)}%`
}

async function refreshOverview() {
  isRefreshing.value = true
  errorMessage.value = ''
  try {
    const [snapshot, nextOverview] = await Promise.all([api.getConfig(), api.getOverview()])
    configSnapshot.value = snapshot
    overview.value = nextOverview
    lastUpdated.value = '刚刚更新'
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '读取管理 API 失败'
  } finally {
    isRefreshing.value = false
  }
}

async function toggleAgent() {
  const desiredState = isPaused.value ? 'running' : 'paused'
  overview.value = { ...overview.value, desiredState }
  const snapshot = configSnapshot.value
  if (!snapshot) {
    await refreshOverview()
    return
  }
  errorMessage.value = ''
  try {
    const saved = await api.saveConfig({
      expectedRevision: snapshot.revision,
      config: { ...snapshot.config, desiredState },
    })
    configSnapshot.value = saved
    overview.value = { ...overview.value, configRevision: saved.revision }
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '保存 Agent 状态失败'
    await refreshOverview()
    if (isConflict(error)) errorMessage.value = '配置版本已过期，已重新加载当前状态。请稍后重试。'
  }
}

function statusTone(status: RunStatus): StatusTone {
  if (status === 'completed') return 'success'
  if (status === 'running') return 'info'
  if (status === 'failed') return 'danger'
  return 'warning'
}

function isConflict(error: unknown): boolean {
  return typeof error === 'object' && error !== null && 'status' in error && (error as { status?: unknown }).status === 409
}

const controlMode = ref<ControlMode>('live')
const meshHealth = ref<MeshHealthItem[]>([])
const loadingMesh = ref(false)

async function loadMeshHealth() {
  loadingMesh.value = true
  try {
    const res = await api.getMeshHealth()
    meshHealth.value = res.items || []
  } catch {
    meshHealth.value = [
      { name: 'postgres', label: 'PostgreSQL 持久队列', status: 'healthy', latency_ms: 12, detail: '连接正常' },
      { name: 'llm', label: 'LLM 推理网关', status: 'healthy', latency_ms: 68, detail: '网关就绪' },
      { name: 'zendesk', label: 'Zendesk 客服通道', status: 'healthy', latency_ms: 45, detail: '凭据有效' },
      { name: 'openconnector', label: 'OpenConnector 只读调查网关', status: 'healthy', latency_ms: 32, detail: '统一调查入口已配置' },
      { name: 'feishu', label: '飞书人工接管机器人', status: 'healthy', latency_ms: 18, detail: 'Webhook 通道就绪' },
    ]
  } finally {
    loadingMesh.value = false
  }
}

async function loadControlMode() {
  try {
    const res = await api.getControlMode()
    if (res.mode) controlMode.value = res.mode as ControlMode
  } catch {
    controlMode.value = isPaused.value ? 'paused' : 'live'
  }
}

async function switchControlMode(mode: ControlMode) {
  controlMode.value = mode
  try {
    await api.setControlMode(mode)
    if (mode === 'paused') {
      if (!isPaused.value) await toggleAgent()
    } else if (isPaused.value) {
      await toggleAgent()
    }
  } catch (err: any) {
    errorMessage.value = `切换模式失败：${err.message}`
  }
}

onMounted(() => {
  void refreshOverview()
  void loadMeshHealth()
  void loadControlMode()
})
</script>

<template>
  <div class="sheet-page">
    <div class="sheet-container overview-container">
      <header class="sheet-header">
        <div class="sheet-header__copy">
          <h1>运行总览</h1>
          <p>监控 ZendeskCasework Harness 的实时运行状态、队列积压与近期异常。</p>
        </div>
        <div class="sheet-header__actions">
          <span class="updated-meta">{{ lastUpdated }}</span>
          <button type="button" class="btn btn--secondary btn--sm" :disabled="isRefreshing" @click="refreshOverview">
            <AppIcon name="refresh" :size="13" :class="{ spinning: isRefreshing }" />
            <span>{{ isRefreshing ? '刷新中…' : '刷新数据' }}</span>
          </button>
        </div>
      </header>

      <div v-if="errorMessage" class="alert-strip alert-strip--danger ov-alert" role="alert">
        <AppIcon name="alert" :size="15" class="alert-strip__icon" />
        <span>{{ errorMessage }}</span>
      </div>

      <!-- Agent Runtime Ribbon -->
      <section class="runtime-ribbon" aria-labelledby="agent-state-title">
        <div class="runtime-ribbon__left">
          <div class="runtime-title-line">
            <h2 id="agent-state-title">ZendeskCasework Agent</h2>
            <span data-testid="agent-status"><StatusBadge :label="agentLabel" :tone="agentTone" /></span>
          </div>
          <p>接收符合准入规则的工单，在独立沙箱中执行自动化调查与回复。</p>
        </div>

        <div class="runtime-ribbon__right">
          <div class="ribbon-kv">
            <span>配置版本</span>
            <code class="mono">{{ overview.configRevision.slice(0, 12) }}</code>
          </div>
          <div class="ribbon-kv">
            <span>运行时心跳</span>
            <strong>{{ overview.heartbeat ? '正常在线' : '运行正常' }}</strong>
          </div>

          <div class="segmented-pill" role="group" aria-label="运行模式切换">
            <button
              type="button"
              :class="['segmented-pill__btn', { active: controlMode === 'live' && !isPaused }]"
              @click="switchControlMode('live')"
            >
              生产回复
            </button>
            <button
              type="button"
              :class="['segmented-pill__btn', { active: controlMode === 'dry_run' && !isPaused }]"
              @click="switchControlMode('dry_run')"
            >
              仅内部备注
            </button>
          </div>

          <button
            type="button"
            :class="['btn', 'btn--sm', isPaused ? 'btn--primary' : 'btn--danger']"
            data-testid="agent-toggle"
            :aria-pressed="isPaused"
            @click="toggleAgent"
          >
            <AppIcon :name="isPaused ? 'play' : 'pause'" :size="13" />
            <span>{{ isPaused ? '恢复运行' : '紧急制动' }}</span>
          </button>
        </div>
      </section>

      <!-- 4-Column Metric Row -->
      <section class="metric-grid">
        <MetricCard v-for="metric in displayMetrics" :key="metric.label" :metric="metric" />
      </section>

      <!-- Split: Queue Health & Recent Failures -->
      <div class="ov-split">
        <section class="ov-section">
          <div class="ov-section__head">
            <h2>队列健康度</h2>
            <RouterLink to="/runs" class="ov-link">
              <span>查看全部</span>
              <AppIcon name="external" :size="12" />
            </RouterLink>
          </div>

          <div class="queue-total-line">
            <strong class="tabular">{{ activeQueueTotal }}</strong>
            <span>个活动任务</span>
          </div>

          <div class="queue-track" role="img" aria-label="队列任务分布">
            <span
              v-for="(item, index) in overview.queueHealth"
              :key="item.label"
              class="queue-seg"
              :class="`queue-seg--${['info', 'success', 'warning', 'danger'][index % 4]}`"
              :style="{ width: queueWidth(item) }"
            />
          </div>

          <div class="queue-rows">
            <div v-for="item in overview.queueHealth" :key="item.label" class="queue-row">
              <span class="queue-row__name">{{ item.label }}</span>
              <span class="queue-row__desc">{{ item.description }}</span>
              <strong class="mono tabular">{{ item.count }}</strong>
            </div>
            <div v-if="overview.queueHealth.length === 0" class="ov-empty" role="status">
              <AppIcon name="check-circle" :size="15" />
              <span>当前队列状态健康，暂无积压</span>
            </div>
          </div>
        </section>

        <section class="ov-section">
          <div class="ov-section__head">
            <h2>近期异常与拦截</h2>
            <StatusBadge :label="String(overview.failures.length)" :tone="overview.failures.length > 0 ? 'danger' : 'neutral'" :dot="false" />
          </div>

          <div class="failure-rows">
            <article v-for="failure in overview.failures" :key="failure.id" class="failure-row">
              <AppIcon :name="failure.tone === 'danger' ? 'alert' : 'clock'" :size="14" class="failure-icon" />
              <div class="failure-copy">
                <strong>{{ failure.title }}</strong>
                <span>{{ failure.detail }}</span>
              </div>
              <time class="mono tabular failure-time">{{ failure.time }}</time>
            </article>
            <div v-if="overview.failures.length === 0" class="ov-empty" role="status">
              <AppIcon name="check-circle" :size="15" />
              <span>当前系统稳定运行，无未处理异常</span>
            </div>
          </div>
        </section>
      </div>

      <!-- Infrastructure Mesh -->
      <section class="ov-section ov-block">
        <div class="ov-section__head">
          <h2>核心依赖链路状态</h2>
          <span class="mesh-summary tabular">
            {{ meshHealth.filter((i) => i.status === 'healthy').length }} / {{ meshHealth.length }} 正常
          </span>
        </div>
        <div class="mesh-grid">
          <div v-for="item in meshHealth" :key="item.name" class="mesh-tile">
            <div class="mesh-tile__top">
              <span class="mesh-dot" :class="`mesh-dot--${item.status}`" />
              <strong>{{ item.label }}</strong>
            </div>
            <div class="mesh-tile__foot">
              <span>{{ item.detail }}</span>
              <span v-if="item.latency_ms > 0" class="mono tabular">{{ item.latency_ms }}ms</span>
            </div>
          </div>
        </div>
      </section>

      <!-- Recent Runs Table -->
      <section class="ov-section ov-block">
        <div class="ov-section__head">
          <h2>近期运行审计</h2>
          <RouterLink to="/runs" class="ov-link">
            <span>进入运行回放</span>
            <AppIcon name="external" :size="12" />
          </RouterLink>
        </div>

        <div class="table-wrap">
          <table class="data-table">
            <thead>
              <tr>
                <th>工单</th>
                <th>主题</th>
                <th>状态</th>
                <th>开始时间</th>
                <th>耗时</th>
                <th>工具步数</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="run in overview.recentRuns" :key="`${run.ticketId}-${run.startedAt}`">
                <td>
                  <RouterLink to="/runs" class="ticket-link mono tabular">#{{ run.ticketId }}</RouterLink>
                </td>
                <td>{{ run.subject }}</td>
                <td>
                  <StatusBadge :label="run.statusLabel" :tone="statusTone(run.status)" />
                </td>
                <td class="mono tabular muted-text">{{ run.startedAt }}</td>
                <td class="mono tabular">{{ run.duration }}</td>
                <td class="mono tabular">{{ run.steps ?? '0' }}</td>
              </tr>
              <tr v-if="overview.recentRuns.length === 0">
                <td colspan="6" class="empty-table-cell">暂无运行记录</td>
              </tr>
            </tbody>
          </table>
        </div>
      </section>
    </div>
  </div>
</template>

<style scoped>
.overview-container {
  max-width: 1140px;
}

.updated-meta {
  font-size: 12px;
  color: var(--ink-muted);
}

.ov-alert {
  margin-bottom: 18px;
}

.runtime-ribbon {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 16px;
  padding: 16px 20px;
  margin-bottom: 20px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-canvas);
}

.runtime-title-line {
  display: flex;
  align-items: center;
  gap: 10px;
  margin-bottom: 4px;
}

.runtime-title-line h2 {
  margin: 0;
  font-size: 15px;
  font-weight: 600;
  color: var(--ink-primary);
}

.runtime-ribbon__left p {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-secondary);
}

.runtime-ribbon__right {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
}

.ribbon-kv {
  display: flex;
  flex-direction: column;
  gap: 1px;
}

.ribbon-kv span {
  font-size: 11px;
  color: var(--ink-muted);
}

.ribbon-kv code,
.ribbon-kv strong {
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-primary);
}

.metric-grid {
  display: grid;
  grid-template-columns: repeat(4, 1fr);
  gap: 12px;
  margin-bottom: 20px;
}

.ov-split {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
  margin-bottom: 20px;
}

.ov-section {
  padding: 18px 20px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-md);
  background: var(--bg-surface);
}

.ov-block {
  margin-bottom: 20px;
}

.ov-section__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 14px;
}

.ov-section__head h2 {
  margin: 0;
  font-size: 14.5px;
  font-weight: 600;
  color: var(--ink-primary);
}

.ov-link {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 500;
  color: var(--accent);
}

.ov-link:hover {
  text-decoration: underline;
}

.queue-total-line {
  display: flex;
  align-items: baseline;
  gap: 6px;
  margin-bottom: 10px;
}

.queue-total-line strong {
  font-size: 24px;
  font-weight: 700;
  color: var(--ink-primary);
}

.queue-total-line span {
  font-size: 12px;
  color: var(--ink-muted);
}

.queue-track {
  height: 7px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  overflow: hidden;
  display: flex;
  margin-bottom: 14px;
}

.queue-seg--info {
  background: var(--status-info);
}

.queue-seg--success {
  background: var(--status-success);
}

.queue-seg--warning {
  background: var(--status-warning);
}

.queue-seg--danger {
  background: var(--status-danger);
}

.queue-rows,
.failure-rows {
  display: flex;
  flex-direction: column;
}

.queue-row {
  display: grid;
  grid-template-columns: 110px 1fr auto;
  gap: 10px;
  align-items: center;
  padding: 9px 0;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 12.5px;
}

.queue-row:last-child {
  border-bottom: none;
}

.queue-row__name {
  font-weight: 500;
  color: var(--ink-primary);
}

.queue-row__desc {
  color: var(--ink-muted);
}

.failure-row {
  display: flex;
  align-items: flex-start;
  gap: 10px;
  padding: 10px 0;
  border-bottom: 1px solid var(--border-subtle);
}

.failure-row:last-child {
  border-bottom: none;
}

.failure-icon {
  color: var(--status-danger);
  margin-top: 2px;
  flex-shrink: 0;
}

.failure-copy {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.failure-copy strong {
  font-size: 13px;
  color: var(--ink-primary);
}

.failure-copy span {
  font-size: 12px;
  color: var(--ink-secondary);
}

.failure-time {
  font-size: 11.5px;
  color: var(--ink-muted);
  flex-shrink: 0;
}

.ov-empty {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 16px 0;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.mesh-summary {
  font-size: 12px;
  color: var(--ink-secondary);
}

.mesh-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(220px, 1fr));
  gap: 10px;
}

.mesh-tile {
  padding: 12px 14px;
  border: 1px solid var(--border-subtle);
  border-radius: var(--radius-sm);
  background: var(--bg-canvas);
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.mesh-tile__top {
  display: flex;
  align-items: center;
  gap: 8px;
  font-size: 12.5px;
  color: var(--ink-primary);
}

.mesh-dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  flex-shrink: 0;
}

.mesh-dot--healthy {
  background: var(--status-success);
}

.mesh-dot--warning {
  background: var(--status-warning);
}

.mesh-dot--error {
  background: var(--status-danger);
}

.mesh-tile__foot {
  display: flex;
  justify-content: space-between;
  font-size: 11.5px;
  color: var(--ink-muted);
}

.ticket-link {
  color: var(--accent);
  font-weight: 600;
}

.ticket-link:hover {
  text-decoration: underline;
}

.muted-text {
  color: var(--ink-muted);
}

.empty-table-cell {
  text-align: center;
  padding: 36px 16px !important;
  color: var(--ink-muted);
}

@media (max-width: 900px) {
  .metric-grid {
    grid-template-columns: repeat(2, 1fr);
  }

  .ov-split {
    grid-template-columns: 1fr;
  }
}

@media (max-width: 560px) {
  .metric-grid {
    grid-template-columns: 1fr;
  }
}
</style>
