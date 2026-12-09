import { flushPromises, mount } from '@vue/test-utils'
import { fakeApi } from '../test/fake-api'
import AdminAccess from './AdminAccess.vue'

const session = { username: 'admin', csrfToken: 'csrf', forcePasswordChange: false }

function mountAccess(props: Record<string, unknown> = {}, api = fakeApi()) {
  return { wrapper: mount(AdminAccess, { props: { api, ...props } }), api }
}

describe('AdminAccess: sign in', () => {
  it('starts with the username admin and submits both fields', async () => {
    const { wrapper, api } = mountAccess()
    expect((wrapper.get('#auth-user').element as HTMLInputElement).value).toBe('admin')
    await wrapper.get('#auth-pass').setValue('secret-pass')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(api.login).toHaveBeenCalledWith({ username: 'admin', password: 'secret-pass' })
    expect(wrapper.emitted('authenticated')).toEqual([[session]])
  })

  it('shows 正在登录… while the request runs', async () => {
    let finish!: () => void
    const login = vi.fn(() => new Promise<typeof session>((resolve) => { finish = () => resolve(session) }))
    const { wrapper } = mountAccess({}, fakeApi({ login }))
    await wrapper.get('#auth-pass').setValue('x')
    await wrapper.get('form').trigger('submit')

    const button = wrapper.get('button[type="submit"]')
    expect(button.text()).toBe('正在登录…')
    expect(button.attributes('disabled')).toBeDefined()
    finish()
    await flushPromises()
    expect(wrapper.get('button[type="submit"]').text()).toBe('登录')
  })

  it('shows the error inside the form and clears the password', async () => {
    const { wrapper } = mountAccess({}, fakeApi({ login: vi.fn(async () => { throw new Error('账号或密码错误') }) }))
    await wrapper.get('#auth-pass').setValue('wrong')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(wrapper.get('form [role="alert"]').text()).toBe('账号或密码错误')
    expect((wrapper.get('#auth-pass').element as HTMLInputElement).value).toBe('')
  })

  it('shows the sign-out or password-changed notice above the form', () => {
    const { wrapper } = mountAccess({ notice: '已安全退出管理后台。' })
    const notice = wrapper.get('.notice')
    expect(notice.text()).toBe('已安全退出管理后台。')
    expect(wrapper.get('form').element.contains(notice.element)).toBe(false)
  })

  it('has a language switch and an appearance switch', () => {
    const { wrapper } = mountAccess()
    expect(wrapper.findAll('.access-bar [role="radio"]').map((node) => node.text())).toEqual(['中文', 'English'])
    expect(wrapper.find('.access-bar .btn.icon').exists()).toBe(true)
  })
})

describe('AdminAccess: forced password change', () => {
  const forced = { ...session, forcePasswordChange: true }

  it('asks for the current password, the new one and a repeat', () => {
    const { wrapper } = mountAccess({ session: forced })
    expect(wrapper.findAll('input').map((input) => input.attributes('id'))).toEqual(['auth-cur-pwd', 'auth-new-pwd', 'auth-cfm-pwd'])
    expect(wrapper.get('#auth-new-pwd').attributes('minlength')).toBe('12')
  })

  it('says so under the repeat field when the two do not match, and sends nothing', async () => {
    const { wrapper, api } = mountAccess({ session: forced })
    await wrapper.get('#auth-cur-pwd').setValue('old-password')
    await wrapper.get('#auth-new-pwd').setValue('a-brand-new-password')
    await wrapper.get('#auth-cfm-pwd').setValue('a-different-password')
    await wrapper.get('form').trigger('submit')

    const field = wrapper.get('#auth-cfm-pwd').element.closest('.field')!
    expect(field.querySelector('.field-error')?.textContent).toBe('两次输入的新密码不一致。')
    expect(api.changePassword).not.toHaveBeenCalled()

    await wrapper.get('#auth-cfm-pwd').setValue('a-brand-new-password')
    expect(wrapper.find('.field-error').exists()).toBe(false)
  })

  it('changes the password and tells the parent to go back to sign-in', async () => {
    const { wrapper, api } = mountAccess({ session: forced })
    await wrapper.get('#auth-cur-pwd').setValue('old-password')
    await wrapper.get('#auth-new-pwd').setValue('a-brand-new-password')
    await wrapper.get('#auth-cfm-pwd').setValue('a-brand-new-password')
    await wrapper.get('form').trigger('submit')
    await flushPromises()

    expect(api.changePassword).toHaveBeenCalledWith({ currentPassword: 'old-password', newPassword: 'a-brand-new-password' })
    expect(wrapper.emitted('passwordChanged')).toHaveLength(1)
  })
})
