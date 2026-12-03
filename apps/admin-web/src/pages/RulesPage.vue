<script setup lang="ts">
import { computed, inject, onMounted, reactive, ref } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import StatusBadge from '../components/StatusBadge.vue'
import { ADMIN_API_KEY } from '../api/client'
import type { AdminApiClient } from '../api/client'
import type { ControlMode, IconName, ProcessingRules, SafetySettings } from '../types'
import { useI18n } from '../composables/useI18n'

const injectedApi = inject(ADMIN_API_KEY)
if (!injectedApi) throw new Error('Admin API client is not provided')
const api: AdminApiClient = injectedApi
const { t } = useI18n()

type StageId = 'match' | 'guard' | 'blacklist' | 'delivery' | 'feishu'

const activeStage = ref<StageId>('match')
const showAllStages = ref(false)

const controlMode = ref<ControlMode>('live')
const rules = reactive<ProcessingRules>({
  saasTag: 'saas',
  assignee: '40685275477140',
  statuses: ['new', 'open'],
  humanAliases: ['human', '人工', '真人', '退款', '投诉', '律师', '差评', '找经理'],
  replyEnabled: true,
  footerLocale: 'en',
  footers: {},
})

const safety = reactive<SafetySettings>({
  escalation_keywords: ['退款', '投诉', '律师', '人工', '差评', '找经理', '赔偿', '暂停服务', 'transfer to human', 'live agent'],
  auto_escalate_on_fail: true,
  max_retries: 2,
  ticket_blacklist: [4308],
  requester_blacklist: [],
  feishu_webhook_url: '',
})

const aliasDraft = ref('')
const blacklistDraft = ref('')
const saveState = ref<'idle' | 'loading' | 'saving' | 'saved' | 'error'>('loading')
const revision = ref('—')
const snapshot = ref<Awaited<ReturnType<typeof api.getConfig>> | null>(null)
const errorMessage = ref('')
const statuses = ['new', 'open']

const feishuTesting = ref(false)
const feishuResult = ref<{
  ok: boolean
  status_code: number
  latency_ms: number
  message: string
} | null>(null)

interface PipelineNode {
  id: StageId
  step: string
  title: string
  icon: IconName
  summary: string
  badge: string
  tone: 'accent' | 'success' | 'warning' | 'danger' | 'neutral'
}

const pipelineNodes = computed<PipelineNode[]>(() => [
  {
    id: 'match',
    step: '1',
    title: 'Webhook 准入',
    icon: 'rules',
    summary: `#${rules.saasTag || '未设置'} · ${rules.statuses.join(' / ') || '无状态'}`,
    badge: `${rules.humanAliases.length} 转接词`,
    tone: 'accent',
  },
  {
    id: 'guard',
    step: '2',
    title: '防抖与模式 B',
    icon: 'shield',
    summary: '10s 缓冲 · 未分配人工',
    badge: '已保护',
    tone: 'success',
  },
  {
    id: 'blacklist',
    step: '3',
    title: '黑名单隔离',
    icon: 'shield-alert',
    summary: safety.ticket_blacklist.length > 0 ? safety.ticket_blacklist.slice(0, 2).map((id) => `#${id}`).join(', ') : '当前无隔离工单',
    badge: `${safety.ticket_blacklist.length} 个隔离单`,
    tone: safety.ticket_blacklist.length > 0 ? 'danger' : 'neutral',
  },
  {
    id: 'delivery',
    step: '4',
    title: '回复与交付',
    icon: 'send',
    summary: rules.replyEnabled ? `公开回复 · ${rules.footerLocale.toUpperCase()}` : '仅后台草稿',
    badge: rules.replyEnabled ? '公开投递' : '草稿模式',
    tone: rules.replyEnabled ? 'success' : 'warning',
  },
  {
    id: 'feishu',
    step: '5',
    title: '飞书告警通道',
    icon: 'bell',
    summary: safety.feishu_webhook_url ? 'Webhook 已配置' : '未填 Webhook',
    badge: safety.auto_escalate_on_fail ? '自动转人工' : '手动告警',
    tone: safety.feishu_webhook_url ? 'accent' : 'neutral',
  },
])

function isStageVisible(id: StageId): boolean {
  return showAllStages.value || activeStage.value === id
}

function selectStage(id: StageId) {
  activeStage.value = id
  showAllStages.value = false
}

function applyConfig(next: Awaited<ReturnType<typeof api.getConfig>>) {
  snapshot.value = next
  revision.value = next.revision
  Object.assign(rules, {
    ...next.config.rules,
    statuses: [...(next.config.rules.statuses || ['new', 'open'])],
    humanAliases: [...(next.config.rules.humanAliases || ['human', '人工', '真人'])],
    footers: { ...next.config.rules.footers },
  })
  if (!rules.footers['en']) {
    rules.footers['en'] =
      'This reply was sent by Dify AI Agent. If this did not resolve your issue, please reply "human" to connect with a support specialist.'
  }
}

async function loadAllSettings() {
  saveState.value = 'loading'
  errorMessage.value = ''
  try {
    const [cfg, modeRes, safeRes] = await Promise.all([
      api.getConfig(),
      api.getControlMode().catch(() => ({ mode: 'live' as ControlMode })),
      api.getSafetySettings().catch(() => null),
    ])
    applyConfig(cfg)
    controlMode.value = modeRes.mode
    if (safeRes) {
      Object.assign(safety, safeRes)
      if (safeRes.escalation_keywords?.length) {
        for (const kw of safeRes.escalation_keywords) {
          if (!rules.humanAliases.includes(kw)) {
            rules.humanAliases.push(kw)
          }
        }
      }
    }
    saveState.value = 'idle'
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '读取规则与安全配置失败'
    saveState.value = 'error'
  }
}

async function switchControlMode(mode: ControlMode) {
  try {
    controlMode.value = mode
    await api.setControlMode(mode)
    saveState.value = 'saved'
    setTimeout(() => {
      if (saveState.value === 'saved') saveState.value = 'idle'
    }, 3000)
  } catch (err: any) {
    errorMessage.value = `切换运行模式失败：${err.message}`
  }
}

function toggleStatus(status: string) {
  if (rules.statuses.includes(status)) {
    rules.statuses = rules.statuses.filter((item) => item !== status)
  } else {
    rules.statuses.push(status)
  }
}

function addAlias() {
  const alias = aliasDraft.value.trim()
  if (alias && !rules.humanAliases.includes(alias)) {
    rules.humanAliases.push(alias)
  }
  aliasDraft.value = ''
}

function removeAlias(alias: string) {
  rules.humanAliases = rules.humanAliases.filter((item) => item !== alias)
}

function addBlacklistTicket() {
  const val = parseInt(blacklistDraft.value.trim(), 10)
  if (!isNaN(val) && val > 0 && !safety.ticket_blacklist.includes(val)) {
    safety.ticket_blacklist.push(val)
  }
  blacklistDraft.value = ''
}

function removeBlacklistTicket(id: number) {
  safety.ticket_blacklist = safety.ticket_blacklist.filter((item) => item !== id)
}

async function testFeishu() {
  feishuTesting.value = true
  feishuResult.value = null
  try {
    const res = await api.testFeishuWebhook({ webhook_url: safety.feishu_webhook_url })
    feishuResult.value = res
  } catch (err: any) {
    feishuResult.value = {
      ok: false,
      status_code: 500,
      latency_ms: 0,
      message: err.message || '飞书 Webhook 连通测试失败',
    }
  } finally {
    feishuTesting.value = false
  }
}

async function saveRules() {
  saveState.value = 'saving'
  errorMessage.value = ''
  try {
    safety.escalation_keywords = [...rules.humanAliases]
    const nextRules: ProcessingRules = {
      saasTag: rules.saasTag,
      assignee: rules.assignee,
      statuses: [...rules.statuses],
      humanAliases: [...rules.humanAliases],
      replyEnabled: rules.replyEnabled,
      footerLocale: rules.footerLocale,
      footers: { ...rules.footers },
    }
    const promises: Promise<any>[] = [api.saveSafetySettings(safety)]
    if (snapshot.value) {
      promises.push(
        api.saveConfig({
          expectedRevision: snapshot.value.revision,
          config: { ...snapshot.value.config, rules: nextRules },
        }),
      )
    }
    await Promise.all(promises)
    saveState.value = 'saved'
    setTimeout(() => {
      if (saveState.value === 'saved') saveState.value = 'idle'
    }, 4000)
  } catch (error) {
    errorMessage.value = error instanceof Error ? error.message : '保存配置失败'
    saveState.value = 'error'
  }
}

onMounted(() => {
  void loadAllSettings()
})
</script>

<template>
  <div class="rules-studio">
    <!-- Top Operational Bar with Always-Reachable Execution Mode Kill-Switch -->
    <header class="rules-topbar">
      <div class="rules-topbar__left">
        <h1>{{ t('rules.title') }}</h1>
        <span class="rev-tag mono">{{ revision }}</span>
      </div>

      <div class="rules-topbar__right">
        <div class="mode-switch-bar" role="radiogroup" :aria-label="t('rules.mode.title')">
          <button
            type="button"
            role="radio"
            :aria-checked="controlMode === 'live'"
            :class="['mode-seg', 'mode-seg--live', { active: controlMode === 'live' }]"
            @click="switchControlMode('live')"
          >
            <span class="mode-seg__dot" />
            <span>{{ t('rules.mode.live') }}</span>
          </button>
          <button
            type="button"
            role="radio"
            :aria-checked="controlMode === 'dry_run'"
            :class="['mode-seg', 'mode-seg--dryrun', { active: controlMode === 'dry_run' }]"
            @click="switchControlMode('dry_run')"
          >
            <span class="mode-seg__dot" />
            <span>{{ t('rules.mode.dryrun') }}</span>
          </button>
          <button
            type="button"
            role="radio"
            :aria-checked="controlMode === 'paused'"
            :class="['mode-seg', 'mode-seg--paused', { active: controlMode === 'paused' }]"
            @click="switchControlMode('paused')"
          >
            <span class="mode-seg__dot" />
            <span>{{ t('rules.mode.paused') }}</span>
          </button>
        </div>

        <span v-if="saveState === 'saved'" class="saved-pill" role="status">
          <AppIcon name="check-circle" :size="13" />
          <span>已保存</span>
        </span>

        <button
          type="button"
          class="btn btn--primary btn--sm"
          :disabled="saveState === 'saving' || saveState === 'loading'"
          @click="saveRules"
        >
          <AppIcon name="check" :size="14" />
          <span>{{ saveState === 'saving' ? t('rules.btn.saving') : t('rules.btn.save') }}</span>
        </button>
      </div>
    </header>

    <!-- Interactive Visual Pipeline Topology Canvas -->
    <section class="pipeline-canvas dot-canvas" aria-label="工单处理流可视化编排">
      <div class="canvas-meta-row">
        <span class="canvas-hint">点击流程节点以聚焦编辑对应规则，右侧可展开全部</span>
        <button type="button" class="btn btn--secondary btn--sm" @click="showAllStages = !showAllStages">
          <AppIcon name="layers" :size="13" />
          <span>{{ showAllStages ? '切回单节点聚焦' : '展开全部节点' }}</span>
        </button>
      </div>

      <div class="flow-track" role="tablist" aria-label="规则流水线节点">
        <template v-for="(node, idx) in pipelineNodes" :key="node.id">
          <button
            type="button"
            role="tab"
            :aria-selected="!showAllStages && activeStage === node.id"
            :class="['flow-node', { active: !showAllStages && activeStage === node.id }]"
            @click="selectStage(node.id)"
          >
            <div class="flow-node__head">
              <span :class="['flow-node__icon', `icon-tone--${node.tone}`]">
                <AppIcon :name="node.icon" :size="14" />
              </span>
              <span :class="['flow-node__badge', `badge-tone--${node.tone}`]">{{ node.badge }}</span>
            </div>
            <strong class="flow-node__title">{{ node.title }}</strong>
            <span class="flow-node__summary mono">{{ node.summary }}</span>
          </button>

          <!-- SVG Directional Flow Connector -->
          <div v-if="idx < pipelineNodes.length - 1" class="flow-connector" aria-hidden="true">
            <svg width="36" height="20" viewBox="0 0 36 20" fill="none">
              <path
                d="M2 10H31"
                :stroke="(!showAllStages && (activeStage === node.id || activeStage === pipelineNodes[idx + 1].id)) ? 'var(--accent)' : 'var(--border-strong)'"
                stroke-width="1.6"
                stroke-dasharray="4 3"
              />
              <path
                d="M27 5.5L32.5 10L27 14.5"
                :stroke="(!showAllStages && (activeStage === node.id || activeStage === pipelineNodes[idx + 1].id)) ? 'var(--accent)' : 'var(--border-strong)'"
                stroke-width="1.6"
                stroke-linecap="round"
                stroke-linejoin="round"
              />
            </svg>
          </div>
        </template>
      </div>
    </section>

    <!-- Focused Node Editor Workspace -->
    <div class="editor-stage">
      <div class="editor-stage__inner">
        <div v-if="errorMessage" class="alert-strip alert-strip--danger stage-error" role="alert">
          <AppIcon name="alert" :size="15" class="alert-strip__icon" />
          <span>{{ errorMessage }}</span>
        </div>

        <!-- Stage 1: Webhook Match Conditions -->
        <section v-if="isStageVisible('match')" class="inspector-sheet">
          <div class="inspector-sheet__head">
            <div class="sheet-title-wrap">
              <span class="sheet-icon icon-tone--accent"><AppIcon name="rules" :size="16" /></span>
              <div>
                <h2>{{ t('rules.card.match') }}</h2>
                <p>{{ t('rules.card.match_desc') }}</p>
              </div>
            </div>
            <StatusBadge label="AND 逻辑" tone="info" :dot="false" />
          </div>

          <div class="inspector-grid-2">
            <div class="field-group">
              <label class="field-label" for="rule-saas-tag">{{ t('rules.saas_tag.label') }}</label>
              <div class="prefixed-input">
                <span class="prefixed-input__prefix mono">#</span>
                <input id="rule-saas-tag" v-model="rules.saasTag" type="text" class="prefixed-input__control mono" placeholder="saas" />
              </div>
              <span class="field-hint">工单必须包含此标签才会被捕获进入队列。</span>
            </div>

            <div class="field-group">
              <label class="field-label" for="rule-assignee">{{ t('rules.assignee.label') }}</label>
              <div class="group-input-wrap">
                <input id="rule-assignee" v-model="rules.assignee" type="text" class="field-input mono" placeholder="40685275477140" />
                <span class="input-inline-tag">Dify SaaS Group</span>
              </div>
              <span class="field-hint">仅处理分配给指定 Zendesk 受托组的工单。</span>
            </div>
          </div>

          <div class="field-group">
            <span class="field-label">{{ t('rules.statuses.label') }}</span>
            <div class="status-toggle-group">
              <button
                v-for="st in statuses"
                :key="st"
                type="button"
                :aria-pressed="rules.statuses.includes(st)"
                :class="['status-toggle', { active: rules.statuses.includes(st) }]"
                @click="toggleStatus(st)"
              >
                <span class="status-toggle__dot" aria-hidden="true" />
                <span class="mono">{{ st }}</span>
                <AppIcon v-if="rules.statuses.includes(st)" name="check" :size="13" />
              </button>
            </div>
          </div>

          <div class="field-group">
            <label class="field-label" for="rule-aliases">{{ t('rules.aliases.label') }}</label>
            <div class="chip-editor">
              <span v-for="alias in rules.humanAliases" :key="alias" class="token-chip">
                <span>{{ alias }}</span>
                <button type="button" class="token-chip__remove" :aria-label="`移除 ${alias}`" @click="removeAlias(alias)">
                  <AppIcon name="x" :size="11" />
                </button>
              </span>
              <input
                id="rule-aliases"
                v-model="aliasDraft"
                type="text"
                class="chip-editor__input"
                :placeholder="t('rules.aliases.hint')"
                @keydown.enter.prevent="addAlias"
              />
            </div>
            <span class="field-hint">客户提问命中任一关键词时，立即停止 AI 答复并转交人工。</span>
          </div>
        </section>

        <!-- Stage 2: Mode B & Concurrency Guard -->
        <section v-if="isStageVisible('guard')" class="inspector-sheet">
          <div class="inspector-sheet__head">
            <div class="sheet-title-wrap">
              <span class="sheet-icon icon-tone--success"><AppIcon name="shield" :size="16" /></span>
              <div>
                <h2>{{ t('rules.callout.title') }}</h2>
                <p>内置于 Ingress 与 Delivery 控制器的确定性安全边界。</p>
              </div>
            </div>
            <StatusBadge label="已激活" tone="success" />
          </div>

          <p class="guard-callout-copy">{{ t('rules.callout.desc') }}</p>

          <div class="guard-cards">
            <div class="guard-tile">
              <div class="guard-tile__head">
                <strong>10 秒静默防抖窗口</strong>
                <StatusBadge label="10s 缓冲" tone="info" :dot="false" />
              </div>
              <p>收到客户消息后缓冲 10 秒；期间客户继续追加短句时自动顺延并合并上下文，待停顿后统一推理。</p>
            </div>

            <div class="guard-tile">
              <div class="guard-tile__head">
                <strong>投递前工单新鲜度核验</strong>
                <StatusBadge label="实时核验" tone="success" :dot="false" />
              </div>
              <p>发信前强制重拉最新会话流水；若推理期间客户发送了新消息或转人工，立即废弃旧答复并追随最新上下文。</p>
            </div>
          </div>
        </section>

        <!-- Stage 3: Blacklist Quarantine -->
        <section v-if="isStageVisible('blacklist')" class="inspector-sheet">
          <div class="inspector-sheet__head">
            <div class="sheet-title-wrap">
              <span class="sheet-icon icon-tone--danger"><AppIcon name="shield-alert" :size="16" /></span>
              <div>
                <h2>{{ t('rules.card.blacklist') }}</h2>
                <p>{{ t('rules.card.blacklist.desc') }}</p>
              </div>
            </div>
            <StatusBadge :label="`${safety.ticket_blacklist.length} 个隔离单`" :tone="safety.ticket_blacklist.length > 0 ? 'danger' : 'neutral'" :dot="false" />
          </div>

          <div class="field-group">
            <label class="field-label" for="rule-blacklist">{{ t('rules.blacklist.label') }}</label>
            <div class="quarantine-box">
              <div v-if="safety.ticket_blacklist.length > 0" class="quarantine-chips">
                <span v-for="tId in safety.ticket_blacklist" :key="tId" class="quarantine-chip">
                  <AppIcon name="shield-alert" :size="12" />
                  <strong class="mono tabular">#{{ tId }}</strong>
                  <button type="button" class="token-chip__remove" :aria-label="`解除隔离 #${tId}`" @click="removeBlacklistTicket(tId)">
                    <AppIcon name="x" :size="11" />
                  </button>
                </span>
              </div>
              <div class="quarantine-add-row">
                <input
                  id="rule-blacklist"
                  v-model="blacklistDraft"
                  type="number"
                  class="field-input mono"
                  placeholder="输入工单号（例如 4308）…"
                  @keydown.enter.prevent="addBlacklistTicket"
                />
                <button type="button" class="btn btn--secondary" @click="addBlacklistTicket">
                  <AppIcon name="plus" :size="13" />
                  <span>{{ t('rules.blacklist.add') }}</span>
                </button>
              </div>
            </div>
          </div>
        </section>

        <!-- Stage 4: Delivery & Reply Guardrails -->
        <section v-if="isStageVisible('delivery')" class="inspector-sheet">
          <div class="inspector-sheet__head">
            <div class="sheet-title-wrap">
              <span class="sheet-icon icon-tone--accent"><AppIcon name="send" :size="16" /></span>
              <div>
                <h2>{{ t('rules.card.delivery') }}</h2>
                <p>{{ t('rules.card.delivery_desc') }}</p>
              </div>
            </div>
            <StatusBadge :label="rules.replyEnabled ? '公开回复开启' : '仅后台草稿'" :tone="rules.replyEnabled ? 'success' : 'warning'" />
          </div>

          <div class="switch-row">
            <div class="switch-row__copy">
              <strong>{{ t('rules.reply.enable') }}</strong>
              <p>开启后通过 Zendesk Browser Relay 向客户发送公开回复；关闭时仅保留后台推理草稿。</p>
            </div>
            <label class="toggle-switch">
              <input v-model="rules.replyEnabled" type="checkbox" />
              <span class="toggle-switch__track" />
            </label>
          </div>

          <div class="inspector-grid-2">
            <div class="field-group">
              <label class="field-label" for="rule-locale">{{ t('rules.reply.lang') }}</label>
              <select id="rule-locale" v-model="rules.footerLocale" class="field-select">
                <option value="en">English（统一英文回复）</option>
                <option value="zh-CN">简体中文（zh-CN）</option>
                <option value="ja">日本語（ja）</option>
              </select>
              <span class="field-hint">交付控制器按所选语言追加对应的官方尾注。</span>
            </div>

            <div class="field-group">
              <label class="field-label" for="rule-footer">{{ t('rules.reply.footer') }}</label>
              <textarea
                id="rule-footer"
                v-model="rules.footers[rules.footerLocale]"
                class="field-textarea mono"
                rows="3"
                placeholder="This reply was sent by Dify AI Agent..."
              />
            </div>
          </div>
        </section>

        <!-- Stage 5: Feishu Alerts -->
        <section v-if="isStageVisible('feishu')" class="inspector-sheet">
          <div class="inspector-sheet__head">
            <div class="sheet-title-wrap">
              <span class="sheet-icon icon-tone--accent"><AppIcon name="bell" :size="16" /></span>
              <div>
                <h2>{{ t('rules.card.feishu') }}</h2>
                <p>{{ t('rules.card.feishu.desc') }}</p>
              </div>
            </div>
          </div>

          <div class="field-group">
            <label class="field-label" for="rule-feishu-url">{{ t('rules.feishu.url.label') }}</label>
            <div class="webhook-row">
              <input
                id="rule-feishu-url"
                v-model="safety.feishu_webhook_url"
                type="text"
                class="field-input mono"
                placeholder="https://open.feishu.cn/open-apis/bot/v2/hook/..."
              />
              <button type="button" class="btn btn--secondary" :disabled="feishuTesting" @click="testFeishu">
                <AppIcon name="bell" :size="13" />
                <span>{{ feishuTesting ? t('rules.feishu.testing') : t('rules.feishu.btn.test') }}</span>
              </button>
            </div>
          </div>

          <div
            v-if="feishuResult"
            :class="['alert-strip', feishuResult.ok ? 'alert-strip--success' : 'alert-strip--danger']"
            role="status"
          >
            <AppIcon :name="feishuResult.ok ? 'check-circle' : 'x-circle'" :size="15" class="alert-strip__icon" />
            <div class="feishu-res-copy">
              <strong>
                {{ feishuResult.ok ? '飞书卡片推送成功' : '飞书推送失败' }}
                <span class="mono">（HTTP {{ feishuResult.status_code }}，{{ feishuResult.latency_ms }}ms）</span>
              </strong>
              <span>{{ feishuResult.message }}</span>
            </div>
          </div>

          <div class="switch-row">
            <div class="switch-row__copy">
              <strong>{{ t('rules.feishu.auto_escalate') }}</strong>
              <p>工单重试耗尽仍失败时，自动转交人工并向值班飞书群推送待办卡片。</p>
            </div>
            <label class="toggle-switch">
              <input v-model="safety.auto_escalate_on_fail" type="checkbox" />
              <span class="toggle-switch__track" />
            </label>
          </div>
        </section>
      </div>
    </div>
  </div>
</template>

<style scoped>
.rules-studio {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--bg-canvas);
}

/* Top Bar */
.rules-topbar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 14px;
  padding: 12px 24px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  flex-shrink: 0;
  flex-wrap: wrap;
}

.rules-topbar__left,
.rules-topbar__right {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
}

.rules-topbar__left h1 {
  margin: 0;
  font-size: 16.5px;
  font-weight: 650;
  letter-spacing: -0.02em;
  color: var(--ink-primary);
}

.rev-tag {
  padding: 2px 8px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  color: var(--ink-muted);
  font-size: 11.5px;
}

/* Compact Inline Execution Mode Switch */
.mode-switch-bar {
  display: inline-flex;
  align-items: center;
  padding: 3px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  gap: 2px;
}

.mode-seg {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 28px;
  padding: 0 10px;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--ink-secondary);
  font-size: 12px;
  font-weight: 500;
  transition: background-color 0.14s ease, color 0.14s ease, box-shadow 0.14s ease;
}

.mode-seg:hover {
  color: var(--ink-primary);
}

.mode-seg__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
}

.mode-seg--live .mode-seg__dot { background: var(--status-success); }
.mode-seg--dryrun .mode-seg__dot { background: var(--status-warning); }
.mode-seg--paused .mode-seg__dot { background: var(--status-danger); }

.mode-seg.active {
  background: var(--bg-surface);
  color: var(--ink-primary);
  font-weight: 600;
  box-shadow: var(--shadow-xs);
}

.mode-seg--paused.active {
  background: var(--status-danger-soft);
  color: var(--status-danger);
}

.saved-pill {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  font-weight: 600;
  color: var(--status-success);
}

/* Interactive Pipeline Topology Canvas */
.pipeline-canvas {
  padding: 16px 24px 20px;
  border-bottom: 1px solid var(--border-subtle);
  flex-shrink: 0;
}

.canvas-meta-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-bottom: 14px;
  max-width: 1120px;
  margin-left: auto;
  margin-right: auto;
}

.canvas-hint {
  font-size: 12px;
  color: var(--ink-muted);
}

.flow-track {
  display: flex;
  align-items: center;
  justify-content: center;
  max-width: 1120px;
  margin: 0 auto;
  overflow-x: auto;
  padding: 4px 2px;
}

.flow-node {
  flex: 1;
  min-width: 168px;
  display: flex;
  flex-direction: column;
  gap: 6px;
  padding: 13px 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-default);
  background: var(--bg-surface);
  box-shadow: var(--shadow-xs);
  text-align: left;
  transition: border-color 0.16s ease, box-shadow 0.16s ease, transform 0.16s ease;
}

.flow-node:hover {
  border-color: var(--border-strong);
  transform: translateY(-1px);
}

.flow-node.active {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft), var(--shadow-sm);
}

.flow-node__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

.flow-node__icon,
.sheet-icon {
  width: 28px;
  height: 28px;
  border-radius: var(--radius-sm);
  display: grid;
  place-items: center;
  flex-shrink: 0;
}

.sheet-icon {
  width: 34px;
  height: 34px;
}

.icon-tone--accent { background: var(--accent-soft); color: var(--accent); }
.icon-tone--success { background: var(--status-success-soft); color: var(--status-success); }
.icon-tone--warning { background: var(--status-warning-soft); color: var(--status-warning); }
.icon-tone--danger { background: var(--status-danger-soft); color: var(--status-danger); }
.icon-tone--neutral { background: var(--bg-subtle); color: var(--ink-secondary); }

.flow-node__badge {
  font-size: 11px;
  font-weight: 600;
  padding: 2px 7px;
  border-radius: var(--radius-full);
}

.badge-tone--accent { background: var(--accent-soft); color: var(--accent); }
.badge-tone--success { background: var(--status-success-soft); color: var(--status-success); }
.badge-tone--warning { background: var(--status-warning-soft); color: var(--status-warning); }
.badge-tone--danger { background: var(--status-danger-soft); color: var(--status-danger); }
.badge-tone--neutral { background: var(--bg-subtle); color: var(--ink-muted); }

.flow-node__title {
  font-size: 13.5px;
  font-weight: 650;
  color: var(--ink-primary);
}

.flow-node__summary {
  font-size: 11.5px;
  color: var(--ink-muted);
  white-space: nowrap;
  overflow: hidden;
  text-overflow: ellipsis;
}

.flow-connector {
  flex: 0 0 36px;
  display: grid;
  place-items: center;
}

/* Focused Editor Stage */
.editor-stage {
  flex: 1;
  min-height: 0;
  overflow-y: auto;
  padding: 22px 24px 48px;
}

.editor-stage__inner {
  max-width: 920px;
  margin: 0 auto;
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.stage-error {
  margin-bottom: 4px;
}

.inspector-sheet {
  padding: 22px 24px;
  border-radius: var(--radius-lg);
  border: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  box-shadow: var(--shadow-sm);
  display: flex;
  flex-direction: column;
  gap: 18px;
}

.inspector-sheet__head {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 14px;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border-subtle);
  flex-wrap: wrap;
}

.sheet-title-wrap {
  display: flex;
  align-items: flex-start;
  gap: 12px;
}

.sheet-title-wrap h2 {
  margin: 0 0 2px;
  font-size: 15px;
  font-weight: 650;
  color: var(--ink-primary);
}

.sheet-title-wrap p {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.inspector-grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 16px;
}

.prefixed-input {
  display: flex;
  align-items: center;
  height: 38px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  overflow: hidden;
}

.prefixed-input:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.prefixed-input__prefix {
  display: grid;
  place-items: center;
  height: 100%;
  padding: 0 11px;
  background: var(--bg-subtle);
  border-right: 1px solid var(--border-subtle);
  color: var(--ink-muted);
  font-weight: 600;
}

.prefixed-input__control {
  flex: 1;
  min-width: 0;
  height: 100%;
  padding: 0 10px;
  border: none;
  outline: none;
  background: transparent;
  font-size: 13px;
}

.group-input-wrap {
  position: relative;
  display: flex;
  align-items: center;
}

.group-input-wrap .field-input {
  padding-right: 118px;
}

.input-inline-tag {
  position: absolute;
  right: 8px;
  padding: 2px 8px;
  border-radius: var(--radius-xs);
  background: var(--bg-subtle);
  color: var(--ink-muted);
  font-size: 11px;
  font-weight: 500;
  pointer-events: none;
}

.status-toggle-group {
  display: flex;
  gap: 8px;
  flex-wrap: wrap;
}

.status-toggle {
  display: inline-flex;
  align-items: center;
  gap: 8px;
  height: 36px;
  padding: 0 14px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
  color: var(--ink-secondary);
  font-size: 13px;
  font-weight: 500;
}

.status-toggle.active {
  border-color: var(--accent);
  background: var(--accent-soft);
  color: var(--accent);
}

.status-toggle__dot {
  width: 7px;
  height: 7px;
  border-radius: 50%;
  background: var(--border-strong);
}

.status-toggle.active .status-toggle__dot {
  background: var(--accent);
}

.chip-editor {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  min-height: 44px;
  padding: 6px 10px;
  border: 1px solid var(--border-default);
  border-radius: var(--radius-sm);
  background: var(--bg-surface);
}

.chip-editor:focus-within {
  border-color: var(--accent);
  box-shadow: 0 0 0 3px var(--accent-soft);
}

.token-chip {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  height: 26px;
  padding: 0 8px;
  border-radius: var(--radius-xs);
  border: 1px solid var(--border-subtle);
  background: var(--bg-subtle);
  font-size: 12.5px;
}

.token-chip__remove {
  display: inline-grid;
  place-items: center;
  width: 16px;
  height: 16px;
  padding: 0;
  border: none;
  border-radius: var(--radius-xs);
  background: transparent;
  color: var(--ink-muted);
}

.token-chip__remove:hover {
  color: var(--status-danger);
  background: var(--status-danger-soft);
}

.chip-editor__input {
  flex: 1;
  min-width: 140px;
  height: 26px;
  border: none;
  outline: none;
  background: transparent;
  font-size: 13px;
}

.guard-callout-copy {
  margin: 0;
  font-size: 13.5px;
  line-height: 1.65;
  color: var(--ink-secondary);
}

.guard-cards {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 14px;
}

.guard-tile {
  padding: 15px 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
}

.guard-tile__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
  margin-bottom: 6px;
}

.guard-tile__head strong {
  font-size: 13px;
  color: var(--ink-primary);
}

.guard-tile p {
  margin: 0;
  font-size: 12.5px;
  line-height: 1.55;
  color: var(--ink-secondary);
}

.quarantine-box {
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 14px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
}

.quarantine-chips {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.quarantine-chip {
  display: inline-flex;
  align-items: center;
  gap: 6px;
  height: 30px;
  padding: 0 8px 0 10px;
  border-radius: var(--radius-sm);
  border: 1px solid var(--status-danger-border);
  background: var(--bg-surface);
  color: var(--status-danger);
  font-size: 12.5px;
}

.quarantine-add-row,
.webhook-row {
  display: flex;
  gap: 8px;
}

.quarantine-add-row .field-input {
  max-width: 260px;
}

.webhook-row .field-input {
  flex: 1;
}

.switch-row {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 16px;
  border-radius: var(--radius-md);
  border: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
}

.switch-row__copy strong {
  display: block;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
  margin-bottom: 2px;
}

.switch-row__copy p {
  margin: 0;
  font-size: 12px;
  line-height: 1.5;
  color: var(--ink-muted);
}

.feishu-res-copy {
  display: flex;
  flex-direction: column;
  gap: 2px;
}

.feishu-res-copy strong { font-size: 12.5px; }
.feishu-res-copy span { font-size: 12px; opacity: 0.9; }

@media (max-width: 820px) {
  .inspector-grid-2,
  .guard-cards {
    grid-template-columns: 1fr;
  }

  .webhook-row,
  .quarantine-add-row {
    flex-direction: column;
  }

  .quarantine-add-row .field-input {
    max-width: none;
  }
}
</style>
