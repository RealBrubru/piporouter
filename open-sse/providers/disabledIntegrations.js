// These flows depended on credentials that are excluded from this distribution.
const disabledOAuth = new Set(["gemini", "gemini-cli", "antigravity", "iflow"]);

export function isOAuthDisabled(provider) {
  return disabledOAuth.has(provider);
}

export const OAUTH_DISABLED_MESSAGE = "This OAuth integration is unavailable in PipoRouter.";
export const EDGE_TTS_DISABLED_MESSAGE = "Edge TTS is unavailable in PipoRouter.";
