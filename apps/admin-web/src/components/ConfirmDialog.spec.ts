import { mount } from '@vue/test-utils'
import ConfirmDialog from './ConfirmDialog.vue'

const base = { open: true, title: '跳过这张工单', message: '跳过后不会再处理。', confirmLabel: '跳过' }

function mountDialog(props: Record<string, unknown> = {}) {
  return mount(ConfirmDialog, { props: { ...base, ...props }, attachTo: document.body })
}

const body = () => document.body
const confirmButton = () => body().querySelector<HTMLButtonElement>('[data-confirm]')!
const cancelButton = () => body().querySelector<HTMLButtonElement>('[data-cancel]')!

afterEach(() => {
  document.body.innerHTML = ''
})

describe('ConfirmDialog', () => {
  it('renders an accessible modal dialog with its title and message', () => {
    const wrapper = mountDialog()
    const dialog = body().querySelector('[role="dialog"]')!
    expect(dialog.getAttribute('aria-modal')).toBe('true')
    expect(dialog.textContent).toContain('跳过这张工单')
    expect(dialog.textContent).toContain('跳过后不会再处理。')
    wrapper.unmount()
  })

  it('renders nothing while closed', () => {
    const wrapper = mountDialog({ open: false })
    expect(body().querySelector('[role="dialog"]')).toBeNull()
    wrapper.unmount()
  })

  it('Esc emits cancel', () => {
    const wrapper = mountDialog()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(wrapper.emitted('cancel')).toHaveLength(1)
    wrapper.unmount()
  })

  it('a backdrop click and the cancel button emit cancel; a click inside the panel does not', () => {
    const wrapper = mountDialog()
    body().querySelector<HTMLElement>('[role="dialog"]')!.click()
    expect(wrapper.emitted('cancel')).toBeUndefined()

    body().querySelector<HTMLElement>('[data-backdrop]')!.click()
    expect(wrapper.emitted('cancel')).toHaveLength(1)

    cancelButton().click()
    expect(wrapper.emitted('cancel')).toHaveLength(2)
    wrapper.unmount()
  })

  it('confirm emits confirm with an empty string when there is no input', () => {
    const wrapper = mountDialog()
    confirmButton().click()
    expect(wrapper.emitted('confirm')).toEqual([['']])
    wrapper.unmount()
  })

  it('with inputRequired, confirm stays disabled until text is typed, then emits it trimmed', async () => {
    const wrapper = mountDialog({ inputLabel: 'Zendesk 消息 ID', inputRequired: true, confirmLabel: '登记' })
    expect(confirmButton().disabled).toBe(true)

    const input = body().querySelector<HTMLInputElement>('input')!
    input.value = '   '
    input.dispatchEvent(new Event('input'))
    await wrapper.vm.$nextTick()
    expect(confirmButton().disabled).toBe(true)

    input.value = ' abc '
    input.dispatchEvent(new Event('input'))
    await wrapper.vm.$nextTick()
    expect(confirmButton().disabled).toBe(false)

    confirmButton().click()
    expect(wrapper.emitted('confirm')).toEqual([['abc']])
    wrapper.unmount()
  })

  it('an optional input does not block confirm', () => {
    const wrapper = mountDialog({ inputLabel: '备注' })
    expect(confirmButton().disabled).toBe(false)
    wrapper.unmount()
  })

  it('busy disables confirm', () => {
    const wrapper = mountDialog({ busy: true })
    expect(confirmButton().disabled).toBe(true)
    confirmButton().click()
    expect(wrapper.emitted('confirm')).toBeUndefined()
    wrapper.unmount()
  })

  it('cannot be cancelled while busy: Esc, backdrop and Cancel do nothing', () => {
    const wrapper = mountDialog({ busy: true })
    expect(cancelButton().disabled).toBe(true)
    cancelButton().click()
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    body().querySelector<HTMLElement>('[data-backdrop]')!.click()
    expect(wrapper.emitted('cancel')).toBeUndefined()
    wrapper.unmount()
  })

  it('uses the danger style for destructive confirmations', () => {
    const wrapper = mountDialog({ danger: true })
    expect(confirmButton().classList.contains('danger')).toBe(true)
    wrapper.unmount()
  })

  it('clears the typed text when it is reopened', async () => {
    const wrapper = mountDialog({ inputLabel: 'ID', inputRequired: true })
    const input = () => body().querySelector<HTMLInputElement>('input')!
    input().value = 'abc'
    input().dispatchEvent(new Event('input'))
    await wrapper.setProps({ open: false })
    await wrapper.setProps({ open: true })
    expect(input().value).toBe('')
    expect(confirmButton().disabled).toBe(true)
    wrapper.unmount()
  })
})
