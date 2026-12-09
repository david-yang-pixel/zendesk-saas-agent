<script setup lang="ts">
import { computed, inject, onMounted, ref, watch } from 'vue'
import { ADMIN_API_KEY, AdminApiHttpError, createAdminApiClient } from '../api/client'
import AppIcon from '../components/AppIcon.vue'
import KeywordInput from '../components/KeywordInput.vue'
import Notice from '../components/Notice.vue'
import PageHeader from '../components/PageHeader.vue'
import { useAdminConfig } from '../composables/useAdminConfig'
import { useI18n } from '../composables/useI18n'
import { useToast } from '../composables/useToast'
import { useUnsavedGuard } from '../composables/useUnsavedGuard'
import type { ProcessingRules } from '../types'

// The only statuses the ingress service accepts, in the order it lists them.
const STATUS_OPTIONS = ['new', 'open'] as const

type RuleFields = Pick<ProcessingRules, 'saasTag' | 'assignee' | 'statuses' | 'humanAliases'>

const { t } = useI18n()
const toast = useToast()
const api = inject(ADMIN_API_KEY, () => createAdminApiClient(), true)
const store = useAdminConfig(api)
const { snapshot, loadError } = store

const draft = ref<RuleFields | null>(null)
const saving = ref(false)
const saveError = ref('')
const conflict = ref(false)

function fieldsOf(rules: ProcessingRules): RuleFields {
  return {
    saasTag: rules.saasTag,
    assignee: rules.assignee,
    statuses: STATUS_OPTIONS.filter((status) => rules.statuses.includes(status)),
    humanAliases: [...rules.humanAliases],
  }
}

/** What would be sent: trimmed, statuses in a fixed order. */
function normalized(fields: RuleFields): RuleFields {
  return {
    saasTag: fields.saasTag.trim(),
    assignee: fields.assignee.trim(),
    statuses: STATUS_OPTIONS.filter((status) => fields.statuses.includes(status)),
    humanAliases: [...fields.humanAliases],
  }
}

function sameFields(a: RuleFields, b: RuleFields): boolean {
  return a.saasTag === b.saasTag
    && a.assignee === b.assignee
    && a.statuses.join() === b.statuses.join()
    && a.humanAliases.join('\n') === b.humanAliases.join('\n')
}

// The draft starts from the shared config once this page has read it (not from an older
// snapshot the sidebar loaded earlier), and is never replaced behind the user's back: a run /
// pause change swaps the shared snapshot but not the draft.
watch(snapshot, (current) => {
  if (current && !draft.value) draft.value = fieldsOf(current.config.rules)
})

const dirty = computed(() => {
  const current = snapshot.value
  return !!current && !!draft.value && !sameFields(normalized(draft.value), fieldsOf(current.config.rules))
})

const invalid = computed(() => {
  const fields = draft.value ? normalized(draft.value) : null
  if (!fields) return ''
  if (!fields.saasTag) return t('rules.invalid.tag')
  if (!fields.assignee) return t('rules.invalid.assignee')
  if (fields.statuses.length === 0) return t('rules.invalid.statuses')
  return ''
})

useUnsavedGuard(() => dirty.value, t('common.leave_unsaved'))

// Always read it again: a deploy writes a new revision, and saving against the sidebar's older
// snapshot would be refused with a 409. If the read fails, no draft is made (and the failure shows).
onMounted(() => {
  void store.load()
})

function toggleStatus(status: string, on: boolean) {
  if (!draft.value) return
  const rest = draft.value.statuses.filter((item) => item !== status)
  draft.value.statuses = on ? [...rest, status] : rest
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

async function save() {
  const current = snapshot.value
  if (!current || !draft.value || !dirty.value || invalid.value || saving.value) return
  const sent = normalized(draft.value)
  saving.value = true
  saveError.value = ''
  conflict.value = false
  try {
    // Replace only the four fields this page shows, on top of the latest saved
    // config — which may carry a run / pause change that is still being saved.
    const saved = await store.save((latest) => ({
      ...latest,
      rules: {
        ...latest.rules,
        saasTag: sent.saasTag,
        assignee: sent.assignee,
        statuses: sent.statuses,
        humanAliases: sent.humanAliases,
      },
    }))
    // Show what the server stored, unless the user has already moved on.
    if (draft.value && sameFields(normalized(draft.value), sent)) draft.value = fieldsOf(saved.config.rules)
    toast.show(t('rules.saved'))
  } catch (error) {
    if (error instanceof AdminApiHttpError && error.status === 409) conflict.value = true
    else saveError.value = t('rules.save_failed') + errorText(error)
  } finally {
    saving.value = false
  }
}

async function reload() {
  await store.load()
  if (loadError.value) {
    // Reloading failed: the draft is still the user's, so say so instead of pretending.
    saveError.value = t('rules.load_failed') + loadError.value
    return
  }
  const current = snapshot.value
  if (current) draft.value = fieldsOf(current.config.rules)
  conflict.value = false
  saveError.value = ''
}
</script>

<template>
  <section class="page" data-page="rules">
    <PageHeader
      :title="t('rules.title')"
      :description="t('rules.description')"
      :save-visible="!!draft"
      :dirty="dirty && !invalid"
      :saving="saving"
      @save="save"
    >
      <template #actions>
        <!-- The header only offers a save button that can really save, so a draft that cannot be saved says so here. -->
        <span v-if="dirty && invalid" class="dirty">{{ t('common.unsaved') }}</span>
      </template>
    </PageHeader>

    <div class="form">
      <Notice v-if="conflict" tone="error">
        {{ t('rules.conflict') }}
        <template #action>
          <button type="button" class="link-btn" @click="reload">{{ t('rules.reload') }}</button>
        </template>
      </Notice>
      <Notice v-if="saveError" tone="error">{{ saveError }}</Notice>

      <Notice v-if="!draft && loadError" tone="error">
        {{ t('rules.load_failed') }}{{ loadError }}
        <template #action>
          <button type="button" class="link-btn" @click="store.load()">{{ t('rules.retry') }}</button>
        </template>
      </Notice>
      <p v-else-if="!draft" class="help">{{ t('rules.loading') }}</p>

      <template v-if="draft">
        <h2>{{ t('rules.dispatch.title') }}</h2>
        <p class="help">{{ t('rules.dispatch.help') }}</p>
        <div class="field">
          <label for="rules-tag">{{ t('rules.tag.label') }}</label>
          <input id="rules-tag" v-model="draft.saasTag" class="input" data-field="tag" type="text" autocomplete="off" />
        </div>
        <div class="field">
          <label for="rules-assignee">{{ t('rules.assignee.label') }}</label>
          <input id="rules-assignee" v-model="draft.assignee" class="input" data-field="assignee" type="text" autocomplete="off" />
        </div>
        <div class="field">
          <span class="field-label" id="rules-statuses">{{ t('rules.statuses.label') }}</span>
          <div class="checks" role="group" aria-labelledby="rules-statuses">
            <label v-for="status in STATUS_OPTIONS" :key="status" class="check">
              <input
                type="checkbox"
                class="check-input"
                :data-status="status"
                :checked="draft.statuses.includes(status)"
                @change="toggleStatus(status, ($event.target as HTMLInputElement).checked)"
              />
              <span :class="['cb', { on: draft.statuses.includes(status) }]"><AppIcon name="check" :size="11" /></span>
              {{ status }}
            </label>
          </div>
        </div>
        <p v-if="invalid" class="invalid" role="status">{{ invalid }}</p>

        <div class="divider" />

        <h2>{{ t('rules.human.title') }}</h2>
        <p class="help">{{ t('rules.human.help') }}</p>
        <div class="field">
          <label for="rules-aliases">{{ t('rules.aliases.label') }}</label>
          <KeywordInput
            id="rules-aliases"
            v-model="draft.humanAliases"
            :placeholder="t('rules.aliases.placeholder')"
            :remove-label="t('rules.aliases.remove')"
          />
        </div>
      </template>
    </div>
  </section>
</template>

<style scoped>
.form > .notice { margin-bottom: 16px; }
.field-label { display: block; font-size: 12.5px; color: var(--text-2); margin-bottom: 6px; }
.checks { gap: 18px; }
.check { position: relative; display: inline-flex; align-items: center; gap: 7px; cursor: pointer; }
.check-input { position: absolute; opacity: 0; width: 16px; height: 16px; margin: 0; cursor: pointer; }
.check-input:focus-visible + .cb { outline: 2px solid var(--text-2); outline-offset: 1px; }
.cb { color: transparent; }
.cb.on { color: var(--on-strong); }
.invalid { margin: -6px 0 14px; color: var(--amber); font-size: 12.5px; }
</style>
