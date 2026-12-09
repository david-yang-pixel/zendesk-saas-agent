import { flushPromises, mount } from '@vue/test-utils'
import type { VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { RouterView, createMemoryHistory, createRouter } from 'vue-router'
import { AdminApiHttpError, ADMIN_API_KEY, type AdminApiClient } from '../api/client'
import { resetAdminConfigStore, useAdminConfig } from '../composables/useAdminConfig'
import { useI18n } from '../composables/useI18n'
import { fakeApi } from '../test/fake-api'
import type { AdminConfig, AdminConfigSnapshot } from '../types'
import RulesPage from './RulesPage.vue'

const mounted: VueWrapper[] = []

// Deliberately not the defaults, so a page that rebuilt the config from scratch would be caught.
function loadedSnapshot(): AdminConfigSnapshot {
  return {
    revision: 'rev-1',
    createdAt: '2026-01-01T00:00:00Z',
    actor: 'alice',
    config: {
      desiredState: 'paused',
      rootModel: { provider: 'azure', baseUrl: 'https://m.example.com', model: 'gpt-x', credentialRef: 'ref-1' },
      subagentSlots: [
        { slotId: 's1', provider: 'openai', baseUrl: 'https://s.example.com', model: 'small', credentialRef: 'ref-2', enabled: true, maxParallel: 2, contextWindowTokens: 64_000, maxToolRounds: 8 },
      ],
      rules: {
        saasTag: 'dify_saas',
        assignee: '36017482915737',
        statuses: ['new', 'open'],
        humanAliases: ['人工', '真人'],
        replyEnabled: true,
        footerLocale: 'zh',
        footers: { zh: '祝好', en: 'Best' },
      },
      enabledSkills: ['dify-saas-support'],
      enabledTools: ['search_docs'],
      contextWindowTokens: 200_000,
      softCompactionPercent: 55,
      hardCheckpointPercent: 75,
      maxToolRounds: 30,
    },
  }
}

function apiWith(overrides: Partial<AdminApiClient> = {}) {
  const saveConfig = vi.fn(async ({ expectedRevision, config }: { expectedRevision: string; config: AdminConfig }) => ({
    ...loadedSnapshot(),
    revision: `${expectedRevision}+`,
    config,
  }))
  return fakeApi({ getConfig: vi.fn(async () => loadedSnapshot()), saveConfig, ...overrides })
}

async function mountPage(api: AdminApiClient) {
  const router = createRouter({ history: createMemoryHistory(), routes: [{ path: '/', component: RulesPage }] })
  router.push('/')
  await router.isReady()
  const wrapper = mount(defineComponent({ render: () => h(RouterView) }), { global: { plugins: [router], provide: { [ADMIN_API_KEY as symbol]: api } } })
  mounted.push(wrapper)
  await flushPromises()
  return wrapper
}

const saveButton = (w: VueWrapper) => w.get('button.btn.primary')
const tagInput = (w: VueWrapper) => w.get<HTMLInputElement>('[data-field="tag"]')
const assigneeInput = (w: VueWrapper) => w.get<HTMLInputElement>('[data-field="assignee"]')
const statusBox = (w: VueWrapper, status: string) => w.get<HTMLInputElement>(`[data-status="${status}"]`)

async function addKeyword(w: VueWrapper, word: string) {
  const input = w.get('.chips input')
  await input.setValue(word)
  await input.trigger('keydown', { key: 'Enter' })
}

beforeEach(() => {
  resetAdminConfigStore()
  useI18n().setLocale('zh-CN')
})

afterEach(() => {
  vi.restoreAllMocks()
  mounted.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('RulesPage', () => {
  it('shows the four rule fields from the shared config and a disabled save button', async () => {
    const wrapper = await mountPage(apiWith())
    expect(tagInput(wrapper).element.value).toBe('dify_saas')
    expect(assigneeInput(wrapper).element.value).toBe('36017482915737')
    expect(statusBox(wrapper, 'new').element.checked).toBe(true)
    expect(statusBox(wrapper, 'open').element.checked).toBe(true)
    expect(wrapper.findAll('.chip').map((chip) => chip.text())).toEqual(['人工', '真人'])
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
    expect(wrapper.text()).not.toContain('有修改未保存')
  })

  it('says only what the ingress service really checks', async () => {
    const wrapper = await mountPage(apiWith())
    expect(wrapper.text()).toContain('工单没有指派给具体的人，并且同时满足下面三项时，才会交给 Agent。')
    expect(wrapper.text()).toContain('客户的整条消息就是其中一个词时（不计标点和大小写）转给人工。系统内置的关键词始终生效，不在这里显示。')
  })

  it('saves the stored config with only the four rule fields replaced', async () => {
    const api = apiWith()
    const wrapper = await mountPage(api)

    await tagInput(wrapper).setValue('  new_tag ')
    await assigneeInput(wrapper).setValue('999')
    await statusBox(wrapper, 'open').setValue(false)
    await addKeyword(wrapper, 'live agent')
    expect(wrapper.text()).toContain('有修改未保存')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    const expected = loadedSnapshot().config
    expected.rules.saasTag = 'new_tag'
    expected.rules.assignee = '999'
    expected.rules.statuses = ['new']
    expected.rules.humanAliases = ['人工', '真人', 'live agent']
    expect(api.saveConfig).toHaveBeenCalledTimes(1)
    expect(api.saveConfig).toHaveBeenCalledWith({ expectedRevision: 'rev-1', config: expected })
    // the non-rule fields are the loaded ones, untouched
    const sent = vi.mocked(api.saveConfig).mock.calls[0]![0].config
    const loaded = loadedSnapshot().config
    expect(sent.rules.replyEnabled).toBe(loaded.rules.replyEnabled)
    expect(sent.rules.footers).toEqual(loaded.rules.footers)
    expect(sent.rules.footerLocale).toBe(loaded.rules.footerLocale)
    expect(sent.desiredState).toBe(loaded.desiredState)
    expect(sent.rootModel).toEqual(loaded.rootModel)
    expect(sent.subagentSlots).toEqual(loaded.subagentSlots)
  })

  it('goes back to clean after a successful save and adopts the returned revision', async () => {
    const api = apiWith()
    const wrapper = await mountPage(api)
    await tagInput(wrapper).setValue('other')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
    expect(wrapper.text()).not.toContain('有修改未保存')
    expect(useAdminConfig(api).snapshot.value?.revision).toBe('rev-1+')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('keeps the page dirty again when it is edited back to the saved value', async () => {
    const wrapper = await mountPage(apiWith())
    await tagInput(wrapper).setValue('other')
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined()
    await tagInput(wrapper).setValue('dify_saas')
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('disables saving and says why when neither status is ticked', async () => {
    const api = apiWith()
    const wrapper = await mountPage(api)
    await statusBox(wrapper, 'new').setValue(false)
    await statusBox(wrapper, 'open').setValue(false)

    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain('至少选择一个工单状态。')
    // the page is still unsaved, and says so
    expect(wrapper.text()).toContain('有修改未保存')
    await saveButton(wrapper).trigger('click')
    expect(api.saveConfig).not.toHaveBeenCalled()

    await statusBox(wrapper, 'open').setValue(true)
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).not.toContain('至少选择一个工单状态。')
  })

  it.each([
    ['tag', '工单标签不能为空。'],
    ['assignee', 'Zendesk 组 ID 不能为空。'],
  ])('does not allow saving an empty %s', async (field, reason) => {
    const wrapper = await mountPage(apiWith())
    await wrapper.get(`[data-field="${field}"]`).setValue('   ')
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
    expect(wrapper.text()).toContain(reason)
  })

  it('shows a rejected save in a red notice and keeps what was typed', async () => {
    const api = apiWith({ saveConfig: vi.fn(async () => { throw new AdminApiHttpError(422, '/config', 'tag is invalid') }) })
    const wrapper = await mountPage(api)
    await tagInput(wrapper).setValue('typed')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('tag is invalid')
    expect(tagInput(wrapper).element.value).toBe('typed')
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined()
  })

  it('on a 409 shows the conflict notice, and 重新加载 restores the server values', async () => {
    const api = apiWith({ saveConfig: vi.fn(async () => { throw new AdminApiHttpError(409, '/config', 'stale') }) })
    const wrapper = await mountPage(api)
    await tagInput(wrapper).setValue('mine')
    await addKeyword(wrapper, 'mine too')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(wrapper.get('[role="alert"]').text()).toContain('规则已被其他人修改，请重新加载后再改。')
    expect(tagInput(wrapper).element.value).toBe('mine')

    const newer = loadedSnapshot()
    newer.revision = 'rev-9'
    newer.config.rules.saasTag = 'server_tag'
    newer.config.rules.humanAliases = ['客服']
    vi.mocked(api.getConfig).mockResolvedValue(newer)
    await wrapper.get('[role="alert"] button').trigger('click')
    await flushPromises()

    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
    expect(tagInput(wrapper).element.value).toBe('server_tag')
    expect(wrapper.findAll('.chip').map((chip) => chip.text())).toEqual(['客服'])
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('keeps the conflict notice and says why when reloading fails', async () => {
    const api = apiWith({ saveConfig: vi.fn(async () => { throw new AdminApiHttpError(409, '/config', 'stale') }) })
    const wrapper = await mountPage(api)
    await tagInput(wrapper).setValue('mine')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    vi.mocked(api.getConfig).mockRejectedValue(new Error('network down'))
    await wrapper.get('[role="alert"] button').trigger('click')
    await flushPromises()

    const notices = wrapper.findAll('[role="alert"]').map((notice) => notice.text()).join(' | ')
    expect(notices).toContain('规则已被其他人修改，请重新加载后再改。')
    expect(notices).toContain('network down')
    expect(tagInput(wrapper).element.value).toBe('mine')
  })

  it('uses the revision from a run / pause change made after the draft was started, and keeps that state', async () => {
    const api = apiWith()
    const wrapper = await mountPage(api)

    await tagInput(wrapper).setValue('draft_tag')
    await useAdminConfig(api).setDesiredState('running')
    await flushPromises()

    // the toggle saved the last saved rules, not the draft, and left the draft alone
    expect(api.saveConfig).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.saveConfig).mock.calls[0]![0].config.rules.saasTag).toBe('dify_saas')
    expect(tagInput(wrapper).element.value).toBe('draft_tag')
    expect(wrapper.text()).toContain('有修改未保存')

    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(api.saveConfig).toHaveBeenCalledTimes(2)
    const second = vi.mocked(api.saveConfig).mock.calls[1]![0]
    expect(second.expectedRevision).toBe('rev-1+')
    expect(second.config.rules.saasTag).toBe('draft_tag')
    expect(second.config.desiredState).toBe('running')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('a save clicked while a run / pause change is still in flight keeps that change', async () => {
    let releaseToggle!: () => void
    const toggleHeld = new Promise<void>((resolve) => { releaseToggle = resolve })
    const saveConfig = vi.fn(async ({ expectedRevision, config }: { expectedRevision: string; config: AdminConfig }) => {
      if (saveConfig.mock.calls.length === 1) await toggleHeld
      return { ...loadedSnapshot(), revision: `${expectedRevision}+`, config }
    })
    const api = apiWith({ saveConfig })
    const wrapper = await mountPage(api)

    await tagInput(wrapper).setValue('draft_tag')
    const toggle = useAdminConfig(api).setDesiredState('running')
    await saveButton(wrapper).trigger('click')
    releaseToggle()
    await toggle
    await flushPromises()

    expect(saveConfig).toHaveBeenCalledTimes(2)
    const second = saveConfig.mock.calls[1]![0]
    expect(second.expectedRevision).toBe('rev-1+')
    expect(second.config.desiredState).toBe('running')
    expect(second.config.rules.saasTag).toBe('draft_tag')
  })

  it('shows a failed load with a retry that loads again', async () => {
    const getConfig = vi.fn()
      .mockRejectedValueOnce(new Error('cannot reach server'))
      .mockResolvedValue(loadedSnapshot())
    const wrapper = await mountPage(apiWith({ getConfig }))

    expect(wrapper.get('[role="alert"]').text()).toContain('cannot reach server')
    expect(wrapper.find('[data-field="tag"]').exists()).toBe(false)
    expect(wrapper.find('button.btn.primary').exists()).toBe(false)

    await wrapper.get('[role="alert"] button').trigger('click')
    await flushPromises()
    expect(tagInput(wrapper).element.value).toBe('dify_saas')
    expect(wrapper.find('[role="alert"]').exists()).toBe(false)
  })

  it('reads the config again on mount even when the store already has one, so the first save does not 409', async () => {
    // The sidebar loaded this a while ago; a deploy has written a newer revision since.
    const older = loadedSnapshot()
    older.revision = 'rev-0'
    older.config.rules.saasTag = 'older_tag'
    await useAdminConfig(fakeApi({ getConfig: vi.fn(async () => older) })).load()

    const api = apiWith()
    const wrapper = await mountPage(api)
    expect(api.getConfig).toHaveBeenCalledTimes(1)
    expect(tagInput(wrapper).element.value).toBe('dify_saas')

    await tagInput(wrapper).setValue('edited')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect(api.saveConfig).toHaveBeenCalledTimes(1)
    expect(vi.mocked(api.saveConfig).mock.calls[0]![0].expectedRevision).toBe('rev-1')
  })

  it('when that re-read fails it shows the failure instead of the older rules', async () => {
    const older = loadedSnapshot()
    older.config.rules.saasTag = 'older_tag'
    await useAdminConfig(fakeApi({ getConfig: vi.fn(async () => older) })).load()

    const wrapper = await mountPage(apiWith({ getConfig: vi.fn(async () => { throw new Error('cannot reach server') }) }))
    expect(wrapper.get('[role="alert"]').text()).toContain('cannot reach server')
    expect(wrapper.find('[data-field="tag"]').exists()).toBe(false)
  })

  it('warns before the tab closes only while there are unsaved edits', async () => {
    const wrapper = await mountPage(apiWith())
    const clean = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(clean)
    expect(clean.defaultPrevented).toBe(false)

    await tagInput(wrapper).setValue('edited')
    const dirty = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirty)
    expect(dirty.defaultPrevented).toBe(true)
  })
})
