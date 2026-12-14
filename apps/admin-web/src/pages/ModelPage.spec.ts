import { flushPromises, mount, type VueWrapper } from '@vue/test-utils'
import { RouterView, createMemoryHistory, createRouter } from 'vue-router'
import { defineComponent, h } from 'vue'
import ModelPage from './ModelPage.vue'
import SegmentedControl from '../components/SegmentedControl.vue'
import { ADMIN_API_KEY, type AdminApiClient } from '../api/client'
import { useToast } from '../composables/useToast'
import { fakeApi } from '../test/fake-api'

const SAVED = {
  provider: 'openai',
  base_url: 'https://api.openai.com/v1/',
  model: 'gpt-5.2',
  api_key_masked: 'sk-••••3f9a',
  has_key: true,
  reasoning_levels: ['low', 'medium', 'high'],
  reasoning_effort: 'medium',
}

const mounted: VueWrapper[] = []

async function mountPage(overrides: Partial<AdminApiClient> = {}) {
  const api = fakeApi({ getModelSettings: vi.fn(async () => ({ ...SAVED })), ...overrides })
  const router = createRouter({
    history: createMemoryHistory(),
    routes: [{ path: '/model', component: ModelPage }],
  })
  router.push('/model')
  await router.isReady()
  const wrapper = mount(defineComponent({ render: () => h(RouterView) }), {
    global: { plugins: [router], provide: { [ADMIN_API_KEY as symbol]: api } },
  })
  mounted.push(wrapper)
  await flushPromises()
  return { api, wrapper }
}

const saveButton = (wrapper: VueWrapper) => wrapper.find('.ph-r .btn.primary')
const effortRadios = (wrapper: VueWrapper) => wrapper.findAll('[data-field="effort"] [role="radio"]')
const levelLabels = (wrapper: VueWrapper) => effortRadios(wrapper).map((option) => option.text())
const providerRadios = (wrapper: VueWrapper) => wrapper.findAll('[data-field="provider"] [role="radio"]')
const chosenProvider = (wrapper: VueWrapper) => wrapper.get('[data-field="provider"] [aria-checked="true"]').text()
const textInput = (wrapper: VueWrapper, id: string) => wrapper.find<HTMLInputElement>(`#${id}`)
const buttonByText = (wrapper: VueWrapper, text: string) =>
  wrapper.findAll('button').find((button) => button.text().includes(text))!

afterEach(() => {
  const { toasts, dismiss } = useToast()
  toasts.value.forEach((toast) => dismiss(toast.id))
  mounted.splice(0).forEach((wrapper) => wrapper.unmount())
})

describe('SegmentedControl', () => {
  it('marks the chosen option and emits the picked value', async () => {
    const wrapper = mount(SegmentedControl, {
      props: { options: [{ value: 'a', label: 'A' }, { value: 'b', label: 'B' }], modelValue: 'a' },
    })
    const radios = wrapper.findAll('[role="radio"]')
    expect(radios.map((radio) => radio.attributes('aria-checked'))).toEqual(['true', 'false'])
    await radios[1].trigger('click')
    expect(wrapper.emitted('update:modelValue')).toEqual([['b']])
  })

  it('marks nothing when the value is null or not among the options', () => {
    const options = [{ value: 'a', label: 'A' }]
    for (const modelValue of [null, 'zzz']) {
      const wrapper = mount(SegmentedControl, { props: { options, modelValue } })
      expect(wrapper.find('[aria-checked="true"]').exists()).toBe(false)
    }
  })
})

describe('ModelPage', () => {
  it('shows the saved settings and leaves an unconfigured model empty', async () => {
    const { wrapper } = await mountPage()
    expect(textInput(wrapper, 'model-base-url').element.value).toBe('https://api.openai.com/v1/')
    expect(textInput(wrapper, 'model-name').element.value).toBe('gpt-5.2')
    expect(textInput(wrapper, 'model-api-key').element.value).toBe('')
    expect(textInput(wrapper, 'model-api-key').attributes('placeholder')).toContain('sk-••••3f9a')
    expect(levelLabels(wrapper)).toEqual(['低', '中', '高'])
    expect(wrapper.find('[data-field="effort"] [aria-checked="true"]').text()).toBe('中')

    const empty = await mountPage({
      getModelSettings: vi.fn(async () => ({ provider: 'openai', base_url: '', model: '', api_key_masked: '', has_key: false })),
    })
    expect(textInput(empty.wrapper, 'model-base-url').element.value).toBe('')
    expect(textInput(empty.wrapper, 'model-name').element.value).toBe('')
    expect(levelLabels(empty.wrapper)).toEqual([])
  })

  it('offers the two interface types and selects the saved one', async () => {
    const { wrapper } = await mountPage()
    expect(providerRadios(wrapper).map((radio) => radio.text())).toEqual(['OpenAI 兼容（Responses API）', 'Anthropic（Messages API）'])
    expect(chosenProvider(wrapper)).toBe('OpenAI 兼容（Responses API）')
    expect(wrapper.text()).not.toContain('不能直接读取 Word')

    const anthropic = await mountPage({
      getModelSettings: vi.fn(async () => ({ ...SAVED, provider: 'anthropic', base_url: 'https://api.anthropic.com', refusal_fallback: true })),
    })
    expect(chosenProvider(anthropic.wrapper)).toBe('Anthropic（Messages API）')
    expect(anthropic.wrapper.text()).toContain('不能直接读取 Word、PowerPoint、Excel 附件')
    expect(anthropic.wrapper.find('[data-test="fallback-note"]').text()).toContain('备用模型')
  })

  it('shows and saves any other saved provider as the OpenAI-compatible interface the agent uses', async () => {
    const { api, wrapper } = await mountPage({
      getModelSettings: vi.fn(async () => ({ ...SAVED, provider: 'azure' })),
    })
    expect(chosenProvider(wrapper)).toBe('OpenAI 兼容（Responses API）')
    await effortRadios(wrapper)[2].trigger('click')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect((api.saveModelSettings as ReturnType<typeof vi.fn>).mock.calls[0][0].provider).toBe('openai')
  })

  it('switching to Anthropic swaps the official address, asks for its key, and detects again', async () => {
    const { api, wrapper } = await mountPage({
      testModelConnection: vi.fn(async () => ({ ok: true, status_code: 200, latency_ms: 300, message: 'ok', sample_text: 'pong' })),
      detectReasoningLevels: vi.fn(async () => ({
        ok: true, levels: ['low', 'medium', 'high', 'xhigh', 'max'], refusal_fallback: true, message: '',
      })),
    })
    await providerRadios(wrapper)[1].trigger('click')

    expect(textInput(wrapper, 'model-base-url').element.value).toBe('https://api.anthropic.com')
    // The saved key belongs to the other interface; it is not offered for reuse.
    expect(textInput(wrapper, 'model-api-key').attributes('placeholder')).toContain('需要填写这个接口的 API Key')
    expect(levelLabels(wrapper)).toEqual([])
    expect(wrapper.text()).toContain('保存前需要检测这个模型支持的推理深度')

    await textInput(wrapper, 'model-name').setValue('claude-sonnet-5-5')
    await textInput(wrapper, 'model-api-key').setValue('sk-ant-new')
    await buttonByText(wrapper, '测试连接').trigger('click')
    await flushPromises()
    expect(api.testModelConnection).toHaveBeenCalledWith({
      provider: 'anthropic', base_url: 'https://api.anthropic.com', model: 'claude-sonnet-5-5', api_key: 'sk-ant-new',
    })
    expect(levelLabels(wrapper)).toEqual(['低', '中', '高', '极高', '最高'])
    expect(wrapper.find('[data-test="fallback-note"]').exists()).toBe(true)

    await effortRadios(wrapper)[2].trigger('click')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect((api.saveModelSettings as ReturnType<typeof vi.fn>).mock.calls[0][0]).toEqual({
      provider: 'anthropic',
      base_url: 'https://api.anthropic.com',
      model: 'claude-sonnet-5-5',
      reasoning_levels: ['low', 'medium', 'high', 'xhigh', 'max'],
      reasoning_effort: 'high',
      refusal_fallback: true,
      api_key: 'sk-ant-new',
    })
  })

  it('keeps a custom gateway address when the interface type changes', async () => {
    const { wrapper } = await mountPage({
      getModelSettings: vi.fn(async () => ({ ...SAVED, base_url: 'https://gateway.example.test/v1' })),
    })
    await providerRadios(wrapper)[1].trigger('click')
    expect(textInput(wrapper, 'model-base-url').element.value).toBe('https://gateway.example.test/v1')
    await providerRadios(wrapper)[0].trigger('click')
    expect(textInput(wrapper, 'model-base-url').element.value).toBe('https://gateway.example.test/v1')
  })

  it('will not save a changed interface type or host without a key for it', async () => {
    const { api, wrapper } = await mountPage({
      detectReasoningLevels: vi.fn(async () => ({ ok: true, levels: ['low', 'high'], message: '' })),
    })
    await textInput(wrapper, 'model-base-url').setValue('https://other.example.test/v1')
    expect(textInput(wrapper, 'model-api-key').attributes('placeholder')).toContain('需要填写这个接口的 API Key')
    await buttonByText(wrapper, '重新检测可选档位').trigger('click')
    await flushPromises()
    await effortRadios(wrapper)[1].trigger('click')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect(api.saveModelSettings).not.toHaveBeenCalled()
    expect(wrapper.find('.notice--error').text()).toContain('需要填写这个接口的 API Key')

    // Same host, different path spelling: the saved key still applies.
    await textInput(wrapper, 'model-base-url').setValue('https://api.openai.com/')
    expect(textInput(wrapper, 'model-api-key').attributes('placeholder')).toContain('sk-••••3f9a')
  })

  it('keeps the save button disabled until something changes, and shows the unsaved note', async () => {
    const { wrapper } = await mountPage()
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
    expect(wrapper.text()).not.toContain('有修改未保存')

    await effortRadios(wrapper)[2].trigger('click')
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined()
    expect(wrapper.text()).toContain('有修改未保存')

    await effortRadios(wrapper)[1].trigger('click')
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()

    await textInput(wrapper, 'model-api-key').setValue('sk-new')
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined()
  })

  it('hides the effort options and blocks saving, with the reason, after the model name changes', async () => {
    const { api, wrapper } = await mountPage()
    await textInput(wrapper, 'model-name').setValue('gpt-6')

    expect(effortRadios(wrapper)).toHaveLength(0)
    expect(wrapper.text()).toContain('保存前需要检测这个模型支持的推理深度')

    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect(api.saveModelSettings).not.toHaveBeenCalled()
    expect(wrapper.find('.notice--error').text()).toContain('保存前需要检测这个模型支持的推理深度')
  })

  it('treats a trailing slash on the address as the same detection', async () => {
    const { wrapper } = await mountPage()
    await textInput(wrapper, 'model-base-url').setValue('https://api.openai.com/v1')
    expect(levelLabels(wrapper)).toEqual(['低', '中', '高'])
    await textInput(wrapper, 'model-base-url').setValue('https://api.openai.com/v2')
    expect(levelLabels(wrapper)).toEqual([])
  })

  it('detects once after a successful connection test and shows the result', async () => {
    const { api, wrapper } = await mountPage({
      testModelConnection: vi.fn(async () => ({ ok: true, status_code: 200, latency_ms: 820, message: 'ok', sample_text: 'pong' })),
      detectReasoningLevels: vi.fn(async () => ({ ok: true, levels: ['off', 'low', 'xhigh'], message: '' })),
    })
    await textInput(wrapper, 'model-name').setValue('gpt-6')
    await buttonByText(wrapper, '测试连接').trigger('click')
    await flushPromises()

    expect(api.testModelConnection).toHaveBeenCalledTimes(1)
    expect(api.detectReasoningLevels).toHaveBeenCalledTimes(1)
    expect(api.detectReasoningLevels).toHaveBeenCalledWith({ provider: 'openai', base_url: 'https://api.openai.com/v1/', model: 'gpt-6', api_key: undefined })
    expect(wrapper.text()).toContain('连接正常，用时 820 毫秒')
    expect(wrapper.text()).toContain('pong')
    expect(levelLabels(wrapper)).toEqual(['关闭', '低', '极高'])
  })

  it('does not detect after a failed test, and shows the status code and reason', async () => {
    const { api, wrapper } = await mountPage({
      testModelConnection: vi.fn(async () => ({ ok: false, status_code: 401, latency_ms: 40, message: 'bad key', sample_text: '' })),
    })
    await buttonByText(wrapper, '测试连接').trigger('click')
    await flushPromises()
    expect(api.detectReasoningLevels).not.toHaveBeenCalled()
    expect(wrapper.text()).toContain('连接失败（HTTP 401）：bad key')
  })

  it('shows a thrown test error without inventing a status code', async () => {
    const { wrapper } = await mountPage({
      testModelConnection: vi.fn(async () => { throw new Error('network down') }),
    })
    await buttonByText(wrapper, '测试连接').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('连接失败：network down')
    expect(wrapper.text()).not.toContain('HTTP')
  })

  it('forgets the test result once the address, model or key changes', async () => {
    const { wrapper } = await mountPage()
    await buttonByText(wrapper, '测试连接').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('连接正常')
    await textInput(wrapper, 'model-name').setValue('other')
    expect(wrapper.text()).not.toContain('连接正常')
  })

  it('sends no api_key when the key field is empty, and the saved fields exactly', async () => {
    const { api, wrapper } = await mountPage()
    await effortRadios(wrapper)[2].trigger('click')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(api.saveModelSettings).toHaveBeenCalledTimes(1)
    const payload = (api.saveModelSettings as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(payload).toEqual({
      provider: 'openai',
      base_url: 'https://api.openai.com/v1/',
      model: 'gpt-5.2',
      reasoning_levels: ['low', 'medium', 'high'],
      reasoning_effort: 'high',
    })
    expect(payload).not.toHaveProperty('api_key')
  })

  it('sends the key only when one was typed, trimmed', async () => {
    const { api, wrapper } = await mountPage()
    await textInput(wrapper, 'model-api-key').setValue('  sk-new  ')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect((api.saveModelSettings as ReturnType<typeof vi.fn>).mock.calls[0][0].api_key).toBe('sk-new')
  })

  it('sends reasoning_effort null when the model has no levels', async () => {
    const { api, wrapper } = await mountPage({
      detectReasoningLevels: vi.fn(async () => ({ ok: true, levels: [], message: '' })),
    })
    await buttonByText(wrapper, '重新检测可选档位').trigger('click')
    await flushPromises()
    expect(effortRadios(wrapper)).toHaveLength(0)
    expect(wrapper.text()).toContain('这个模型不接受指定推理深度')

    await saveButton(wrapper).trigger('click')
    await flushPromises()
    const payload = (api.saveModelSettings as ReturnType<typeof vi.fn>).mock.calls[0][0]
    expect(payload.reasoning_levels).toEqual([])
    expect(payload.reasoning_effort).toBeNull()
  })

  it('clears the key field and reads the settings again after saving', async () => {
    const { api, wrapper } = await mountPage()
    await textInput(wrapper, 'model-api-key').setValue('sk-new')
    expect(api.getModelSettings).toHaveBeenCalledTimes(1)
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(api.getModelSettings).toHaveBeenCalledTimes(2)
    expect(textInput(wrapper, 'model-api-key').element.value).toBe('')
    expect(saveButton(wrapper).attributes('disabled')).toBeDefined()
    expect(useToast().toasts.value.map((toast) => toast.tone)).toEqual(['ok'])
  })

  it('keeps the input and shows the reason when saving fails', async () => {
    const { wrapper } = await mountPage({
      saveModelSettings: vi.fn(async () => { throw new Error('server said no') }),
    })
    await textInput(wrapper, 'model-api-key').setValue('sk-new')
    await saveButton(wrapper).trigger('click')
    await flushPromises()

    expect(wrapper.find('.notice--error').text()).toContain('server said no')
    expect(textInput(wrapper, 'model-api-key').element.value).toBe('sk-new')
    expect(saveButton(wrapper).attributes('disabled')).toBeUndefined()
    expect(useToast().toasts.value).toEqual([])
  })

  it('needs a choice before saving when levels were detected but none picked', async () => {
    const { api, wrapper } = await mountPage({
      getModelSettings: vi.fn(async () => ({ ...SAVED, reasoning_effort: '' })),
    })
    expect(wrapper.text()).toContain('请选择一个推理深度')
    await textInput(wrapper, 'model-api-key').setValue('sk-new')
    await saveButton(wrapper).trigger('click')
    await flushPromises()
    expect(api.saveModelSettings).not.toHaveBeenCalled()
    expect(wrapper.find('.notice--error').text()).toContain('请选择一个推理深度')
  })

  it('shows the hints in the specified priority order', async () => {
    const detect = vi.fn(async () => ({ ok: false, levels: [] as string[], message: 'gateway refused' }))
    const { wrapper } = await mountPage({
      getModelSettings: vi.fn(async () => ({ ...SAVED, reasoning_effort: '' })),
      detectReasoningLevels: detect,
    })
    const hint = () => wrapper.find('[data-test="effort-hint"]').text()

    // levels detected but none chosen
    expect(hint()).toContain('请选择一个推理深度')
    // detection error beats everything
    await buttonByText(wrapper, '重新检测可选档位').trigger('click')
    await flushPromises()
    expect(hint()).toBe('gateway refused')
    // not detected beats "no levels" and "choose"
    await textInput(wrapper, 'model-name').setValue('gpt-6')
    expect(hint()).toContain('保存前需要检测这个模型支持的推理深度')

    // no levels
    detect.mockResolvedValueOnce({ ok: true, levels: [], message: '' })
    await buttonByText(wrapper, '重新检测可选档位').trigger('click')
    await flushPromises()
    expect(hint()).toContain('这个模型不接受指定推理深度')

    // normal
    detect.mockResolvedValueOnce({ ok: true, levels: ['low', 'high'], message: '' })
    await buttonByText(wrapper, '重新检测可选档位').trigger('click')
    await flushPromises()
    expect(hint()).toContain('请选择一个推理深度')
    await effortRadios(wrapper)[1].trigger('click')
    expect(hint()).toContain('检测到 2 档可选')
  })

  it('drops the detection error once the address or model changes', async () => {
    const { wrapper } = await mountPage({
      detectReasoningLevels: vi.fn(async () => ({ ok: false, levels: [], message: 'gateway refused' })),
    })
    await buttonByText(wrapper, '重新检测可选档位').trigger('click')
    await flushPromises()
    expect(wrapper.text()).toContain('gateway refused')
    await textInput(wrapper, 'model-name').setValue('gpt-6')
    expect(wrapper.text()).not.toContain('gateway refused')
  })

  it('cannot detect while the address or model is empty', async () => {
    const { wrapper } = await mountPage()
    expect(buttonByText(wrapper, '重新检测可选档位').attributes('disabled')).toBeUndefined()
    await textInput(wrapper, 'model-name').setValue('  ')
    expect(buttonByText(wrapper, '重新检测可选档位').attributes('disabled')).toBeDefined()
    await textInput(wrapper, 'model-name').setValue('gpt-6')
    await textInput(wrapper, 'model-base-url').setValue('')
    expect(buttonByText(wrapper, '重新检测可选档位').attributes('disabled')).toBeDefined()
  })

  it('shows or hides the key', async () => {
    const { wrapper } = await mountPage()
    expect(textInput(wrapper, 'model-api-key').attributes('type')).toBe('password')
    await wrapper.find('[data-test="toggle-key"]').trigger('click')
    expect(textInput(wrapper, 'model-api-key').attributes('type')).toBe('text')
  })

  it('shows the reason and no form when the settings cannot be read', async () => {
    const { wrapper } = await mountPage({
      getModelSettings: vi.fn(async () => { throw new Error('offline') }),
    })
    expect(wrapper.find('.notice--error').text()).toContain('offline')
    expect(wrapper.find('#model-base-url').exists()).toBe(false)
  })

  it('asks the browser to warn before closing the tab only with unsaved changes', async () => {
    const { wrapper } = await mountPage()
    const event = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(event)
    expect(event.defaultPrevented).toBe(false)

    await textInput(wrapper, 'model-name').setValue('gpt-6')
    const dirtyEvent = new Event('beforeunload', { cancelable: true })
    window.dispatchEvent(dirtyEvent)
    expect(dirtyEvent.defaultPrevented).toBe(true)
  })
})
