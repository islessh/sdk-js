const INSPECT = Symbol.for("nodejs.util.inspect.custom");

/**
 * Keep these fields of an object out of `console.log` and `util.inspect`
 * output. They stay readable, and `JSON.stringify` still includes them.
 */
export function hide<T extends object>(value: T, ...fields: (keyof T)[]): T {
  Object.defineProperty(value, INSPECT, {
    configurable: true,
    value: () => {
      const shown = { ...value } as Record<PropertyKey, unknown>;
      for (const field of fields) if (shown[field] != null) shown[field] = "[hidden]";
      return shown;
    },
  });
  return value;
}
