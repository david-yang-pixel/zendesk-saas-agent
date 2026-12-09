<script setup lang="ts">
import { computed, inject, ref } from 'vue'
import AppIcon from '../../../components/AppIcon.vue'
import ConfirmDialog from '../../../components/ConfirmDialog.vue'
import CopyButton from '../../../components/CopyButton.vue'
import Notice from '../../../components/Notice.vue'
import StatusMark from '../StatusMark.vue'
import { ADMIN_API_KEY } from '../../../api/client'
import type { TraceDetail } from '../../../api/contracts'
import { useI18n } from '../../../composables/useI18n'
import { useToast } from '../../../composables/useToast'
import { fill } from '../../../lib/interpolate'
import { channelLabel, deliveryView, isInProgress } from '../../../lib/status'

// `page` is the reply node (title bar plus body); otherwise this is the overview's section.
const props = defineProps<{ detail: TraceDetail; page?: boolean }>()
const emit = defineEmits<{ changed: [] }>()

const { t } = useI18n()
const { show } = useToast()
const api = inject(ADMIN_API_KEY)
if (!api) throw new Error('The admin API client is not provided')
const client = api

const text = computed(() => props.detail.final_reply)
const hasText = computed(() => text.value.trim() !== '')
const isDraft = computed(() => props.detail.reply_kind === 'internal_draft')
const status = computed(() => deliveryView(props.detail.delivery, props.detail.reply_kind, hasText.value, t))
const deliveryStatus = computed(() => props.detail.delivery?.status)
const uncertain = computed(() => !isDraft.value && deliveryStatus.value === 'uncertain')
const deliveryId = computed(() => props.detail.delivery?.delivery_id ?? '')
const title = computed(() => (isDraft.value ? t('tickets.reply.draft_title') : t('tickets.reply.title')))

// "Sent via" is only true once the reply went out; for anything else just name the channel.
const channelLine = computed(() => {
  const channel = channelLabel(props.detail.delivery?.channel, t)
  if (!channel || uncertain.value) return ''
  const sent = deliveryStatus.value === 'sent' || deliveryStatus.value === 'confirmed'
  return fill(t(sent ? 'tickets.reply.sent_via' : 'tickets.reply.channel'), { channel })
})

const hasContent = computed(() => hasText.value || props.detail.delivery !== null)
// A finished run with no reply and no explanation says so; a running one just hasn't got there yet.
const saysNoReply = computed(() => !hasContent.value && !isInProgress(props.detail.status) && !props.detail.error)
const visible = computed(() => hasContent.value || saysNoReply.value)

const dialogOpen = ref(false)
const busy = ref(false)

async function register(messageId: string) {
  busy.value = true
  try {
    await client.resolveDeliveryByStaff(deliveryId.value, messageId)
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    show(fill(t('tickets.reply.register_failed'), { reason }), 'fail')
    busy.value = false
    return
  }
  busy.value = false
  dialogOpen.value = false
  show(t('tickets.reply.registered'))
  emit('changed')
}
</script>

<template>
  <template v-if="visible">
    <div v-if="page" class="dt-head">
      <div class="dt-title">
        <AppIcon name="send" :size="16" />{{ title }}
        <span v-if="isDraft" class="st warn"><span class="dot"></span>{{ t('tickets.reply.draft_note') }}</span>
        <StatusMark v-else-if="status" :view="status" />
      </div>
    </div>

    <div :class="{ 'dt-body': page }">
      <div class="sec">
        <div class="sec-h">
          <span v-if="!page" class="head-title">
            {{ title }}
            <span v-if="isDraft" class="st warn"><span class="dot"></span>{{ t('tickets.reply.draft_note') }}</span>
            <StatusMark v-else-if="status" :view="status" />
          </span>
          <span v-else></span>
          <span v-if="hasText" class="act"><CopyButton :text="text" /></span>
        </div>

        <div v-if="hasText" :class="['reply', { draft: isDraft }]">{{ text }}</div>
        <p v-else-if="saysNoReply" class="muted">{{ t('tickets.reply.none') }}</p>

        <div v-if="uncertain" class="uncertain">
          <Notice tone="warn">
            {{ t('tickets.reply.uncertain') }}
            <template v-if="deliveryId" #action>
              <button type="button" class="btn" @click="dialogOpen = true">{{ t('tickets.reply.register') }}</button>
            </template>
          </Notice>
        </div>
        <p v-else-if="channelLine" class="note">{{ channelLine }}</p>
      </div>
    </div>

    <ConfirmDialog
      :open="dialogOpen"
      :title="t('tickets.reply.register')"
      :message="t('tickets.reply.register_message')"
      :confirm-label="t('tickets.reply.register_confirm')"
      :input-label="t('tickets.reply.register_label')"
      input-required
      :busy="busy"
      @confirm="register"
      @cancel="dialogOpen = false"
    />
  </template>
</template>

<style scoped>
.head-title { display: inline-flex; align-items: center; gap: 8px; }
.uncertain { margin-top: 10px; }
</style>
