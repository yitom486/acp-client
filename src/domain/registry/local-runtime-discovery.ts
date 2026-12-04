import type { AcpAuthPreflight, AcpRuntimeSupportTier } from '../contracts'

export type LocalRuntimeLaunchKind =
  | 'native-cli'
  | 'sdk'
  | 'acp-cli'
  | 'bunx-bridge'
  | 'npx-bridge'

export type LocalRuntimeAvailability =
  | 'ready'
  | 'needs_auth'
  | 'bridge_fallback'
  | 'not_installed'
  | 'blocked'

export interface LocalRuntimeProbeEntry {
  id: string
  name: string
  description: string
  authHint?: string
  supportTier?: AcpRuntimeSupportTier
  verifiedVersions?: readonly string[]
  launchKind: LocalRuntimeLaunchKind
  availability: LocalRuntimeAvailability
  installed: boolean
  commandPath?: string
  sdkInstalled?: boolean
  auth: AcpAuthPreflight
  blocker?: string
}

export interface LocalRuntimeDiscoverySnapshot {
  checkedAt: number
  runtimes: LocalRuntimeProbeEntry[]
}

/**
 * Pick the highest-priority runtime from `preferenceOrder` based on live availability:
 * 1. First runtime that is directly usable (`ready` or `needs_auth`);
 * 2. Otherwise first available bridge fallback (`bridge_fallback`, e.g. `codex-acp`);
 * 3. Otherwise the first listed entry (for onboarding / install instructions).
 */
export function selectPreferredRuntime(
  entries: readonly LocalRuntimeProbeEntry[],
  preferenceOrder: readonly string[],
): LocalRuntimeProbeEntry | undefined {
  const byId = new Map(entries.map((entry) => [entry.id, entry]))
  const ordered = preferenceOrder
    .map((id) => byId.get(id))
    .filter((entry): entry is LocalRuntimeProbeEntry => Boolean(entry))

  const direct = ordered.find(
    (entry) => entry.availability === 'ready' || entry.availability === 'needs_auth',
  )
  if (direct) return direct

  const fallback = ordered.find((entry) => entry.availability === 'bridge_fallback')
  if (fallback) return fallback

  return ordered[0]
}

/**
 * Split discovered runtimes into two UI groups:
 * - `available`: locally installed native/SDK/CLI runtimes (`ready` or `needs_auth`);
 * - `more`: bridge fallbacks, missing CLIs, or blocked runtimes.
 */
export function partitionDiscoveredRuntimes(
  entries: readonly LocalRuntimeProbeEntry[],
): {
  available: LocalRuntimeProbeEntry[]
  more: LocalRuntimeProbeEntry[]
} {
  const available: LocalRuntimeProbeEntry[] = []
  const more: LocalRuntimeProbeEntry[] = []

  for (const entry of entries) {
    if (entry.availability === 'ready' || entry.availability === 'needs_auth') {
      available.push(entry)
    } else {
      more.push(entry)
    }
  }

  return { available, more }
}
