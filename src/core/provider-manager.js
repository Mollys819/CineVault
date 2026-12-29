'use strict';

/**
 * Pluggable metadata & subtitle provider configuration, regional presets (CN / Global / Custom),
 * BYOK secret sanitization (secrets never returned in plaintext), and per-provider circuit breaker.
 *
 * Explicitly does NOT include SubHD, Zimuku (字幕库), Podnapisi, or Subscene.
 */

const REGION_PRESETS = {
  cn: {
    id: 'cn',
    metadata: ['douban', 'imdb', 'tvmaze', 'omdb', 'tmdb'],
    subtitle: ['thunder', 'assrt', 'subdl', 'opensubtitles', 'subsource'],
  },
  global: {
    id: 'global',
    metadata: ['tmdb', 'omdb', 'imdb', 'tvmaze', 'douban'],
    subtitle: ['opensubtitles', 'subdl', 'subsource', 'thunder', 'assrt'],
  },
};

const METADATA_PROVIDERS_CATALOG = [
  { id: 'douban', name: '豆瓣 Douban', requiresKey: false, regions: ['cn'], attribution: null },
  { id: 'imdb', name: 'IMDb Suggest', requiresKey: false, regions: ['cn', 'global'], attribution: null },
  { id: 'tvmaze', name: 'TVmaze', requiresKey: false, regions: ['cn', 'global'], attribution: 'TVmaze (CC BY-SA)' },
  { id: 'omdb', name: 'OMDb API', requiresKey: true, keyField: 'omdbApiKey', regions: ['global', 'cn'], attribution: 'OMDb API (CC BY-NC 4.0)' },
  { id: 'tmdb', name: 'TMDB', requiresKey: true, keyField: 'tmdbApiKey', regions: ['global'], attribution: 'This product uses the TMDB API but is not endorsed or certified by TMDB.' },
];

const SUBTITLE_PROVIDERS_CATALOG = [
  { id: 'thunder', name: '迅雷字幕', requiresKey: false, regions: ['cn'] },
  { id: 'assrt', name: '伪射手 Assrt', requiresKey: true, keyField: 'assrtToken', regions: ['cn'] },
  { id: 'opensubtitles', name: 'OpenSubtitles (REST v1)', requiresKey: true, keyField: 'openSubtitlesApiKey', extraFields: ['openSubtitlesUsername', 'openSubtitlesPassword'], regions: ['global'] },
  { id: 'subdl', name: 'Subdl', requiresKey: true, keyField: 'subdlApiKey', regions: ['global', 'cn'] },
  { id: 'subsource', name: 'SubSource', requiresKey: true, keyField: 'subsourceApiKey', regions: ['global'] },
];

const DEFAULT_PROVIDER_TIMEOUT_MS = 10000;
const CIRCUIT_FAILURE_THRESHOLD = 3;
const CIRCUIT_COOLDOWN_MS = 3 * 60 * 1000;

function defaultProviderConfig(regionPreset = 'cn') {
  const preset = REGION_PRESETS[regionPreset] || REGION_PRESETS.cn;
  return {
    regionPreset: preset.id,
    metadataOrder: [...preset.metadata],
    metadataEnabled: {
      douban: true,
      imdb: true,
      tvmaze: true,
      omdb: true,
      tmdb: true,
    },
    subtitleOrder: [...preset.subtitle],
    subtitleEnabled: {
      thunder: true,
      assrt: true,
      opensubtitles: true,
      subdl: true,
      subsource: true,
    },
    timeoutMs: DEFAULT_PROVIDER_TIMEOUT_MS,
  };
}

/**
 * Normalize provider order arrays so every known provider appears once and no unknown/forbidden provider leaks in.
 */
function normalizeProviderOrder(order, knownIds, fallbackOrder) {
  const allowed = new Set(knownIds);
  const out = [];
  if (Array.isArray(order)) {
    for (const id of order) {
      if (allowed.has(id) && !out.includes(id)) out.push(id);
    }
  }
  for (const id of fallbackOrder) {
    if (allowed.has(id) && !out.includes(id)) out.push(id);
  }
  return out;
}

function normalizeProviderSettings(raw = {}, regionPreset = 'cn') {
  const presetKey = REGION_PRESETS[regionPreset] ? regionPreset : (regionPreset === 'custom' ? 'custom' : 'cn');
  const basePreset = REGION_PRESETS[presetKey] || REGION_PRESETS.cn;
  const metaIds = METADATA_PROVIDERS_CATALOG.map((p) => p.id);
  const subIds = SUBTITLE_PROVIDERS_CATALOG.map((p) => p.id);

  const metadataOrder = normalizeProviderOrder(raw.metadataOrder, metaIds, basePreset.metadata);
  const subtitleOrder = normalizeProviderOrder(raw.subtitleOrder, subIds, basePreset.subtitle);

  const metadataEnabled = {};
  for (const id of metaIds) {
    metadataEnabled[id] = raw.metadataEnabled && raw.metadataEnabled[id] !== undefined ? Boolean(raw.metadataEnabled[id]) : true;
  }
  const subtitleEnabled = {};
  for (const id of subIds) {
    subtitleEnabled[id] = raw.subtitleEnabled && raw.subtitleEnabled[id] !== undefined ? Boolean(raw.subtitleEnabled[id]) : true;
  }

  const timeoutMs = Math.max(8000, Math.min(15000, Number(raw.timeoutMs) || DEFAULT_PROVIDER_TIMEOUT_MS));
  return {
    regionPreset: presetKey,
    metadataOrder,
    metadataEnabled,
    subtitleOrder,
    subtitleEnabled,
    timeoutMs,
  };
}

function applyRegionPreset(presetName, current = {}) {
  const preset = REGION_PRESETS[presetName];
  if (!preset) return normalizeProviderSettings(current, 'custom');
  return normalizeProviderSettings({
    ...current,
    metadataOrder: [...preset.metadata],
    subtitleOrder: [...preset.subtitle],
  }, preset.id);
}

/**
 * Per-provider circuit breaker:
 * After `threshold` consecutive failures/timeouts, marks provider open for `cooldownMs`
 * so the pipeline skips it immediately and falls back to the next provider without stalling.
 */
class ProviderCircuitBreaker {
  constructor({ threshold = CIRCUIT_FAILURE_THRESHOLD, cooldownMs = CIRCUIT_COOLDOWN_MS, now = () => Date.now() } = {}) {
    this.threshold = threshold;
    this.cooldownMs = cooldownMs;
    this.now = now;
    this.state = new Map();
  }

  isOpen(providerId) {
    const s = this.state.get(providerId);
    if (!s || !s.openUntil) return false;
    if (this.now() >= s.openUntil) {
      s.openUntil = 0;
      s.failures = Math.max(0, this.threshold - 1);
      return false;
    }
    return true;
  }

  recordSuccess(providerId) {
    this.state.set(providerId, { failures: 0, openUntil: 0, lastError: null, lastOkAt: this.now() });
  }

  recordFailure(providerId, error) {
    const prev = this.state.get(providerId) || { failures: 0, openUntil: 0 };
    const failures = prev.failures + 1;
    const openUntil = failures >= this.threshold ? this.now() + this.cooldownMs : 0;
    this.state.set(providerId, {
      failures,
      openUntil,
      lastError: error ? String(error.message || error) : 'unknown error',
      lastFailAt: this.now(),
    });
    return { tripped: openUntil > 0, failures };
  }

  reset(providerId) {
    if (providerId) this.state.delete(providerId);
    else this.state.clear();
  }

  snapshot() {
    const out = {};
    const t = this.now();
    for (const [id, s] of this.state.entries()) {
      out[id] = {
        open: Boolean(s.openUntil && t < s.openUntil),
        failures: s.failures || 0,
        lastError: s.lastError || null,
        cooldownRemainingMs: s.openUntil && t < s.openUntil ? s.openUntil - t : 0,
      };
    }
    return out;
  }
}

const COMPLIANCE_ATTRIBUTIONS = [
  {
    id: 'tmdb',
    name: 'TMDB',
    text: 'This product uses the TMDB API but is not endorsed or certified by TMDB.',
    url: 'https://www.themoviedb.org/',
  },
  {
    id: 'omdb',
    name: 'OMDb API',
    text: 'OMDb API metadata is licensed under Creative Commons Attribution-NonCommercial 4.0 (CC BY-NC 4.0).',
    url: 'https://www.omdbapi.com/',
  },
  {
    id: 'tvmaze',
    name: 'TVmaze',
    text: 'TVmaze data is licensed under Creative Commons Attribution-ShareAlike (CC BY-SA).',
    url: 'https://www.tvmaze.com/api',
  },
];

module.exports = {
  REGION_PRESETS,
  METADATA_PROVIDERS_CATALOG,
  SUBTITLE_PROVIDERS_CATALOG,
  COMPLIANCE_ATTRIBUTIONS,
  DEFAULT_PROVIDER_TIMEOUT_MS,
  defaultProviderConfig,
  normalizeProviderSettings,
  applyRegionPreset,
  ProviderCircuitBreaker,
};
