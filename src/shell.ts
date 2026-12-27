import { IslesError } from "./errors.ts";

// A leading - is left out: [[ reads an unquoted -n as an operator.
const PLAIN = /^[A-Za-z0-9_\/:.@%+][A-Za-z0-9_\/:.@%+-]*$/;
// Unquoted, the shell reads these as syntax.
const RESERVED = new Set(["case", "coproc", "do", "done", "elif", "else", "esac", "fi", "for", "function", "if", "in", "select", "then", "time", "until", "while"]);

/** Shell text that goes into a command without quoting. Create it with `raw()`. */
export class Raw {
  /** The text you passed to `raw()`. */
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
 * Mark shell text, such as a wildcard or a pipe, so that a template string inserts it without
 * quoting: ``box`ls ${raw("*.log")}` ``. Never pass it user input, because the shell runs whatever
 * is in it.
 */
export function raw(text: string): Raw {
  return new Raw(text);
}

function invalid(message: string): IslesError {
  return new IslesError("invalid", message);
}

function text(value: unknown): string {
  if (value === null || value === undefined) throw new TypeError(`${value} is not a shell word: pass a string`);
  let text: string;
  try {
    text = value instanceof Uint8Array ? new TextDecoder("utf-8", { fatal: true }).decode(value) : String(value);
  } catch {
    throw invalid("a shell word must be valid UTF-8");
  }
  if (text.includes("\0")) throw invalid("a shell word cannot contain a NUL character");
  // A lone surrogate has no UTF-8 form, so the sandbox would receive a different character.
  if (/\p{Cs}/u.test(text)) throw invalid("a shell word cannot contain half of a surrogate pair");
  return text;
}

/**
 * Quote a value so that a POSIX shell reads it as exactly one word. Use it in shell scripts that
 * you build yourself. Values you insert with ``box`...` `` are already quoted.
 *
 * A value from `raw()` is returned unchanged. Throws for `null`, `undefined` and text with a NUL
 * character.
 */
export function quote(value: unknown): string {
  if (value instanceof Raw) return value.text;
  const word = text(value);
  if (PLAIN.test(word) && !RESERVED.has(word)) return word;
  return quoted(word);
}

// A quote is written '"'"' and not '\'': bash misreads the backslash in an array inside $(...).
function inQuotes(word: string): string {
  return word.replaceAll("'", `'"'"'`);
}

function quoted(word: string): string {
  return `'${inQuotes(word)}'`;
}

/**
 * Follows the quoting of a shell script as it is built, to tell how a value
 * must be escaped where it lands. It follows quotes, backslashes, comments,
 * command substitutions and arithmetic. After anything it cannot follow, such
 * as a here-document, it refuses every value: a wrong guess would let one run
 * as code.
 */
class Scanner {
  // A $( in double quotes opens a level with its own quoting and count of open parentheses.
  // The quote is "", ', " or, for a comment, #.
  #quotes = [""];
  #depth = [0];
  // The last four characters, with x in place of an escaped one.
  #seen = "";
  #escaped = false;
  #backticks = false;
  // Open ${ in double quotes, and outside quotes.
  #braces = 0;
  #expansions = 0;
  // Open [ after a name: an array subscript, which the shell evaluates as arithmetic.
  #subscripts = 0;
  // Inside (( ... )), which ends when the level or its count of parentheses falls back to these.
  #arithmetic: { level: number; depth: number } | undefined;
  // Inside =( ... ), an array. bash skips to the next line at an operator in one, even if that line is inside a quoted
  // value, and inside $(...) it reads a backslash in one as text.
  #array: { level: number; depth: number } | undefined;
  // The text ends in a variable's name, as in $HOME, or a ~ prefix, as in ~user, which a value must not continue.
  #named = false;
  #tilde = false;
  #lost = "";

  feed(script: string): void {
    for (const char of script) {
      const top = this.#quotes.length - 1;
      const quote = this.#quotes[top]!;
      const last = this.#seen.slice(-1);
      this.#seen = this.#seen.slice(-3) + char;
      const literal = this.#escaped || quote === "'" || quote === "#";
      if (this.#escaped) {
        this.#escaped = false;
        this.#seen = this.#seen.slice(0, -1) + "x";
      } else if (quote === "'") {
        if (char === "'") this.#quotes[top] = "";
      } else if (quote === "#") {
        if (char === "\n") this.#quotes[top] = "";
      } else if (char === "\\") {
        this.#escaped = true;
        if (this.#backticks) this.#lost = "a backslash inside backticks";
        else if (this.#array && !quote) this.#lost = "a backslash inside =(...)";
      } else if (char === "$" && last === "$") {
        this.#seen = this.#seen.slice(0, -1) + "x";
      } else if (char === "`") {
        this.#backticks = !this.#backticks;
        if (quote) this.#lost = "backticks inside double quotes";
      } else if (char === "[" && last === "$") {
        this.#lost = "$[...] arithmetic";
      } else if (quote === '"') {
        if (char === '"') {
          this.#quotes[top] = "";
          if (this.#braces) this.#lost = "a quote inside ${...} inside double quotes";
        } else if (char === "(" && last === "$") {
          this.#quotes.push("");
          this.#depth.push(0);
        } else if (char === "{" && last === "$") {
          this.#braces++;
        } else if (char === "}" && this.#braces) {
          this.#braces--;
          if (last === ":") this.#lost = "a ${...} that ends in :";
        }
      } else if (char === "'" || char === '"') {
        this.#quotes[top] = char;
        if (char === "'" && last === "$") this.#lost = "$'...' quoting";
      } else if (char === "#" && (!last || " \t\n;&|()".includes(last))) {
        this.#quotes[top] = "#";
      } else if (this.#array && (this.#subscripts ? ";|&<>()".includes(char) : this.#depth[top] === this.#array.depth + 1 && ";|&<>(".includes(char) && !(char === "(" && last === "$"))) {
        this.#lost = "an operator inside =(...)";
      } else if (char === "<" && last === "<") {
        // In arithmetic it shifts bits.
        if (!this.#arithmetic) this.#lost = "a here-document";
      } else if (char === "(") {
        if (last === "(" && !this.#arithmetic) this.#arithmetic = { level: this.#quotes.length, depth: this.#depth[top]! - 1 };
        if (last === "=" && !this.#array) this.#array = { level: this.#quotes.length, depth: this.#depth[top]! };
        this.#depth[top]!++;
      } else if (char === ")") {
        if (this.#depth[top]) {
          this.#depth[top]!--;
        } else if (top > 0) {
          this.#quotes.pop();
          this.#depth.pop();
        }
      } else if (char === "[") {
        if (this.#subscripts || /\w/.test(last) || (this.#array && " \t\n(".includes(last))) this.#subscripts++;
      } else if (char === "]") {
        if (this.#subscripts) this.#subscripts--;
      } else if (char === "{" && last === "$") {
        this.#expansions++;
      } else if (char === "}") {
        if (this.#expansions) this.#expansions--;
        if (last === ":") this.#lost = "a ${...} that ends in :";
      } else if (top > 0 && this.#seen === "case") {
        // A case pattern ends with an unmatched parenthesis.
        this.#lost = "case inside $(...) inside double quotes";
      }
      this.#named = !literal && /\w/.test(char) && (last === "$" || this.#named);
      this.#tilde = !literal && quote === "" && (char === "~" || (this.#tilde && !" \t\n/;|&()<>".includes(char)));
      const level = this.#quotes.length;
      const closed = (open: { level: number; depth: number } | undefined) => open && (level < open.level || (level === open.level && this.#depth[level - 1]! <= open.depth));
      if (closed(this.#arithmetic)) this.#arithmetic = undefined;
      if (closed(this.#array)) this.#array = undefined;
    }
  }

  /** Returns the quote a value here is inside, or "" for none. Throws where no escaping is safe. */
  place(): string {
    const quote = this.#quotes[this.#quotes.length - 1]!;
    let where: string;
    if (this.#lost) where = `after ${this.#lost} in a shell script`;
    else if (quote === "#") where = "inside a comment in a shell script";
    else if (this.#backticks) where = "inside backticks in a shell script. Use $(...) instead";
    else if (this.#arithmetic) where = "inside ((...)) arithmetic in a shell script";
    else if (this.#subscripts) where = "inside [...] after a name in a shell script";
    else if (this.#braces) where = "inside ${...} inside double quotes in a shell script";
    else if (this.#expansions) where = "inside ${...} in a shell script";
    else if (this.#escaped) where = "after a backslash in a shell script";
    else if (quote !== "'" && this.#seen.endsWith("$")) where = "after $ in a shell script";
    else return quote;
    throw invalid(`a value cannot go ${where}`);
  }

  /** True if a plain word here could read as more of a variable's name, directly or after brace expansion, or of a ~ prefix. */
  get named(): boolean {
    return this.#named || this.#tilde || (this.#quotes[this.#quotes.length - 1] === "" && this.#seen.endsWith("}"));
  }
}

/** `named` is true where a plain word would read as part of a variable's name. */
function word(value: unknown, place: string, named: boolean): string {
  if (Array.isArray(value)) {
    if (place) throw invalid("a list cannot go inside quotes in a shell script");
    return value.map((item, index) => (named && index === 0 ? quoted(text(item)) : quote(item))).join(" ");
  }
  if (place === "'") return inQuotes(text(value));
  // Closing and opening the quotes again ends the name.
  if (place === '"') return (named ? '""' : "") + text(value).replace(/[\\"$`]/g, "\\$&");
  return named ? quoted(text(value)) : quote(value);
}

/**
 * Build a shell script from a template literal. The shell reads each
 * interpolated value as text, never as syntax.
 *
 * A value outside quotes becomes one quoted word, and an array one word per
 * item. A value inside quotes is escaped for them. A `Raw` value goes in as it
 * is. Throws `IslesError` with code `invalid` where no escaping is safe: after
 * a backslash or `$`, inside backticks, a comment, `${...}`, arithmetic or an
 * array subscript, and after a here-document.
 */
export function script(strings: readonly string[], values: unknown[]): string {
  const scanner = new Scanner();
  let out = strings[0] ?? "";
  scanner.feed(out);
  values.forEach((value, index) => {
    const rest = strings[index + 1] ?? "";
    if (value instanceof Raw) {
      out += value.text;
      scanner.feed(value.text);
    } else {
      // Before = or [, a plain word would name the variable to assign, and before < or > the descriptor to redirect.
      const assigned = /^(\w*(\+?=|\[)|\d*[<>])/.test(rest);
      const place = scanner.place();
      const added = word(value, place, scanner.named || (assigned && !place));
      out += added;
      if (added) scanner.feed("x");
    }
    out += rest;
    scanner.feed(rest);
  });
  return out;
}
