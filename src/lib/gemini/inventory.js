export function hasGeminiDeveloperConnections(db) {
  return Boolean(db.get("SELECT 1 FROM providerConnections WHERE provider='gemini' AND authType='apikey' AND isActive=1 LIMIT 1"));
}
