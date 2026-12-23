// Shared defaults for the Custom instructions service plugin.

export const DEFAULT_MAX_BYTES = 32768;
export const MAX_MAX_BYTES = 1048576;
export const DEFAULT_FALLBACK_FILENAMES = ["CLAUDE.md"];

export const DEFAULT_SETTINGS = Object.freeze({
  maxBytes: DEFAULT_MAX_BYTES,
  fallbackFilenames: DEFAULT_FALLBACK_FILENAMES,
  codexGlobalEnabled: true
});

export function defaultSettings() {
  return {
    maxBytes: DEFAULT_SETTINGS.maxBytes,
    fallbackFilenames: [...DEFAULT_SETTINGS.fallbackFilenames],
    codexGlobalEnabled: DEFAULT_SETTINGS.codexGlobalEnabled
  };
}
