import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { defineComponent, h } from 'vue'
import { RouterView, createMemoryHistory, createRouter } from 'vue-router'
import { ADMIN_API_KEY, AdminApiHttpError, type AdminApiClient } from '../api/client'
import type { SkillItem } from '../api/contracts'
import { useToast } from '../composables/useToast'
import { fakeApi } from '../test/fake-api'
import SkillsPage from './SkillsPage.vue'

function skill(id: string, patch: Partial<SkillItem> = {}): SkillItem {
  return {
    id,
    name: id,
    description: `${id} description`,
    content: `---\nname: ${id}\ndescription: ${id} description\n---\nbody of ${id}`,
    revision: 'rev-a',
    edited: false,
    repo_changed_since_edit: false,
    ...patch,
  }
}

const mounted: VueWrapper[] = []

async function mountPage(api: AdminApiClient) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [
      { path: '/skills', component: SkillsPage },
      { path: '/tools', component: { render: () => h('div', 'tools') } },
    ],
  })
  router.push('/skills')
  await router.isReady()
  const wrapper = mount(
    defineComponent({ render: () => h(RouterView) }),
    { global: { plugins: [router], provide: { [ADMIN_API_KEY as symbol]: api } }, attachTo: document.body },
  )
  mounted.push(wrapper)
  await flushPromises()
  return { wrapper, router }
}

const listButton = (wrapper: VueWrapper, id: string) => wrapper.get(`[data-skill="${id}"]`)
const textarea = (wrapper: VueWrapper) => wrapper.get('textarea')
const saveButton = (wrapper: VueWrapper) => wrapper.get('.ph .btn.primary')
const dialog = () => document.body.querySelector('[role="dialog"]')

async function select(wrapper: VueWrapper, id: string) {
  await listButton(wrapper, id).trigger('click')
}

async function type(wrapper: VueWrapper, text: string) {
  await textarea(wrapper).setValue(text)
}

beforeEach(() => {
  const { toasts, dismiss } = useToast()
  toasts.value.forEach((toast) => dismiss(toast.id))
})

afterEach(() => {
  vi.restoreAllMocks()
  mounted.splice(0).forEach((wrapper) => wrapper.unmount())
  document.body.innerHTML = ''
})

describe('SkillsPage', () => {
  it('lists the skills with their names and descriptions and opens the first one', async () => {
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework'), skill('dify-saas-support')]) }))

    expect(wrapper.text()).toContain('保存后，新开始的处理会用新内容。')
    expect(listButton(wrapper, 'core-casework').text()).toContain('core-casework description')
    expect(listButton(wrapper, 'dify-saas-support').text()).toContain('dify-saas-support')
    expect(textarea(wrapper).element.value).toContain('body of core-casework')
    expect(wrapper.text()).toContain('core-casework / SKILL.md')
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
    expect(wrapper.find('.ph .dirty').exists()).toBe(false)
  })

  it('keeps each skill\'s draft when switching and marks the edited one with an amber dot', async () => {
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework'), skill('dify-saas-support')]) }))

    await type(wrapper, 'draft for core')
    expect(listButton(wrapper, 'core-casework').find('[data-dirty]').exists()).toBe(true)
    expect(listButton(wrapper, 'dify-saas-support').find('[data-dirty]').exists()).toBe(false)

    await select(wrapper, 'dify-saas-support')
    // the header reports on the selected skill only
    expect(textarea(wrapper).element.value).toContain('body of dify-saas-support')
    expect(wrapper.find('.ph .dirty').exists()).toBe(false)
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
    expect(listButton(wrapper, 'core-casework').find('[data-dirty]').exists()).toBe(true)

    await type(wrapper, 'draft for dify')
    await select(wrapper, 'core-casework')
    expect(textarea(wrapper).element.value).toBe('draft for core')
    expect(wrapper.find('.ph .dirty').text()).toBe('有修改未保存')
    await select(wrapper, 'dify-saas-support')
    expect(textarea(wrapper).element.value).toBe('draft for dify')
  })

  it('drops the dot again when the draft is edited back to the saved content', async () => {
    const original = skill('core-casework')
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [original]) }))

    await type(wrapper, 'changed')
    expect(listButton(wrapper, 'core-casework').find('[data-dirty]').exists()).toBe(true)
    await type(wrapper, original.content)
    expect(listButton(wrapper, 'core-casework').find('[data-dirty]').exists()).toBe(false)
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
  })

  it('saves the draft with the revision it was loaded at, then shows the returned skill', async () => {
    const saveSkill = vi.fn(async (id: string, content: string) =>
      skill(id, { content, revision: 'rev-b', edited: true }),
    )
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework')]), saveSkill }))

    await type(wrapper, '---\nname: core-casework\ndescription: x\n---\nnew')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(saveSkill).toHaveBeenCalledWith('core-casework', '---\nname: core-casework\ndescription: x\n---\nnew', 'rev-a')
    expect(useToast().toasts.value.map((toast) => toast.message)).toEqual(['已保存'])
    expect(listButton(wrapper, 'core-casework').find('[data-dirty]').exists()).toBe(false)
    expect(listButton(wrapper, 'core-casework').text()).toContain('已修改')
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()

    // the next save is based on the revision the server returned
    await type(wrapper, 'again')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect(saveSkill).toHaveBeenLastCalledWith('core-casework', 'again', 'rev-b')
  })

  it('does not save twice while a save is in flight', async () => {
    let finish: (item: SkillItem) => void = () => undefined
    const saveSkill = vi.fn(() => new Promise<SkillItem>((resolve) => { finish = resolve }))
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework')]), saveSkill }))

    await type(wrapper, 'x')
    await saveButton(wrapper).trigger('click')
    await saveButton(wrapper).trigger('click')
    expect(saveSkill).toHaveBeenCalledTimes(1)
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()

    finish(skill('core-casework', { content: 'x', revision: 'rev-b', edited: true }))
    await flushPromises()
  })

  it('keeps what was typed while the save was in flight', async () => {
    let finish: (item: SkillItem) => void = () => undefined
    const saveSkill = vi.fn(() => new Promise<SkillItem>((resolve) => { finish = resolve }))
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework')]), saveSkill }))

    await type(wrapper, 'sent')
    await saveButton(wrapper).trigger('click')
    await type(wrapper, 'sent and more')
    finish(skill('core-casework', { content: 'sent', revision: 'rev-b', edited: true }))
    await flushPromises()

    expect(textarea(wrapper).element.value).toBe('sent and more')
    expect(listButton(wrapper, 'core-casework').find('[data-dirty]').exists()).toBe(true)
  })

  it('shows 已修改 and the restore button only for an edited skill; confirming restores it', async () => {
    const edited = skill('dify-saas-support', { content: 'edited in the console', revision: 'rev-e', edited: true })
    const restoreSkill = vi.fn(async (id: string) => skill(id, { content: 'repo version', revision: 'rev-r' }))
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework'), edited]), restoreSkill }))

    expect(listButton(wrapper, 'core-casework').text()).not.toContain('已修改')
    expect(wrapper.find('[data-restore]').exists()).toBe(false)

    await select(wrapper, 'dify-saas-support')
    expect(listButton(wrapper, 'dify-saas-support').text()).toContain('已修改')
    expect(textarea(wrapper).element.value).toBe('edited in the console')
    await wrapper.get('[data-restore]').trigger('click')
    expect(dialog()?.textContent).toContain('恢复后，后台的修改会删除，Agent 改用代码仓库里的版本。')
    expect(restoreSkill).not.toHaveBeenCalled()

    document.body.querySelector<HTMLButtonElement>('[data-confirm]')!.click()
    await flushPromises()

    expect(restoreSkill).toHaveBeenCalledWith('dify-saas-support')
    expect(textarea(wrapper).element.value).toBe('repo version')
    expect(listButton(wrapper, 'dify-saas-support').text()).not.toContain('已修改')
    expect(wrapper.find('[data-restore]').exists()).toBe(false)
    expect(dialog()).toBeNull()
    expect(useToast().toasts.value.map((toast) => toast.message)).toEqual(['已恢复为代码里的版本'])
  })

  it('cancelling the restore changes nothing', async () => {
    const restoreSkill = vi.fn()
    const { wrapper } = await mountPage(fakeApi({
      getSkills: vi.fn(async () => [skill('core-casework', { edited: true })]),
      restoreSkill,
    }))

    await wrapper.get('[data-restore]').trigger('click')
    document.body.querySelector<HTMLButtonElement>('[data-cancel]')!.click()
    await flushPromises()

    expect(dialog()).toBeNull()
    expect(restoreSkill).not.toHaveBeenCalled()
    expect(wrapper.find('[data-restore]').exists()).toBe(true)
  })

  it('keeps the confirm dialog open until the restore finishes', async () => {
    let finish: (item: SkillItem) => void = () => undefined
    const restoreSkill = vi.fn(() => new Promise<SkillItem>((resolve) => { finish = resolve }))
    const { wrapper } = await mountPage(fakeApi({
      getSkills: vi.fn(async () => [skill('core-casework', { edited: true })]),
      restoreSkill,
    }))

    await wrapper.get('[data-restore]').trigger('click')
    document.body.querySelector<HTMLButtonElement>('[data-confirm]')!.click()
    await flushPromises()
    expect(dialog()).not.toBeNull()

    // Cancel is ignored while the request runs
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(dialog()).not.toBeNull()

    finish(skill('core-casework'))
    await flushPromises()
    expect(dialog()).toBeNull()
  })

  it('shows why a restore failed and keeps the draft', async () => {
    const restoreSkill = vi.fn(async () => {
      throw new AdminApiHttpError(503, '/api/skills/core-casework/edit', '技能修改目录不可写，请检查部署')
    })
    const { wrapper } = await mountPage(fakeApi({
      getSkills: vi.fn(async () => [skill('core-casework', { edited: true })]),
      restoreSkill,
    }))

    await type(wrapper, 'my draft')
    await wrapper.get('[data-restore]').trigger('click')
    document.body.querySelector<HTMLButtonElement>('[data-confirm]')!.click()
    await flushPromises()

    expect(dialog()).toBeNull()
    expect(wrapper.get('.notice--error').text()).toContain('技能修改目录不可写，请检查部署')
    expect(textarea(wrapper).element.value).toBe('my draft')
  })

  it('shows an amber notice when the repo version changed after the edit', async () => {
    const { wrapper } = await mountPage(fakeApi({
      getSkills: vi.fn(async () => [
        skill('core-casework', { edited: true, repo_changed_since_edit: true }),
        skill('dify-saas-support'),
      ]),
    }))

    expect(wrapper.get('.notice--warn').text()).toBe(
      '代码仓库里的版本在你修改之后更新过。现在 Agent 用的是后台修改的版本；如要用新版本，请先恢复，再重新修改。',
    )
    await select(wrapper, 'dify-saas-support')
    expect(wrapper.find('.notice--warn').exists()).toBe(false)
  })

  it('shows no repo-changed notice for a skill that is not edited', async () => {
    const { wrapper } = await mountPage(fakeApi({
      getSkills: vi.fn(async () => [skill('core-casework', { edited: false, repo_changed_since_edit: true })]),
    }))
    expect(wrapper.find('.notice--warn').exists()).toBe(false)
  })

  it('shows the backend reason for a 400 in a red notice and keeps the draft', async () => {
    const detail = '技能内容开头必须有 name: 和 description: 两行'
    const saveSkill = vi.fn(async () => {
      throw new AdminApiHttpError(400, '/api/skills/core-casework', detail)
    })
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework')]), saveSkill }))

    await type(wrapper, 'no front matter')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(wrapper.get('.notice--error').text()).toContain(detail)
    expect(textarea(wrapper).element.value).toBe('no front matter')
    expect(wrapper.find('.ph .dirty').exists()).toBe(true)
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined()
    expect(useToast().toasts.value).toHaveLength(0)

    // a later successful save clears the notice
    saveSkill.mockResolvedValueOnce(skill('core-casework', { content: 'ok', revision: 'rev-b', edited: true }) as never)
    await type(wrapper, 'ok')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect(wrapper.find('.notice--error').exists()).toBe(false)
  })

  it('shows a generic message when the failure carries no usable reason', async () => {
    const saveSkill = vi.fn(async () => {
      throw new TypeError('Failed to fetch')
    })
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework')]), saveSkill }))

    await type(wrapper, 'x')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(wrapper.get('.notice--error').text()).toContain('保存失败')
    expect(wrapper.get('.notice--error').text()).not.toContain('Failed to fetch')
    expect(textarea(wrapper).element.value).toBe('x')
  })

  it('shows the error only on the skill that failed', async () => {
    const saveSkill = vi.fn(async () => {
      throw new AdminApiHttpError(400, '/api/skills/core-casework', '不能改名')
    })
    const { wrapper } = await mountPage(fakeApi({
      getSkills: vi.fn(async () => [skill('core-casework'), skill('dify-saas-support')]),
      saveSkill,
    }))

    await type(wrapper, 'x')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    await select(wrapper, 'dify-saas-support')
    expect(wrapper.find('.notice--error').exists()).toBe(false)
    await select(wrapper, 'core-casework')
    expect(wrapper.get('.notice--error').text()).toContain('不能改名')
  })

  it('on a 409 shows the conflict notice; 重新加载 replaces only that skill and its draft', async () => {
    const getSkills = vi.fn()
      .mockResolvedValueOnce([skill('core-casework'), skill('dify-saas-support')])
      .mockResolvedValueOnce([
        skill('core-casework', { content: 'changed by someone else', revision: 'rev-z', edited: true }),
        skill('dify-saas-support', { content: 'must not replace the other draft base', revision: 'rev-y' }),
      ])
    const saveSkill = vi.fn(async () => {
      throw new AdminApiHttpError(409, '/api/skills/core-casework', '技能已被其他人修改，请刷新后重试')
    })
    const { wrapper } = await mountPage(fakeApi({ getSkills, saveSkill }))

    await type(wrapper, 'my core draft')
    await select(wrapper, 'dify-saas-support')
    await type(wrapper, 'my dify draft')
    await select(wrapper, 'core-casework')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    const notice = wrapper.get('.notice--error')
    expect(notice.text()).toContain('这个技能已被其他人修改，请重新加载后再改。')
    expect(textarea(wrapper).element.value).toBe('my core draft')

    await wrapper.get('[data-reload]').trigger('click')
    await flushPromises()

    expect(getSkills).toHaveBeenCalledTimes(2)
    expect(wrapper.find('.notice--error').exists()).toBe(false)
    expect(textarea(wrapper).element.value).toBe('changed by someone else')
    expect(listButton(wrapper, 'core-casework').text()).toContain('已修改')
    expect(listButton(wrapper, 'core-casework').find('[data-dirty]').exists()).toBe(false)

    // the other skill keeps its draft and the revision that draft was started from
    await select(wrapper, 'dify-saas-support')
    expect(textarea(wrapper).element.value).toBe('my dify draft')
    saveSkill.mockResolvedValueOnce(skill('dify-saas-support', { content: 'my dify draft', revision: 'rev-n', edited: true }) as never)
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect(saveSkill).toHaveBeenLastCalledWith('dify-saas-support', 'my dify draft', 'rev-a')

    // and the reloaded skill is now saved against its new revision
    await select(wrapper, 'core-casework')
    await type(wrapper, 'second try')
    saveSkill.mockResolvedValueOnce(skill('core-casework', { content: 'second try', revision: 'rev-q', edited: true }) as never)
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect(saveSkill).toHaveBeenLastCalledWith('core-casework', 'second try', 'rev-z')
  })

  it('keeps the conflict notice and the draft when the reload fails', async () => {
    const getSkills = vi.fn()
      .mockResolvedValueOnce([skill('core-casework')])
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
    const saveSkill = vi.fn(async () => {
      throw new AdminApiHttpError(409, '/api/skills/core-casework', 'x')
    })
    const { wrapper } = await mountPage(fakeApi({ getSkills, saveSkill }))

    await type(wrapper, 'mine')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    await wrapper.get('[data-reload]').trigger('click')
    await flushPromises()

    expect(textarea(wrapper).element.value).toBe('mine')
    expect(wrapper.get('.notice--error').text()).toContain('重新加载失败')
  })

  it('asks before leaving the page while any skill has a draft', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { wrapper, router } = await mountPage(fakeApi({
      getSkills: vi.fn(async () => [skill('core-casework'), skill('dify-saas-support')]),
    }))

    await type(wrapper, 'draft')
    await select(wrapper, 'dify-saas-support') // the draft is on a skill that is no longer selected
    await router.push('/tools')
    expect(confirm).toHaveBeenCalledWith('有修改未保存，确定离开吗？')
    expect(router.currentRoute.value.path).toBe('/skills')

    confirm.mockReturnValue(true)
    await router.push('/tools')
    expect(router.currentRoute.value.path).toBe('/tools')
  })

  it('leaves without asking when nothing is edited', async () => {
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(false)
    const { router } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework')]) }))

    await router.push('/tools')
    expect(confirm).not.toHaveBeenCalled()
    expect(router.currentRoute.value.path).toBe('/tools')
  })

  it('numbers the lines and keeps the numbers scrolled with the text', async () => {
    const content = ['---', 'name: core-casework', 'description: x', '---', 'last'].join('\n')
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => [skill('core-casework', { content })]) }))

    const numbers = wrapper.findAll('[data-gutter] > div').map((line) => line.text())
    expect(numbers).toEqual(['1', '2', '3', '4', '5'])
    expect(wrapper.text()).toContain('5 行')

    await type(wrapper, 'a\nb')
    expect(wrapper.findAll('[data-gutter] > div').map((line) => line.text())).toEqual(['1', '2'])

    const area = textarea(wrapper).element
    const gutter = wrapper.get('[data-gutter]').element
    area.scrollTop = 42
    await textarea(wrapper).trigger('scroll')
    expect(gutter.scrollTop).toBe(42)
  })

  it('shows a loading state, then the list', async () => {
    let finish: (items: SkillItem[]) => void = () => undefined
    const getSkills = vi.fn(() => new Promise<SkillItem[]>((resolve) => { finish = resolve }))
    const { wrapper } = await mountPage(fakeApi({ getSkills }))

    expect(wrapper.get('[aria-busy="true"]').text()).toContain('加载中')
    expect(wrapper.find('textarea').exists()).toBe(false)
    finish([skill('core-casework')])
    await flushPromises()
    expect(wrapper.find('[aria-busy="true"]').exists()).toBe(false)
    expect(wrapper.find('textarea').exists()).toBe(true)
  })

  it('shows a red notice with a retry when loading fails', async () => {
    const getSkills = vi.fn()
      .mockRejectedValueOnce(new TypeError('Failed to fetch'))
      .mockResolvedValueOnce([skill('core-casework')])
    const { wrapper } = await mountPage(fakeApi({ getSkills }))

    expect(wrapper.get('.notice--error').text()).toContain('读取技能失败')
    expect(wrapper.find('textarea').exists()).toBe(false)
    await wrapper.get('[data-retry]').trigger('click')
    await flushPromises()
    expect(wrapper.find('.notice--error').exists()).toBe(false)
    expect(textarea(wrapper).element.value).toContain('body of core-casework')
  })

  it('shows an empty state when there are no skills, and no save button', async () => {
    const { wrapper } = await mountPage(fakeApi({ getSkills: vi.fn(async () => []) }))

    expect(wrapper.text()).toContain('还没有技能')
    expect(wrapper.find('textarea').exists()).toBe(false)
    expect(wrapper.find('.ph .btn.primary').exists()).toBe(false)
  })
})
