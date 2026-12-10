import { describe, it, expect, vi } from 'vitest'
import { onboardCommand } from './onboard'
import { getSettings } from '../../lib/config'

describe('hanzo-bot onboard (Offline-first)', () => {
  it('should configure local endpoints when local mode is selected', async () => {
    // Mock prompts to select 'local'
    vi.mock('prompts', () => ({
      default: vi.fn().mockResolvedValue({
        mode: 'local',
        apiKey: undefined
      })
    }))

    await onboardCommand.parseAsync(['node', 'bot', 'onboard'])
    
    const settings = await getSettings()
    
    expect(settings.engineUrl).toBe('http://localhost:1234')
    expect(settings.cloudUrl).toBe('http://localhost:8080')
    expect(settings.apiKey).toBe('local-dev-no-key')
  })

  it('should respect HANZO_ENGINE_URL environment variable', async () => {
    process.env.HANZO_ENGINE_URL = 'http://custom-engine:9999'
    
    const { DEFAULT_ENGINE_URL } = await import('../../lib/constants')
    expect(DEFAULT_ENGINE_URL).toBe('http://custom-engine:9999')
    
    delete process.env.HANZO_ENGINE_URL
  })
})
