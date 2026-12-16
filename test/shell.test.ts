// Quoting of command templates. Needs no isles stack: node --test test/shell.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";

import { quote, raw } from "../src/index.ts";
import { script } from "../src/shell.ts";

const built = (strings: string[], ...values: unknown[]) => script(strings, values);

test("quote makes one word", () => {
  assert.equal(quote("plain-word_1.txt"), "plain-word_1.txt");
  assert.equal(quote(""), "''");
  assert.equal(quote("a b"), "'a b'");
  assert.equal(quote("it's"), `'it'"'"'s'`);
  assert.equal(quote(42), "42");
  assert.equal(quote("A=1"), "'A=1'");
  assert.equal(quote("-n"), "'-n'");
  assert.equal(quote("done"), "'done'");
  assert.equal(quote(raw("*.log")), "*.log");
  assert.throws(() => quote(null), TypeError);
  assert.throws(() => quote("a\0b"), /NUL/);
  assert.throws(() => quote("a\ud800b"), /surrogate/);
});

test("a value outside quotes is one quoted word", () => {
  const nasty = `it's "quoted" $(touch /tmp/pwned) ; rm -rf / \n second line`;
  assert.equal(built(["printf %s ", ""], nasty), `printf %s ${quote(nasty)}`);
  assert.equal(built(["ls ", ""], ["a b", "c"]), "ls 'a b' c");
  assert.equal(built(["ls ", ""], raw("*.log")), "ls *.log");
});

test("a value inside quotes is escaped for them", () => {
  assert.equal(built(['echo "hello ', '"'], "$(touch /tmp/pwned)"), 'echo "hello \\$(touch /tmp/pwned)"');
  assert.equal(built(['echo "', '"'], 'a"$b`c\\'), 'echo "a\\"\\$b\\`c\\\\"');
  assert.equal(built(["echo '", "'"], "it's"), `echo 'it'"'"'s'`);
  assert.equal(built(['echo "$(printf %s ', ')"'], "a b"), `echo "$(printf %s 'a b')"`);
  assert.throws(() => built(['echo "', '"'], ["a", "b"]), /a list cannot go inside quotes/);
});

test("a value does not join the text around it", () => {
  assert.equal(built(['echo "$HOME', '"'], "abc"), 'echo "$HOME""abc"');
  assert.equal(built(["echo $HOME", ""], "abc"), "echo $HOME'abc'");
  assert.equal(built(["", "=1 env"], "PATH"), "'PATH'=1 env");
  assert.equal(built(["echo ", ">out"], "2"), "echo '2'>out");
  assert.equal(built(["echo {a,$x}", ""], "b"), "echo {a,$x}'b'");
  assert.equal(built(["ls ~", ""], "root"), "ls ~'root'");
  assert.equal(built(["ls ~/", ""], "docs"), "ls ~/docs");
});

test("a value is refused where no escaping is safe", () => {
  const places = [
    ["echo \\", ""],
    ["echo $", ""],
    ["echo `echo ", "`"],
    ["# ", "\n"],
    ["cat <<EOF\n", "\nEOF"],
    ["echo $'a' ", ""],
    ['echo "${X:-', '}"'],
    ["echo ${X:", "}"],
    ['echo "`echo "', '"`"'],
    ['echo "$(case x in x) echo "', '";; esac)"'],
    ["echo $((", "))"],
    ['echo "$((1 + ', '))"'],
    ["echo $(( '", "' ))"],
    ["((", "))"],
    ["echo $[", "]"],
    ["arr[", "]=1"],
    ["x=(a (b)); echo ", ""],
    ["x=(a [ ) b ]; echo ", ""],
    ["echo $(x=(a\\ b ", "))"],
    ['echo "${x:}', '"'],
  ];
  assert.throws(() => built(["echo ", "#", ""], [], "x"), /inside a comment/);
  for (const strings of places) assert.throws(() => built(strings, "x"), /a value cannot go/, strings.join("{}"));
  assert.equal(built(["i=$((1<<2)); echo ", ""], "a b"), "i=$((1<<2)); echo 'a b'");
  assert.equal(built(["x=(a ", "); echo ", ""], "b c", "d"), "x=(a 'b c'); echo d");
});
