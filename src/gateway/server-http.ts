import { DEFAULT_CLOUD_URL, ROUTES } from '../lib/constants'
import { getSettings } from '../lib/config'

/**
 * Updated HTTP Handler to use dynamic service URLs
 * Fixes hardcoded cloud URLs as per Issue #96
 */
export async function handleGatewayRequest(req: Request) {
  const settings = await getSettings()
  const cloudBase = settings.cloudUrl || DEFAULT_CLOUD_URL
  
  const url = new URL(req.url)
  const path = url.pathname

  // Ensure we are using /v1 prefix as per architecture rules
  if (!path.startsWith(ROUTES.V1)) {
    return new Response(JSON.stringify({ error: 'Not Found', path }), { status: 404 })
  }

  // Proxy logic for local/cloud tools
  if (path.startsWith(ROUTES.TOOLS)) {
    return fetch(`${cloudBase}${path}`, {
      method: req.method,
      headers: req.headers,
      body: req.body
    })
  }

  // Fallback to standard gateway logic...
  return new Response(JSON.stringify({ status: 'ok', mode: settings.apiKey === 'local-dev-no-key' ? 'offline' : 'online' }))
}
