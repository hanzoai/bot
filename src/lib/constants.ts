/**
 * Centralized constants for service discovery.
 * Supports offline-first local development by defaulting to local ports
 * if not explicitly overridden by environment variables.
 */

export const DEFAULT_ENGINE_URL = process.env.HANZO_ENGINE_URL || 'http://localhost:1234'
export const DEFAULT_CLOUD_URL = process.env.HANZO_CLOUD_URL || 'http://localhost:8080'
export const IS_OFFLINE_MODE = !process.env.HANZO_API_KEY

export const ROUTES = {
  V1: '/v1',
  CHAT: '/v1/chat/completions',
  AUTH: '/v1/auth',
  TOOLS: '/v1/tools',
}
