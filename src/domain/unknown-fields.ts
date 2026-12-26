/**
 * Field names come from files, so a name is data. Plain assignment of
 * `__proto__` sets the prototype instead of adding a field (OTSK-738).
 */
export function defineField(target: object, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}
