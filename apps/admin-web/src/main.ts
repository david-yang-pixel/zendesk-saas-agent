import { createApp } from 'vue'
import App from './App.vue'
import { ADMIN_API_KEY } from './api/client'
import { createAppRouter } from './router'
import './styles/tokens.css'
import './styles/base.css'
import './styles/components.css'

async function bootstrap() {
  let preview = false
  if (import.meta.env.DEV) {
    const params = new URLSearchParams(window.location.search)
    if (params.has('preview')) {
      preview = true
      try { sessionStorage.setItem('zd_dev_preview', '1') } catch {}
    } else {
      try { preview = sessionStorage.getItem('zd_dev_preview') === '1' } catch {}
    }
  }
  const app = createApp(App, { skipAuthentication: preview })
  if (preview) {
    const { previewAdminApi } = await import('./preview-api')
    app.provide(ADMIN_API_KEY, previewAdminApi)
  }
  app.use(createAppRouter()).mount('#app')
}

void bootstrap()
