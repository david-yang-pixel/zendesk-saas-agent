import { mount } from '@vue/test-utils'
import { defineComponent, ref } from 'vue'
import KeywordInput from './KeywordInput.vue'

function mountInput(initial: string[] = []) {
  const model = ref<string[]>(initial)
  const Host = defineComponent({
    components: { KeywordInput },
    setup: () => ({ model }),
    template: '<KeywordInput v-model="model" placeholder="按回车添加" remove-label="删除" />',
  })
  return { wrapper: mount(Host), model }
}

async function type(wrapper: ReturnType<typeof mountInput>['wrapper'], text: string) {
  const input = wrapper.get('input')
  await input.setValue(text)
  await input.trigger('keydown', { key: 'Enter' })
}

describe('KeywordInput', () => {
  it('adds the trimmed word once, however many times it is entered, and clears the box', async () => {
    const { wrapper, model } = mountInput()
    await type(wrapper, ' 人工 ')
    await type(wrapper, ' 人工 ')
    expect(model.value).toEqual(['人工'])
    expect((wrapper.get('input').element as HTMLInputElement).value).toBe('')
    expect(wrapper.findAll('.chip')).toHaveLength(1)
  })

  it('ignores blank input', async () => {
    const { wrapper, model } = mountInput(['人工'])
    await type(wrapper, '   ')
    expect(model.value).toEqual(['人工'])
  })

  it('does not add a word while an input method is still composing it', async () => {
    const { wrapper, model } = mountInput()
    const input = wrapper.get('input')
    await input.setValue('ren gong')
    await input.trigger('keydown', { key: 'Enter', isComposing: true })
    expect(model.value).toEqual([])
    expect((input.element as HTMLInputElement).value).toBe('ren gong')
  })

  it('removes a word with its × button', async () => {
    const { wrapper, model } = mountInput(['人工', '真人'])
    await wrapper.findAll('.chip button')[0]!.trigger('click')
    expect(model.value).toEqual(['真人'])
  })

  it('shows the placeholder only as the input hint', () => {
    const { wrapper } = mountInput()
    expect(wrapper.get('input').attributes('placeholder')).toBe('按回车添加')
  })
})
