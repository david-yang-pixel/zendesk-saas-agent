<script setup lang="ts">
import { inject, onMounted, ref } from 'vue'
import AppIcon from '../components/AppIcon.vue'
import EmptyState from '../components/EmptyState.vue'
import { ADMIN_API_KEY } from '../api/client'
import type { AdminApiClient } from '../api/client'

const injectedApi = inject(ADMIN_API_KEY)
if (!injectedApi) throw new Error('Admin API client is not provided')
const api: AdminApiClient = injectedApi

interface SkillItem {
  name: string
  description: string
  path: string
  content: string
}

const skills = ref<SkillItem[]>([])
const selectedSkill = ref<SkillItem | null>(null)
const editingContent = ref('')
const loading = ref(false)
const saving = ref(false)
const noticeMessage = ref('')
const errorMessage = ref('')

async function loadSkills() {
  loading.value = true
  errorMessage.value = ''
  try {
    const list = await api.getSkills()
    skills.value = list || []
    if (skills.value.length > 0 && !selectedSkill.value) {
      selectSkill(skills.value[0])
    }
  } catch (err: any) {
    errorMessage.value = err.message || '读取技能列表失败'
  } finally {
    loading.value = false
  }
}

function selectSkill(skill: SkillItem) {
  selectedSkill.value = skill
  editingContent.value = skill.content
  noticeMessage.value = ''
}

async function saveCurrentSkill() {
  if (!selectedSkill.value) return
  saving.value = true
  noticeMessage.value = ''
  errorMessage.value = ''
  try {
    await api.saveSkill(selectedSkill.value.name, editingContent.value)
    selectedSkill.value.content = editingContent.value
    noticeMessage.value = `技能 ${selectedSkill.value.name} 已保存！Pi Agent 无需重启即可载入新知识。`
    setTimeout(() => {
      noticeMessage.value = ''
    }, 4000)
  } catch (err: any) {
    errorMessage.value = err.message || '保存技能失败'
  } finally {
    saving.value = false
  }
}

onMounted(() => {
  loadSkills()
})
</script>

<template>
  <div class="skills-workbench">
    <header class="skills-header">
      <div class="skills-header__copy">
        <h1>技能与 SOP 知识库中心</h1>
        <p>热维护 Pi Agent 排查规范、领域规则与排障 SOP，保存后立即生效。</p>
      </div>
      <div class="skills-header__actions">
        <span v-if="noticeMessage" class="skills-toast skills-toast--ok" role="status">{{ noticeMessage }}</span>
        <span v-if="errorMessage" class="skills-toast skills-toast--err" role="alert">{{ errorMessage }}</span>
        <button type="button" class="btn btn--primary btn-save" :disabled="saving || !selectedSkill" @click="saveCurrentSkill">
          <AppIcon name="check" :size="14" />
          <span>{{ saving ? '保存中…' : '保存并热生效' }}</span>
        </button>
      </div>
    </header>

    <div class="skills-split">
      <aside class="skills-rail">
        <div class="skills-rail__head">
          <span>技能目录</span>
          <span class="rail-count tabular">{{ skills.length }}</span>
        </div>
        <div class="skills-list">
          <button
            v-for="s in skills"
            :key="s.name"
            type="button"
            :class="['skill-row', { active: selectedSkill?.name === s.name }]"
            @click="selectSkill(s)"
          >
            <div class="skill-row__title">
              <AppIcon name="file-text" :size="14" />
              <span class="mono">{{ s.name }}</span>
            </div>
            <p class="skill-row__desc">{{ s.description }}</p>
          </button>
        </div>
      </aside>

      <main class="editor-pane">
        <div v-if="selectedSkill" class="editor-shell">
          <div class="editor-bar">
            <code class="mono">{{ selectedSkill.path || `${selectedSkill.name}/SKILL.md` }}</code>
            <span class="editor-meta mono tabular">Markdown · {{ editingContent.length }} chars</span>
          </div>
          <textarea
            v-model="editingContent"
            class="markdown-editor"
            spellcheck="false"
            placeholder="编写此技能的 Markdown SOP 指引…"
          />
        </div>
        <EmptyState
          v-else
          icon="file-text"
          title="选择左侧技能以查看和编辑"
          description="所有修改会直接同步至 Pi Agent 知识库目录。"
          class="editor-empty"
        />
      </main>
    </div>
  </div>
</template>

<style scoped>
.skills-workbench {
  display: flex;
  flex-direction: column;
  height: 100%;
  overflow: hidden;
  background: var(--bg-surface);
}

.skills-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 16px;
  padding: 14px 24px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-surface);
  flex-wrap: wrap;
}

.skills-header__copy h1 {
  margin: 0 0 2px;
  font-size: 16px;
  font-weight: 650;
  color: var(--ink-primary);
}

.skills-header__copy p {
  margin: 0;
  font-size: 12.5px;
  color: var(--ink-muted);
}

.skills-header__actions {
  display: flex;
  align-items: center;
  gap: 10px;
}

.skills-toast {
  font-size: 12.5px;
  font-weight: 500;
}

.skills-toast--ok {
  color: var(--status-success);
}

.skills-toast--err {
  color: var(--status-danger);
}

.skills-split {
  display: flex;
  flex: 1;
  min-height: 0;
  overflow: hidden;
}

.skills-rail {
  width: 300px;
  flex: 0 0 300px;
  display: flex;
  flex-direction: column;
  border-right: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
}

.skills-rail__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 14px;
  border-bottom: 1px solid var(--border-subtle);
  font-size: 12.5px;
  font-weight: 600;
  color: var(--ink-secondary);
}

.rail-count {
  padding: 1px 7px;
  border-radius: var(--radius-full);
  background: var(--bg-subtle);
  color: var(--ink-secondary);
  font-size: 11px;
}

.skills-list {
  flex: 1;
  overflow-y: auto;
}

.skill-row {
  width: 100%;
  text-align: left;
  padding: 12px 14px;
  border: none;
  border-bottom: 1px solid var(--border-subtle);
  border-left: 3px solid transparent;
  background: transparent;
  transition: background-color 0.12s ease;
}

.skill-row:hover {
  background: var(--bg-hover);
}

.skill-row.active {
  background: var(--bg-surface);
  border-left-color: var(--accent);
}

.skill-row__title {
  display: flex;
  align-items: center;
  gap: 7px;
  font-size: 13px;
  font-weight: 600;
  color: var(--ink-primary);
  margin-bottom: 4px;
}

.skill-row.active .skill-row__title {
  color: var(--accent);
}

.skill-row__desc {
  margin: 0;
  font-size: 12px;
  line-height: 1.45;
  color: var(--ink-muted);
  display: -webkit-box;
  -webkit-line-clamp: 2;
  -webkit-box-orient: vertical;
  overflow: hidden;
}

.editor-pane {
  flex: 1;
  min-width: 0;
  display: flex;
  flex-direction: column;
  background: var(--bg-surface);
}

.editor-shell {
  display: flex;
  flex-direction: column;
  height: 100%;
}

.editor-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 18px;
  border-bottom: 1px solid var(--border-subtle);
  background: var(--bg-canvas);
  font-size: 12px;
  color: var(--ink-secondary);
}

.editor-meta {
  color: var(--ink-muted);
  font-size: 11.5px;
}

.markdown-editor {
  flex: 1;
  width: 100%;
  border: none;
  outline: none;
  padding: 18px 22px;
  background: var(--bg-surface);
  color: var(--ink-primary);
  font-family: var(--font-mono);
  font-size: 13px;
  line-height: 1.65;
  resize: none;
  tab-size: 2;
}

.editor-empty {
  height: 100%;
}

@media (max-width: 820px) {
  .skills-split {
    flex-direction: column;
  }

  .skills-rail {
    width: 100%;
    flex: 0 0 200px;
    border-right: none;
    border-bottom: 1px solid var(--border-subtle);
  }
}
</style>
