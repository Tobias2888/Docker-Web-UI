const SECRET_KEYS = new Set([
  'password',
  'token',
  'secret',
  'authorization',
  'x-token',
  'x-stack-token',
  'cookie',
  'x-hub-signature-256',
  'auth'
]);

export function redactValue(key: string, value: unknown): unknown {
  const k = key.toLowerCase();
  if (
    SECRET_KEYS.has(k) ||
    k.includes('secret') ||
    k.includes('password') ||
    k.includes('token') ||
    k.includes('token')
  ) {
    return '[REDACTED]';
  }
  return value;
}

export function redactHeaders(headers: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(headers)) out[k] = redactValue(k, v);
  return out;
}

export function redactDeep(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(redactDeep);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      out[k] = redactValue(k, redactDeep(v));
    }
    return out;
  }
  return value;
}

export function scrubSecretsInText(text: string): string {
  return text
    .replace(/(PASSWORD|PASS|TOKEN|SECRET|KEY|AUTH)=(["']?)[^\s"']*\2/gi, '$1=[REDACTED]')
    .replace(/(Bearer\s+)[A-Za-z0-9._-]+/gi, '$1[REDACTED]');
}

export function redactDbUrl(url: string): string {
  try {
    const u = new URL(url);
    if (u.password) u.password = '[REDACTED]';
    return u.toString();
  } catch {
    return url;
  }
}

/** Query parameters that carry credentials (?token= for webhooks, …), masked wherever URLs are logged. */
const SECRET_QUERY_RE = /([?&](?:token|secret|key|password|signature|access_token)=)[^&#]*/gi;

/** A request URL with credential query parameters masked, e.g. `/hook?token=[REDACTED]`. */
export function redactUrl(url: string): string {
  return url.replace(SECRET_QUERY_RE, '$1[REDACTED]');
}
