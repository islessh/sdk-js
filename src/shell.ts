/** Shell text inserted into a command without quoting. Create it with `raw`. */
export class Raw {
  /** The text inserted into the script. */
  readonly text: string;

  /** @internal */
  constructor(text: string) {
    this.text = text;
  }

  /** Returns the text. */
  toString(): string {
    return this.text;
  }
}

/**
 * Mark trusted shell text to interpolate without quoting, such as a pipeline
 * or a glob: ``box`ls ${raw("*.log")}` ``. Never pass it untrusted input.
 */
export function raw(text: string): Raw {
  return new Raw(text);
}

/** Quote one value so a POSIX shell reads it back as exactly one word. Returns a `Raw` value unchanged. */
export function quote(value: unknown): string {
  if (value instanceof Raw) return value.text;
  const text = String(value);
  if (/^[A-Za-z0-9_\/:=.,@%+-]+$/.test(text)) return text;
  return `'${text.replaceAll("'", `'\\''`)}'`;
}

/**
 * Build a shell script from a template literal. Interpolated values are quoted
 * so the shell never reads them as syntax. An array becomes one word per item.
 */
export function script(strings: TemplateStringsArray, values: unknown[]): string {
  let out = strings[0] ?? "";
  values.forEach((value, index) => {
    out += Array.isArray(value) ? value.map(quote).join(" ") : quote(value);
    out += strings[index + 1] ?? "";
  });
  return out;
}
