import { Command } from 'commander'
import { DEFAULT_ENGINE_URL, DEFAULT_CLOUD_URL } from '../../lib/constants'
import { saveConfig, getSettings } from '../../lib/config'
import { logger } from '../../lib/logger'
import prompts from 'prompts'

export const onboardCommand = new Command('onboard')
  .description('Onboard the bot to local or cloud infrastructure')
  .option('--local', 'Force local-only configuration', true)
  .action(async (options) => {
    logger.info('🚀 Starting Hanzo Bot Onboarding...')

    const response = await prompts([
      {
        type: 'select',
        name: 'mode',
        message: 'Select your environment:',
        choices: [
          { title: 'Local (Offline-first, Engine :1234, Cloud :8080)', value: 'local' },
          { title: 'Cloud (Hosted Hanzo AI)', value: 'cloud' },
        ],
        initial: 0
      },
      {
        type: (prev) => prev === 'cloud' ? 'text' : null,
        name: 'apiKey',
        message: 'Enter your Hanzo API Key:',
      }
    ])

    const config = {
      engineUrl: response.mode === 'local' ? DEFAULT_ENGINE_URL : 'https://engine.hanzo.ai',
      cloudUrl: response.mode === 'local' ? DEFAULT_CLOUD_URL : 'https://api.hanzo.ai',
      apiKey: response.apiKey || 'local-dev-no-key',
      updatedAt: new Date().toISOString(),
    }

    await saveConfig(config)

    logger.success('✅ Onboarding complete!')
    logger.info(`Engine wired to: ${config.engineUrl}`)
    logger.info(`Cloud wired to: ${config.cloudUrl}`)
    
    if (response.mode === 'local') {
      logger.warn('Running in OFFLINE mode. Ensure hanzoai/engine is running on :1234')
    }
  })
