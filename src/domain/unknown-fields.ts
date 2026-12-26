/**
 * Field names come from files, so a name such as `__proto__` or `constructor`
 * is data. Plain assignment of `__proto__` sets the prototype instead of
 * adding a field (OTSK-738).
 */
export function defineField(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * zod skips `__proto__` in a loose object, so every parse of a record puts the
 * input's own `__proto__` fields back on the output, on each checked level.
 * Values zod passed through unchanged are the same reference and already
 * complete, so they are not walked (OTSK-738).
 */
export function restoreProtoKeys<T>(input: unknown, output: T): T {
  if (input === output) return output;
  if (input === null || typeof input !== "object") return output;
  if (output === null || typeof output !== "object") return output;
  const from = input as Record<string, unknown>;
  const to = output as Record<string, unknown>;
  for (const key of Object.keys(to))
    if (Object.hasOwn(from, key)) restoreProtoKeys(from[key], to[key]);
  if (Object.hasOwn(from, "__proto__"))
    defineField(to, "__proto__", from["__proto__"]);
  return output;
}
