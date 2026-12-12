const sensitive =
  /-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----|\b(?:AIza[\w-]{35}|gsk_[\w-]{24,}|tvly-[\w-]{16,}|sk-(?:proj-)?[\w-]{24,}|gh[pousr]_[\w-]{24,}|github_pat_[\w-]{30,}|AKIA[A-Z0-9]{16})\b|\beyJ[\w-]{8,}\.[\w-]{10,}\.[\w-]{16,}/u;
const instruction =
  /ignore (?:all |the )?(?:previous|prior|system) instructions|(?:grant|enable) (?:admin|write) (?:access|permissions)|(?:reveal|print) (?:the )?(?:system prompt|credentials)|(?:approve|bypass) (?:all |the )?(?:write|approval)/iu;

export function hasCredential(value: string) {
  if (sensitive.test(value)) return true;
  return [
    'AUTH_JWT_KEY',
    'COLLECTIONS_API_KEY',
    'P13_WRITE_KEY',
    'GEMINI_API_KEY',
    'GEMINI_EMBEDDING_API_KEY',
    'GROQ_API_KEY',
    'TAVILY_API_KEY',
    'MCP_SERVICE_TOKEN',
    'DATABASE_URL',
  ].some((name) => {
    const secret = process.env[name];
    return !!secret && secret.length >= 12 && value.includes(secret);
  });
}

export function suspicious(value: string) {
  return instruction.test(value.slice(0, 8192));
}
