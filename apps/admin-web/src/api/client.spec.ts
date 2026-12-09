import { afterEach, describe, expect, it, vi } from 'vitest'
import { adminApiBasePath, adminBasePath, AdminApiHttpError, createAdminApiClient, type AdminApiTransport } from './client'

function transportFor(payloads: Record<string, unknown>): AdminApiTransport & { calls: Array<{ path: string; init?: RequestInit }> } {
  const calls: Array<{ path: string; init?: RequestInit }> = []
  return {
    calls,
    async request<T>(path: string, init?: RequestInit): Promise<T> {
      calls.push({ path, init })
      return payloads[path] as T
    },
  }
}

describe('Admin API client', () => {
  it('derives the API path from the configured web base path', () => {
    expect(adminBasePath('/')).toBe('')
    expect(adminBasePath('/admin/')).toBe('/admin')
    expect(adminApiBasePath('/')).toBe('/api')
    expect(adminApiBasePath('/admin/')).toBe('/admin/api')
  })

  it('maps versioned config and never requires a credential value', async () => {
    const transport = transportFor({
      '/api/config': {
        revision: 'r1',
        created_at: '2026-09-01T00:00:00Z',
        actor: 'bootstrap',
        config: {
          desired_state: 'running',
          root_model: { provider: 'openai', base_url: 'https://api.openai.com', model: 'gpt-root', credential_ref: 'secret/root' },
          subagent_slots: [{ slot_id: 'runtime', enabled: true, provider: 'openai', base_url: 'https://models.example.com', model: 'gpt-child', credential_ref: 'secret/child', context_window_tokens: 24000, max_tool_rounds: 8, max_parallel: 2 }],
          rules: { saas_tag: 'saas', saas_assignee: 'saas-support', statuses: ['new', 'open'], human_aliases: ['human'], reply_enabled: false, default_locale: 'en', footers: {} },
          enabled_skills: ['core'],
          enabled_tools: ['zendesk'],
          context_window_tokens: 128000,
          soft_compaction_percent: 60,
          hard_checkpoint_percent: 80,
          max_tool_rounds: 24,
        },
      },
    })

    const snapshot = await createAdminApiClient(transport).getConfig()

    expect(snapshot.config.rootModel.credentialRef).toBe('secret/root')
    expect(snapshot.config.subagentSlots[0]?.credentialRef).toBe('secret/child')
    expect(snapshot.config.subagentSlots[0]).toMatchObject({ contextWindowTokens: 24000, maxToolRounds: 8, maxParallel: 2 })
    expect(snapshot.config.rules.saasTag).toBe('saas')
    expect(transport.calls).toEqual([{ path: '/api/config', init: undefined }])
  })

  it('sends only a reference and the optimistic revision when saving config', async () => {
    const transport = transportFor({
      '/api/config': {
        revision: 'r2',
        created_at: '2026-09-01T00:00:00Z',
        actor: 'operator',
        config: {
          desired_state: 'paused',
          root_model: { provider: 'openai', base_url: 'https://api.openai.com', model: 'gpt-root', credential_ref: 'secret/root' },
          subagent_slots: [{ slot_id: 'runtime', enabled: false, provider: 'openai', base_url: 'https://models.example.com', model: 'gpt-child', credential_ref: 'secret/child', context_window_tokens: 32000, max_tool_rounds: 12, max_parallel: 1 }],
          rules: { saas_tag: 'saas', saas_assignee: 'saas-support', statuses: ['new', 'open'], human_aliases: ['human'], reply_enabled: false, default_locale: 'en', footers: {} },
          enabled_skills: [],
          enabled_tools: [],
          context_window_tokens: 128000,
          soft_compaction_percent: 60,
          hard_checkpoint_percent: 80,
          max_tool_rounds: 24,
        },
      },
    })
    const config = {
      desiredState: 'paused' as const,
      rootModel: { provider: 'openai', baseUrl: 'https://api.openai.com', model: 'gpt-root', credentialRef: 'secret/root' },
      subagentSlots: [{ slotId: 'runtime', enabled: false, provider: 'openai', baseUrl: 'https://models.example.com', model: 'gpt-child', credentialRef: 'secret/child', contextWindowTokens: 32000, maxToolRounds: 12, maxParallel: 1 }],
      rules: { saasTag: 'saas', assignee: 'saas-support', statuses: ['new', 'open'], humanAliases: ['human'], replyEnabled: false, footerLocale: 'en', footers: {} },
      enabledSkills: [],
      enabledTools: [],
      contextWindowTokens: 128000,
      softCompactionPercent: 60,
      hardCheckpointPercent: 80,
      maxToolRounds: 24,
    }

    await createAdminApiClient(transport).saveConfig({ expectedRevision: 'r1', config })

    expect(transport.calls[0]?.path).toBe('/api/config')
    expect(transport.calls[0]?.init?.method).toBe('PUT')
    expect(JSON.parse(String(transport.calls[0]?.init?.body))).toEqual({
      expected_revision: 'r1',
      config: expect.objectContaining({
        root_model: expect.objectContaining({ credential_ref: 'secret/root' }),
        subagent_slots: [{
          slot_id: 'runtime',
          enabled: false,
          provider: 'openai',
          base_url: 'https://models.example.com',
          model: 'gpt-child',
          credential_ref: 'secret/child',
          context_window_tokens: 32000,
          max_tool_rounds: 12,
          max_parallel: 1,
        }],
      }),
    })
  })

  it('requests traces with search, status and days filters', async () => {
    const transport = transportFor({ '/api/traces?query=a+b&status=running&days=7': { items: [], total: 0 } })

    await createAdminApiClient(transport).getTraces({ query: 'a b', status: 'running', days: 7 })

    expect(transport.calls.map((call) => call.path)).toEqual(['/api/traces?query=a+b&status=running&days=7'])
  })

  it('omits days and the all status when they are not given', async () => {
    const transport = transportFor({ '/api/traces': { items: [], total: 0 } })

    await createAdminApiClient(transport).getTraces({ status: 'all' })

    expect(transport.calls.map((call) => call.path)).toEqual(['/api/traces'])
  })

  it('saves a skill with the revision it was loaded at', async () => {
    const transport = transportFor({ '/api/skills/core': { id: 'core' } })

    await createAdminApiClient(transport).saveSkill('core', 'x', 'r1')

    expect(transport.calls[0]?.path).toBe('/api/skills/core')
    expect(transport.calls[0]?.init?.method).toBe('PUT')
    expect(transport.calls[0]?.init?.body).toBe('{"content":"x","expected_revision":"r1"}')
  })

  it('restores a skill by deleting its edit', async () => {
    const transport = transportFor({ '/api/skills/core/edit': { id: 'core' } })

    await createAdminApiClient(transport).restoreSkill('core')

    expect(transport.calls[0]?.path).toBe('/api/skills/core/edit')
    expect(transport.calls[0]?.init?.method).toBe('DELETE')
  })

  describe('error responses', () => {
    afterEach(() => {
      vi.unstubAllGlobals()
    })

    async function failure(status: number, body: unknown, statusText = 'Unprocessable Entity'): Promise<AdminApiHttpError> {
      vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify(body), { status, statusText })))
      try {
        await createAdminApiClient().getControlMode()
      } catch (error) {
        return error as AdminApiHttpError
      }
      throw new Error('The request was expected to fail')
    }

    it('keeps a string detail as it is', async () => {
      const error = await failure(409, { detail: 'Job is not queued or failed' }, 'Conflict')
      expect(error).toBeInstanceOf(AdminApiHttpError)
      expect(error.status).toBe(409)
      expect(error.message).toBe('Job is not queued or failed')
    })

    it('builds the message from the msg of each item of a FastAPI 422 detail', async () => {
      const error = await failure(422, {
        detail: [
          { loc: ['body', 'base_url'], msg: 'Field required', type: 'missing' },
          { loc: ['body', 'model'], msg: 'String should have at least 1 character', type: 'string_too_short' },
        ],
      })
      expect(error.status).toBe(422)
      expect(error.message).toBe('Field required；String should have at least 1 character')
      expect(error.message).not.toContain('[object Object]')
    })

    it('falls back to the status text when no item has a readable msg', async () => {
      expect((await failure(422, { detail: [{ loc: ['body'] }, 5] })).message).toBe('Unprocessable Entity')
      expect((await failure(500, { detail: [] }, 'Server Error')).message).toBe('Server Error')
    })
  })
})
