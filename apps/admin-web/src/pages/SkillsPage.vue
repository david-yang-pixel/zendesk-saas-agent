<script setup lang="ts">
import { computed, inject, onMounted, reactive, ref } from 'vue'
import { ADMIN_API_KEY, AdminApiHttpError, createAdminApiClient } from '../api/client'
import type { SkillItem } from '../api/contracts'
import AppIcon from '../components/AppIcon.vue'
import ConfirmDialog from '../components/ConfirmDialog.vue'
import EmptyState from '../components/EmptyState.vue'
import Notice from '../components/Notice.vue'
import PageHeader from '../components/PageHeader.vue'
import { useI18n } from '../composables/useI18n'
import { useToast } from '../composables/useToast'
import { useUnsavedGuard } from '../composables/useUnsavedGuard'

type Problem =
  | { id: string; kind: 'message'; message: string }
  | { id: string; kind: 'conflict'; reloadFailed: boolean }

const { t } = useI18n()
const toast = useToast()
const api = inject(ADMIN_API_KEY, createAdminApiClient())

const skills = ref<SkillItem[]>([])
const selectedId = ref<string | null>(null)
// Unsaved text per skill id. A skill is only here while it differs from what was loaded.
const drafts = reactive<Record<string, string>>({})
const loading = ref(true)
const loadFailed = ref(false)
const saving = ref(false)
const reloading = ref(false)
const restoreOpen = ref(false)
const restoring = ref(false)
const problem = ref<Problem | null>(null)
const gutter = ref<HTMLElement | null>(null)

const selected = computed(() => skills.value.find((item) => item.id === selectedId.value) ?? null)
const text = computed(() => (selected.value ? (drafts[selected.value.id] ?? selected.value.content) : ''))
const lineCount = computed(() => text.value.split('\n').length)
const dirty = computed(() => (selected.value ? isDirty(selected.value) : false))
const anyDirty = computed(() => skills.value.some(isDirty))
const shownProblem = computed(() => (problem.value && problem.value.id === selectedId.value ? problem.value : null))

function isDirty(item: SkillItem): boolean {
  const draft = drafts[item.id]
  return draft !== undefined && draft !== item.content
}

function replaceItem(updated: SkillItem) {
  skills.value = skills.value.map((item) => (item.id === updated.id ? updated : item))
}

// Only the backend's own reasons are shown; they are written in Chinese for this page.
function failure(id: string, error: unknown, fallbackKey: string): Problem {
  const usable = error instanceof AdminApiHttpError && [400, 404, 503].includes(error.status) && error.message
  return { id, kind: 'message', message: usable ? error.message : t(fallbackKey) }
}

async function load() {
  loading.value = true
  loadFailed.value = false
  try {
    skills.value = await api.getSkills()
    selectedId.value = skills.value[0]?.id ?? null
  } catch {
    loadFailed.value = true
  } finally {
    loading.value = false
  }
}

function onInput(event: Event) {
  const item = selected.value
  if (!item) return
  const value = (event.target as HTMLTextAreaElement).value
  if (value === item.content) delete drafts[item.id]
  else drafts[item.id] = value
}

function syncGutter(event: Event) {
  if (gutter.value) gutter.value.scrollTop = (event.target as HTMLTextAreaElement).scrollTop
}

async function save() {
  const item = selected.value
  if (!item || saving.value || !isDirty(item)) return
  const sent = drafts[item.id]!
  saving.value = true
  problem.value = null
  try {
    const updated = await api.saveSkill(item.id, sent, item.revision)
    replaceItem(updated)
    // text typed while the request ran is not part of what was saved
    if (drafts[item.id] === sent) delete drafts[item.id]
    toast.show(t('skills.saved'))
  } catch (error) {
    problem.value =
      error instanceof AdminApiHttpError && error.status === 409
        ? { id: item.id, kind: 'conflict', reloadFailed: false }
        : failure(item.id, error, 'skills.save_failed')
  } finally {
    saving.value = false
  }
}

// Reloads this one skill; every other skill keeps its draft and the revision it was loaded at.
async function reload() {
  const item = selected.value
  if (!item || reloading.value) return
  reloading.value = true
  try {
    const fresh = (await api.getSkills()).find((candidate) => candidate.id === item.id)
    delete drafts[item.id]
    problem.value = null
    if (fresh) {
      replaceItem(fresh)
    } else {
      skills.value = skills.value.filter((candidate) => candidate.id !== item.id)
      selectedId.value = skills.value[0]?.id ?? null
    }
  } catch {
    problem.value = { id: item.id, kind: 'conflict', reloadFailed: true }
  } finally {
    reloading.value = false
  }
}

async function restore() {
  const item = selected.value
  if (!item || restoring.value) return
  restoring.value = true
  try {
    replaceItem(await api.restoreSkill(item.id))
    // the draft was written against the version that was just removed
    delete drafts[item.id]
    problem.value = null
    toast.show(t('skills.restored'))
  } catch (error) {
    problem.value = failure(item.id, error, 'skills.restore_failed')
  } finally {
    restoring.value = false
    restoreOpen.value = false
  }
}

useUnsavedGuard(() => anyDirty.value, t('common.leave_unsaved'))
onMounted(load)
</script>

<template>
  <section data-page="skills" class="skills-page">
    <PageHeader
      :title="t('shell.nav.skills')"
      :description="t('skills.description')"
      :save-visible="!!selected"
      :dirty="dirty"
      :saving="saving"
      @save="save"
    />

    <div v-if="loading" class="skills-state" aria-busy="true">
      <span class="muted">{{ t('skills.loading') }}</span>
    </div>

    <div v-else-if="loadFailed" class="skills-state">
      <Notice tone="error">
        {{ t('skills.load_failed') }}
        <template #action>
          <button type="button" class="link-btn" data-retry @click="load">{{ t('skills.retry') }}</button>
        </template>
      </Notice>
    </div>

    <EmptyState v-else-if="!selected" icon="book" :title="t('skills.empty')" />

    <div v-else class="split bordered">
      <ul class="sklist" :aria-label="t('skills.list_label')">
        <li v-for="item in skills" :key="item.id">
          <button
            type="button"
            :class="['sk', { on: item.id === selected.id }]"
            :data-skill="item.id"
            :aria-current="item.id === selected.id ? 'true' : undefined"
            @click="selectedId = item.id"
          >
            <span class="sk-n">
              <AppIcon name="file" :size="14" />
              <span class="sk-name">{{ item.name }}</span>
              <span v-if="item.edited" class="sk-edited">{{ t('skills.edited') }}</span>
              <span v-if="isDirty(item)" class="dotm" data-dirty :title="t('common.unsaved')" />
            </span>
            <span class="sk-d">{{ item.description }}</span>
          </button>
        </li>
      </ul>

      <div class="editor">
        <div class="ed-h">
          <span class="mono">{{ selected.id }} / SKILL.md</span>
          <span class="ed-r">
            <span class="muted">{{ lineCount }} {{ t('skills.lines') }}</span>
            <button v-if="selected.edited" type="button" class="btn" data-restore @click="restoreOpen = true">
              {{ t('skills.restore') }}
            </button>
          </span>
        </div>

        <div v-if="shownProblem || (selected.edited && selected.repo_changed_since_edit)" class="ed-notices">
          <Notice v-if="shownProblem?.kind === 'message'" tone="error">{{ shownProblem.message }}</Notice>
          <Notice v-else-if="shownProblem?.kind === 'conflict'" tone="error">
            {{ t('skills.conflict') }}
            <template v-if="shownProblem.reloadFailed"> {{ t('skills.reload_failed') }}</template>
            <template #action>
              <button type="button" class="link-btn" data-reload :disabled="reloading" @click="reload">
                {{ t('skills.reload') }}
              </button>
            </template>
          </Notice>
          <Notice v-if="selected.edited && selected.repo_changed_since_edit" tone="warn">
            {{ t('skills.repo_changed') }}
          </Notice>
        </div>

        <div :key="selected.id" class="ed-wrap">
          <div ref="gutter" class="gutter" data-gutter aria-hidden="true">
            <div v-for="n in lineCount" :key="n">{{ n }}</div>
          </div>
          <textarea
            class="ed-text"
            :value="text"
            :aria-label="t('skills.editor_label')"
            wrap="off"
            spellcheck="false"
            autocomplete="off"
            @input="onInput"
            @scroll="syncGutter"
          />
        </div>
      </div>
    </div>

    <ConfirmDialog
      :open="restoreOpen"
      :title="t('skills.restore_title')"
      :message="t('skills.restore_message')"
      :confirm-label="t('skills.restore_confirm')"
      :busy="restoring"
      @confirm="restore"
      @cancel="restoreOpen = false"
    />
  </section>
</template>

<style scoped>
.skills-page { flex: 1; min-width: 0; display: flex; flex-direction: column; height: 100%; min-height: 0; overflow: hidden; }
.skills-state { padding: 24px 28px; }
.split { min-height: 0; }

.sklist { overflow-y: auto; }
.sk { display: block; width: 100%; text-align: left; }
.sk-d { display: block; }
.sk-name { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.sk-edited { flex: none; font-family: var(--font); font-size: 11.5px; color: var(--muted); }
.dotm { flex: none; }

.ed-h { align-items: center; min-height: 51px; }
.ed-r { display: flex; align-items: center; gap: 12px; }
.ed-notices { display: flex; flex-direction: column; gap: 8px; padding: 10px 16px 0; }

/* One 21px line (12px × 1.75) in both columns keeps each number level with its line. */
.ed-wrap { flex: 1; min-height: 0; display: flex; overflow: hidden; }
.gutter,
.ed-text {
  font-family: var(--mono);
  font-size: 12px;
  line-height: 21px;
  padding-top: 10px;
}
/* Extra bottom padding lets the numbers follow the text down past the textarea's horizontal scrollbar. */
.gutter {
  width: 52px;
  flex: none;
  overflow: hidden;
  padding-right: 14px;
  padding-bottom: 30px;
  text-align: right;
  color: var(--faint);
  user-select: none;
}
.ed-text {
  flex: 1;
  min-width: 0;
  resize: none;
  border: 0;
  outline: 0;
  background: transparent;
  color: var(--code-text);
  white-space: pre;
  overflow: auto;
  padding-bottom: 10px;
  padding-right: 16px;
}
</style>
