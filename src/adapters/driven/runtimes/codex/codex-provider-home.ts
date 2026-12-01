import type { AcpProviderConfig } from '../../../../domain/contracts'

/**
 * Isolated CODEX_HOME provider id for custom model providers.
 * Keeps custom provider configuration separate from the user's global `~/.codex`.
 */
export const ACP_CUSTOM_PROVIDER_ID = 'acp-custom'

/** Environment variable name referenced by `env_key` in the generated `config.toml`. */
export const ACP_CUSTOM_PROVIDER_API_KEY_ENV = 'ACP_CUSTOM_PROVIDER_API_KEY'

function tomlEscape(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

/**
 * Generates `config.toml` content for an isolated custom-provider `CODEX_HOME`.
 */
export function buildCustomProviderConfigToml(config: AcpProviderConfig): string {
  const name = config.name?.trim() || 'Custom API'
  const wireApi = config.wireApi === 'responses' ? 'responses' : 'chat'
  return [
    `model_provider = "${ACP_CUSTOM_PROVIDER_ID}"`,
    `model = "${tomlEscape(config.model.trim())}"`,
    '',
    `[model_providers.${ACP_CUSTOM_PROVIDER_ID}]`,
    `name = "${tomlEscape(name)}"`,
    `base_url = "${tomlEscape(config.baseUrl.trim())}"`,
    `env_key = "${ACP_CUSTOM_PROVIDER_API_KEY_ENV}"`,
    `wire_api = "${wireApi}"`,
    '',
  ].join('\n')
}

/**
 * Spawn environment overrides for custom provider mode:
 * - `CODEX_HOME` points to the isolated config directory.
 * - `ACP_CUSTOM_PROVIDER_API_KEY` supplies the API key referenced by `env_key`.
 * Only affects the child process; the host process and user `~/.codex` stay untouched.
 */
export function buildCustomProviderSpawnEnv(
  _config: AcpProviderConfig,
  apiKey: string,
  codexHome: string,
): NodeJS.ProcessEnv {
  return {
    CODEX_HOME: codexHome,
    [ACP_CUSTOM_PROVIDER_API_KEY_ENV]: apiKey,
  }
}
