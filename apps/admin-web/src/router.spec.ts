import { createMemoryHistory, createWebHistory } from 'vue-router'
import { describe, expect, it } from 'vitest'
import { createAppRouter } from './router'

describe('admin router', () => {
  beforeAll(() => {
    window.scrollTo = () => undefined
  })

  it('keeps the SPA history under an /admin base path', () => {
    const router = createAppRouter(createWebHistory('/admin/'))

    expect(router.resolve('/harness').href).toBe('/admin/harness')
  })

  it.each([
    ['/', '/tickets'],
    ['/runs', '/tickets'],
    ['/logs', '/tickets'],
    ['/traces', '/tickets'],
    ['/harness', '/model'],
    ['/safety', '/rules'],
    ['/mcp', '/tools'],
    ['/skills', '/skills'],
    ['/tickets', '/tickets'],
    ['/model', '/model'],
    ['/rules', '/rules'],
    ['/tools', '/tools'],
    ['/nope', '/tickets'],
  ])('resolves %s to %s', async (from, to) => {
    const router = createAppRouter(createMemoryHistory())

    await router.push(from)

    expect(router.currentRoute.value.path).toBe(to)
  })

  it.each(['tickets', 'model', 'skills', 'rules', 'tools'])('names the %s route after its path', async (name) => {
    const router = createAppRouter(createMemoryHistory())

    await router.push(`/${name}`)

    expect(router.currentRoute.value.name).toBe(name)
  })
})
