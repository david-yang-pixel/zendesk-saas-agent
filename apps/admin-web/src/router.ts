import { createRouter, createWebHistory, type RouterHistory } from 'vue-router'
import TicketsPage from './pages/TicketsPage.vue'
import ModelPage from './pages/ModelPage.vue'
import SkillsPage from './pages/SkillsPage.vue'
import RulesPage from './pages/RulesPage.vue'
import ToolsPage from './pages/ToolsPage.vue'
import { adminBasePath } from './base-path'

export function createAppRouter(history: RouterHistory = createWebHistory(adminBasePath())) {
  return createRouter({
    history,
    routes: [
      { path: '/', redirect: '/tickets' },
      { path: '/tickets', name: 'tickets', component: TicketsPage },
      { path: '/runs', redirect: '/tickets' },
      { path: '/logs', redirect: '/tickets' },
      { path: '/traces', redirect: '/tickets' },
      { path: '/model', name: 'model', component: ModelPage },
      { path: '/harness', redirect: '/model' },
      { path: '/skills', name: 'skills', component: SkillsPage },
      { path: '/rules', name: 'rules', component: RulesPage },
      { path: '/safety', redirect: '/rules' },
      { path: '/tools', name: 'tools', component: ToolsPage },
      { path: '/mcp', redirect: '/tools' },
      { path: '/:pathMatch(.*)*', redirect: '/tickets' },
    ],
    scrollBehavior: () => ({ top: 0 }),
  })
}
