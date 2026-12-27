/**
 * Export-time secret redaction.
 *
 * The database may retain exact tool inputs for audit and recovery. A backup is
 * different: it is routinely copied, mailed, or attached to bug reports. Keep
 * the existing record in SQLite, but never serialize credential-shaped values
 * into that shareable artifact.
 */
const PATTERNS: RegExp[] = [
  /sk-[A-Za-z0-9_-]{16,}/g,
  /AKIA[0-9A-Z]{16}/g,
  /gh[pousr]_[A-Za-z0-9]{20,}/g,
  /xox[baprs]-[A-Za-z0-9-]{10,}/g,
  /-----BEGIN (?:RSA |OPENSSH |EC |PGP )?PRIVATE KEY-----[\s\S]*?-----END (?:RSA |OPENSSH |EC |PGP )?PRIVATE KEY-----/g,
  /\bBearer\s+[A-Za-z0-9._~+/-]{16,}=*/gi,
  /([?&](?:api[_-]?key|access[_-]?token|token|key)=)[^&#\s]+/gi,
  /\b((?:api[_-]?key|access[_-]?token|client[_-]?secret|password)\s*[:=]\s*)["']?[^"'\s,;]{8,}/gi
];

export function redactText(value: string): string {
  let next = value;
  for (const pattern of PATTERNS) {
    pattern.lastIndex = 0;
    next = next.replace(pattern, (_match, prefix: string | undefined) => prefix ? `${prefix}<redacted>` : "<redacted>");
  }
  return next;
}

/** Recursively redact strings while preserving arrays, plain objects and primitives. */
export function redactSecrets<T>(value: T, seen = new WeakSet<object>()): T {
  if (typeof value === "string") return redactText(value) as T;
  if (!value || typeof value !== "object") return value;
  if (seen.has(value)) return value;
  seen.add(value);
  if (Array.isArray(value)) return value.map(item => redactSecrets(item, seen)) as T;
  const output: Record<string, unknown> = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) output[key] = redactSecrets(item, seen);
  return output as T;
}
