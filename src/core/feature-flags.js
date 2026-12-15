export const FEATURE_FLAG_NAMES = Object.freeze([
  'human_identity_anchor_v1',
  'handle_resolver_v1',
  'request_box_v1',
  'pairwise_connection_v1',
  'identity_recovery_v1',
  'chitin_agent_link_v1',
  'humark_proof_v1',
  'identity_v2'
])

const FEATURE_FLAG_SET = new Set(FEATURE_FLAG_NAMES)
export const DEFAULT_FEATURE_FLAGS = Object.freeze(
  Object.fromEntries(FEATURE_FLAG_NAMES.map(name => [name, false]))
)

function parseFeatureFlagValue(value) {
  return value === true
}

export function isKnownFeatureFlag(name) {
  return typeof name === 'string' && FEATURE_FLAG_SET.has(name)
}

export function resolveFeatureFlags(overrides = {}) {
  const flags = { ...DEFAULT_FEATURE_FLAGS }
  if (!overrides || typeof overrides !== 'object' || Array.isArray(overrides)) return flags

  for (const name of FEATURE_FLAG_NAMES) {
    if (Object.hasOwn(overrides, name) && parseFeatureFlagValue(overrides[name])) flags[name] = true
  }
  return flags
}

export function isFeatureEnabled(name, overrides = {}) {
  if (!isKnownFeatureFlag(name)) return false
  return !!overrides && typeof overrides === 'object' && !Array.isArray(overrides) &&
    Object.hasOwn(overrides, name) && parseFeatureFlagValue(overrides[name])
}

export function readFeatureFlags(source = {}) {
  return resolveFeatureFlags(source)
}

export { parseFeatureFlagValue }
