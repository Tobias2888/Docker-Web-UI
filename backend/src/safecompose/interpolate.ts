/**
 * Fills in ${VAR} the way compose does, so the policy sees what will be deployed and not `${HOME}`. Compose itself
 * has the last word: before a deploy the policy is checked again on the file as compose resolved it.
 */

/** The variables of a .env file, as far as a policy check needs them: no escapes inside quotes. */
export function parseEnvFile(text: string | null): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const line of (text ?? '').split(/\r?\n/)) {
    const m = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*[=:]\s*(.*)$/);
    if (!m) continue;
    const raw = m[2].trim();
    const quoted = raw.match(/^(['"])(.*?)\1/);
    const value = quoted ? quoted[2] : raw.replace(/\s+#.*$/, '');
    vars[m[1]] = quoted?.[1] === "'" ? value : interpolateText(value, vars);
  }
  return vars;
}

export function interpolateText(text: string, vars: Record<string, string>): string {
  let out = '';
  for (let i = 0; i < text.length;) {
    if (text[i] !== '$') {
      out += text[i++];
    } else if (text[i + 1] === '$') {
      out += '$';
      i += 2;
    } else if (text[i + 1] === '{') {
      // To the matching brace: a default may hold variables of its own, as in ${A:-${B}}.
      let depth = 1;
      let end = i + 2;
      while (end < text.length && depth > 0) {
        if (text[end] === '$' && text[end + 1] === '{') depth++;
        else if (text[end] === '}') depth--;
        end++;
      }
      out += expand(text.slice(i + 2, depth === 0 ? end - 1 : end), vars);
      i = end;
    } else {
      const name = text.slice(i + 1).match(/^[A-Za-z_][A-Za-z0-9_]*/)?.[0];
      if (name) out += vars[name] ?? '';
      else out += '$';
      i += 1 + (name?.length ?? 0);
    }
  }
  return out;
}

function expand(expression: string, vars: Record<string, string>): string {
  const m = expression.match(/^([A-Za-z_][A-Za-z0-9_]*)(?:(:?[-+?])([\s\S]*))?$/);
  if (!m) return '';
  const [, name, operator, word = ''] = m;
  const value = vars[name];
  const present = operator?.startsWith(':') ? !!value : value !== undefined;
  if (operator?.endsWith('-')) return present ? value : interpolateText(word, vars);
  if (operator?.endsWith('+')) return present ? interpolateText(word, vars) : '';
  return value ?? '';
}

/** Interpolates every value (not the keys) of a parsed file. */
export function interpolateDeep(value: unknown, vars: Record<string, string>): unknown {
  if (typeof value === 'string') return interpolateText(value, vars);
  if (Array.isArray(value)) return value.map((v) => interpolateDeep(v, vars));
  if (value && typeof value === 'object')
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, interpolateDeep(v, vars)]));
  return value;
}
