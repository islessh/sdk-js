// End-to-end tests against an isles dev stack, not run in CI. Use a key for an organization
// that holds nothing else: they delete its sandboxes named sdk-* and change its environments.
import assert from "node:assert/strict";
import { createSocket } from "node:dgram";
import { after, before, test } from "node:test";

import { ExecError, Isles, IslesError, isle, quote, raw, Sandbox } from "../src/index.ts";

let box: Sandbox;
if (process.env.ISLES_DISPOSABLE_STACK !== "1" ||
    !/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\/?$/.test(process.env.ISLES_API_URL ?? "") ||
    !process.env.ISLES_API_KEY) {
  throw new Error("Integration tests require ISLES_DISPOSABLE_STACK=1, a loopback API URL and an isolated API key");
}
const client = new Isles();

before(async () => {
  for (const old of await client.list()) if (old.name.startsWith("sdk-")) await old.rm();
  box = await isle("sdk-a");
});

after(async () => {
  for (const old of await client.list()) if (old.name.startsWith("sdk-")) await old.rm();
});

test("isle() gives a running sandbox, and the same one again", async () => {
  assert.equal(box.state, "running");
  const again = await isle("sdk-a");
  assert.equal(again.info.created_at, box.info.created_at);
});

test("the sandbox is the command runner, and still itself", async () => {
  assert.equal(await box`echo short`.text(), "short");
  assert.equal(await box(["echo", "by argv"]).text(), "by argv");
  assert.equal(await box.exec`echo long`.text(), "long");
  assert.ok(box instanceof Sandbox);
  assert.equal(box.name, "sdk-a");
  assert.equal(typeof box, "function");
});

test("exec returns output and status", async () => {
  const result = await box`echo hello; echo oops >&2`;
  assert.deepEqual({ ...result }, { code: 0, signal: 0, stdout: "hello\n", stderr: "oops\n", ok: true });
  assert.equal(await box`uname -s`.text(), "Linux");
});

test("interpolated values are data, never shell syntax", async () => {
  const nasty = `it's "quoted" $(touch /tmp/pwned) ; rm -rf / \n second line`;
  assert.equal((await box`printf %s ${nasty}`).stdout, nasty);
  assert.equal((await box`printf %s "hello ${nasty}" '${nasty}'`).stdout, `hello ${nasty}${nasty}`);
  assert.throws(() => box`echo $((1 + ${nasty}))`, /a value cannot go/);
  assert.equal((await box`test -e /tmp/pwned`.nothrow()).code, 1);
  assert.equal(await box`printf '%s,' ${["a b", "c"]}`.text(), "a b,c,");
  assert.equal(quote("plain-word_1.txt"), "plain-word_1.txt");
});

test("a failing command throws with its output, unless told not to", async () => {
  await assert.rejects(
    async () => await box`echo nope >&2; exit 3`,
    (error) => error instanceof ExecError && error.result.code === 3 && error.result.stderr === "nope\n",
  );
  assert.equal((await box`exit 3`.nothrow()).code, 3);
  const killed = await box`kill -TERM $$`.nothrow();
  assert.deepEqual([killed.code, killed.signal], [-1, 15]);
  await assert.rejects(async () => await box.exec(["/no/such/program"]), IslesError);
});

test("argv form, env, cwd and stdin", async () => {
  assert.equal(await box.exec(["printf", "%s", "a b"]).text(), "a b");
  assert.equal(await box`echo $GREETING $PWD`.env({ GREETING: "hi" }).cwd("/tmp").text(), "hi /tmp");
  assert.equal(await box`tr a-z A-Z`.stdin("shout").text(), "SHOUT");
});

test("a command runs once, however often it is awaited", async () => {
  const command = box`date +%s%N`;
  const [first, second] = await Promise.all([command, command]);
  assert.equal(first, second);
  assert.equal(await command.text(), first.stdout.trim());
  assert.throws(() => command.cwd("/tmp"), { code: "started" });
});

test("runners layer defaults, and each command can override them", async () => {
  const app = box.with({ cwd: "/tmp", env: { A: "1", B: "1" }, nothrow: true });
  const root = app.with({ user: "root", env: { B: "2" } });
  assert.equal(await root`echo $A $B $C $(id -u) $PWD`.env({ C: "3" }).text(), "1 2 3 0 /tmp");
  assert.equal((await app`exit 4`).code, 4);
  await assert.rejects(async () => await app`exit 4`.nothrow(false), { code: 4 });
  assert.equal(await app.exec(["pwd"]).cwd("/").text(), "/");
});

test("raw text goes in unquoted, and nothing else does", async () => {
  assert.equal(await box`echo ${raw("$((1+2))")} ${"$((1+2))"}`.text(), "3 $((1+2))");
});

test("lines stream as they arrive, and leaving early stops the command", async () => {
  const started = Date.now();
  const ticker = box`for i in 1 2 3; do echo line $i; sleep 0.2; done; sleep 100`;
  const seen: string[] = [];
  for await (const line of ticker.lines()) {
    seen.push(line);
    if (seen.length === 3) break;
  }
  assert.deepEqual(seen, ["line 1", "line 2", "line 3"]);
  await assert.rejects(async () => await ticker, { signal: 15 });
  assert.ok(Date.now() - started < 5000);
  assert.deepEqual(await Array.fromAsync(box`printf 'a\nb'`.lines()), ["a", "b"]);
});

test("a command that exits before its input ends does not wait for it", async () => {
  const quiet = box`sleep 100`;
  assert.equal(await box`echo done`.stdin(quiet).text(), "done");
  await assert.rejects(async () => await quiet, { signal: 15 });
});

test("many commands share one connection", async () => {
  const results = await Promise.all(Array.from({ length: 20 }, (_, i) => box`echo ${i}`.text()));
  assert.deepEqual(results, Array.from({ length: 20 }, (_, i) => String(i)));
});

test("large output arrives complete and in order", async () => {
  const result = await box`seq 1 200000`;
  const lines = result.stdout.trimEnd().split("\n");
  assert.equal(lines.length, 200000);
  assert.equal(lines.at(-1), "200000");
});

test("a process can be driven: streaming, stdin, signals", async () => {
  let seen = "";
  const cat = await box.spawn(["cat"], { stdin: true, onStdout: (chunk) => (seen += new TextDecoder().decode(chunk)) });
  cat.write("one\n");
  cat.write("two\n");
  cat.closeStdin();
  assert.deepEqual(await cat.exited, { code: 0, signal: 0 });
  assert.equal(seen, "one\ntwo\n");

  const sleeper = await box.spawn(["sleep", "1000"]);
  sleeper.kill(9);
  assert.deepEqual(await sleeper.exited, { code: -1, signal: 9 });
});

test("a process outlives the connection and can be followed again", async () => {
  const started = await box.spawn(["sh", "-c", "for i in 1 2 3 4 5 6; do echo tick $i; sleep 0.3; done"]);
  assert.ok(started.processId > 0);
  box.close();
  await assert.rejects(started.exited, IslesError);

  let output = "";
  const fresh = await new Isles().get("sdk-a");
  const followed = await fresh.attach(started.processId, 0, { onStdout: (chunk) => (output += new TextDecoder().decode(chunk)) });
  assert.equal((await followed.exited).code, 0);
  assert.equal(output, "tick 1\ntick 2\ntick 3\ntick 4\ntick 5\ntick 6\n");
  fresh.close();
});

test("files", async () => {
  const bytes = crypto.getRandomValues(new Uint8Array(60000));
  await box.write("/work/deep/data.bin", bytes, { mode: 0o600 });
  assert.deepEqual(await box.read("/work/deep/data.bin"), bytes);
  assert.equal(await box`stat -c %a /work/deep/data.bin`.text(), "600");
  await box.write("/work/note.txt", "héllo\n");
  assert.equal(await box.readText("/work/note.txt"), "héllo\n");
  await assert.rejects(box.read("/no/such/file"), (error) => error instanceof IslesError && error.code === "not_found");
});

test("urls", async () => {
  assert.equal(box.info.host, "sdk-a.isles.run");
  assert.equal(box.url(3000), "https://sdk-a--3000.isles.run/");
  assert.equal(box.url(3000, { withToken: true }), `https://sdk-a--3000.isles.run/?isles_token=${box.token}`);
  assert.deepEqual(await box.expose(3000), { port: 3000, kind: "https", url: "https://sdk-a--3000.isles.run/" });
  assert.equal(box.url(3000, { withToken: true }), "https://sdk-a--3000.isles.run/");
  await box.unexpose(3000);
  assert.deepEqual(box.info.ports, []);
});

test("a port can be opened to anyone, over TCP and UDP", async () => {
  await box.spawn(["python3", "-m", "http.server", "8123"]);
  await box.spawn(["python3", "-c", 'import socket; s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM); s.bind(("", 8123)); [s.sendto(d, a) for d, a in iter(lambda: s.recvfrom(2048), None)]']);
  const opened = await box.expose(8123, { raw: true });
  assert.ok(opened.kind === "raw");
  assert.equal(opened.address, `sdk-a.isles.run:${opened.public_port}`);
  assert.deepEqual(await box.expose(8123, { raw: true }), opened);
  // Sandbox hostnames do not resolve in the test setup; the node is local.
  let status = 0;
  for (let attempt = 0; attempt < 50 && status !== 200; attempt++) {
    status = await fetch(`http://127.0.0.1:${opened.public_port}/`).then((reply) => reply.status, () => 0);
    if (status !== 200) await new Promise((done) => setTimeout(done, 100));
  }
  assert.equal(status, 200);
  const socket = createSocket("udp4");
  const answers: string[] = [];
  socket.on("message", (data) => answers.push(data.toString()));
  for (let attempt = 0; attempt < 50 && answers.length === 0; attempt++) {
    socket.send("ping", opened.public_port, "127.0.0.1");
    await new Promise((done) => setTimeout(done, 100));
  }
  socket.close();
  assert.equal(answers[0], "ping");
  await box.unexpose(8123);
  assert.equal(box.info.ports.length, 0);
  await assert.rejects(fetch(`http://127.0.0.1:${opened.public_port}/`));
});

test("stop shuts down the guest and start preserves only the disk", async () => {
  await box.write("/dev/shm/volatile", "memory");
  await box.write("/home/user/durable", "disk");
  await box.stop();
  assert.equal(box.state, "stopped");
  await assert.rejects(async () => await box`true`, IslesError);
  await box.start();
  assert.equal(box.state, "running");
  assert.equal(await box.readText("/home/user/durable"), "disk");
  await assert.rejects(box.readText("/dev/shm/volatile"));
});

test("fork copies files and processes", async () => {
  await box.write("/work/state.txt", "before fork");
  const pid = await box`nohup sleep 100000 >/dev/null 2>&1 & echo $!`.text();
  const [b, c] = await box.fork(["sdk-b", "sdk-c"]);
  assert.ok(b && c);
  await b.exec`kill -0 ${pid}`;
  await b.write("/work/state.txt", "changed in b");
  assert.equal(await c.readText("/work/state.txt"), "before fork");
  assert.equal(await box.readText("/work/state.txt"), "before fork");
  await assert.rejects(box.fork(["sdk-b"]), (error) => error instanceof IslesError && error.code === "name_taken");
  await Promise.all([b.rm(), c.rm()]);
});

test("snapshots and egress", async () => {
  await box.write("/work/saved.txt", "in the snapshot");
  const snapshot = await box.snapshot();
  assert.ok((await client.snapshots()).some((s) => s.id === snapshot.id));
  const usage = await client.usage();
  assert.ok(usage.snapshots.count >= 1 && usage.snapshots.limit >= usage.snapshots.count);
  assert.ok(usage.sandboxes.count >= 1 && usage.snapshots.stored_bytes_limit > 0);
  const restored = await isle("sdk-b", { from: snapshot.id, egress: { mode: "deny" } });
  assert.equal(await restored.readText("/work/saved.txt"), "in the snapshot");
  assert.equal(restored.info.egress.mode, "deny");
  assert.equal((await restored.exec`curl -s -m 3 -o /dev/null http://1.1.1.1`.nothrow()).ok, false);
  await restored.egress({ mode: "open" });
  await restored.exec`curl -s -m 5 -o /dev/null http://1.1.1.1`;
  await restored.rm();
  await client.removeSnapshot(snapshot.id);
});

test("an idle sandbox falls asleep and wakes when used", async () => {
  const sleepy = await isle("sdk-c", { idleTimeout: 2 });
  assert.equal(sleepy.info.idle_timeout, 2);
  const pid = await sleepy.exec`nohup sleep 100000 >/dev/null 2>&1 & echo $!`.text();

  // A running command keeps it awake well past the timeout.
  await sleepy.exec`sleep 5`;
  assert.equal((await sleepy.refresh()).state, "running");

  sleepy.close();
  const deadline = Date.now() + 20_000;
  while ((await sleepy.refresh()).state !== "sleeping" && Date.now() < deadline) await new Promise((r) => setTimeout(r, 250));
  assert.equal(sleepy.state, "sleeping");

  // Using it wakes it, with its processes where they were.
  const started = Date.now();
  await sleepy.exec`kill -0 ${pid}`;
  console.log(`   woke and ran a command in ${Date.now() - started} ms`);
  assert.equal(await sleepy.readText("/etc/hostname").then((text) => text.length > 0), true);
  await sleepy.setIdleTimeout(0);
  assert.equal(sleepy.info.idle_timeout, 0);
  await sleepy.rm();
});

test("the desktop takes input and gives screenshots", async () => {
  const blank = await box.desktop.screenshot();
  assert.deepEqual([...blank.subarray(1, 4)], [0x50, 0x4e, 0x47]);
  const terminal = await box.spawn(["xterm", "-geometry", "100x30+100+100"]);
  // The shell in the terminal takes a moment to start, and drops what is typed
  // before then; type until it has run the line.
  const written = async () => (await box`test -e /home/user/from-desktop`.nothrow()).ok;
  for (let tries = 0; tries < 20 && !(await written()); tries++) {
    await new Promise((resolve) => setTimeout(resolve, 500));
    await box.desktop.click(400, 300);
    await box.desktop.type("echo desktop-$((40+2)) > /home/user/from-desktop");
    await box.desktop.key("enter");
  }
  assert.equal(await box.readText("/home/user/from-desktop"), "desktop-42\n");
  assert.ok((await box.desktop.screenshot()).length > blank.length);
  await assert.rejects(box.desktop.key("ctrl+nonsense"), (error) => error instanceof IslesError && error.status === 400);
  await box.desktop.setClipboard("from the sdk ✓");
  assert.equal(await box.desktop.clipboard(), "from the sdk ✓");
  assert.equal((await box`xclip -o -selection clipboard`).stdout, "from the sdk ✓");
  terminal.kill();
});

test("commands run as the user, or as who they ask for", async () => {
  assert.equal((await box`whoami`).stdout.trim(), "user");
  assert.equal((await box`sudo -n id -u`).stdout.trim(), "0");
  assert.equal((await box`id -u`.user("root")).stdout.trim(), "0");
});

test("variables and secrets reach a sandbox at its next start", async () => {
  await client.env.set("SDK_TOKEN", "hunter2", { secret: true });
  await client.env.set("SDK_WHERE", "everywhere");
  const own = await box.env.replace([{ name: "SDK_WHERE", kind: "variable", value: "here" }]);
  assert.deepEqual(own.map((entry) => [entry.name, entry.kind, entry.value]), [["SDK_WHERE", "variable", "here"]]);
  assert.deepEqual((await client.env.list()).map((entry) => [entry.name, entry.value]), [["SDK_TOKEN", null], ["SDK_WHERE", "everywhere"]]);
  await box.stop();
  await box.start();
  assert.equal(await box`echo $SDK_TOKEN $SDK_WHERE`.text(), "hunter2 here");
  assert.equal(await box`echo $SDK_WHERE`.env({ SDK_WHERE: "this once" }).text(), "this once");
  await client.env.replace([]);
  await box.env.unset("SDK_WHERE");
  await assert.rejects(client.env.set("ISLES_X", "1"), { code: "invalid" });
});

test("a sandbox made with an environment says which, and when it is outdated", async () => {
  const staging = client.environment("sdk-staging");
  assert.equal((await staging.create({ description: "for the test" })).version, 0);
  await staging.env.set("SDK_WHERE", "staging");
  const made = await client.sandbox("sdk-env", { environment: "sdk-staging" });
  assert.deepEqual([made.info.environment, made.info.environment_outdated], ["sdk-staging", false]);
  await staging.env.set("SDK_NEW", "hunter2", { secret: true });
  const info = await staging.info();
  assert.deepEqual([info.version, info.entries, info.sandboxes], [2, 2, 1]);
  assert.equal((await made.refresh()).info.environment_outdated, true);
  assert.deepEqual((await staging.diff(1, info.version)).added, [{ name: "SDK_NEW", kind: "secret" }]);
  assert.deepEqual((await staging.versions()).map((version) => [version.version, version.changes.map((change) => change.change)]), [[2, ["added"]], [1, ["added"]]]);
  await assert.rejects(staging.remove(), { code: "in_use" });
  await made.rm();
  await staging.remove();
  assert.deepEqual((await client.environments()).map((environment) => environment.name), ["default"]);
});

test("commands and files go to the sandbox's own control name, and a sandbox that is elsewhere by now is found again", async () => {
  // Each sandbox has its own control name, which leads to whichever node holds it.
  const other = await isle("sdk-b");
  assert.equal(new URL(box.info.node.url).hostname, "sdk-a--ctl.isles.run");
  assert.equal(new URL(other.info.node.url).hostname, "sdk-b--ctl.isles.run");
  assert.equal(await other`hostname`.text(), await other.readText("/etc/hostname").then((name) => name.trim()));
  await other.rm();

  // The address it has for the sandbox leads nowhere any more: it asks the API where the sandbox is now.
  const stale = await client.get("sdk-a");
  stale.info.node.url = "https://127.0.0.1:9";
  assert.equal(await stale`echo found`.text(), "found");
  assert.doesNotMatch(stale.info.node.url, /127\.0\.0\.1/);
  stale.info.node.url = "https://127.0.0.1:9";
  assert.equal(typeof (await stale.readText("/etc/hostname")), "string");
  stale.close();

  // A node that says the sandbox is not on it, as the one it was moved from does: the same.
  const real = globalThis.fetch;
  let asked = 0;
  globalThis.fetch = (input, init) => {
    if (String(input).includes("/v1/files") && asked++ === 0) return Promise.resolve(new Response("this sandbox is not on this node\n", { status: 401 }));
    return real(input, init);
  };
  try {
    await box.write("/work/moved.txt", "still here");
    assert.equal(asked, 2);
    assert.equal(await box.readText("/work/moved.txt"), "still here");
  } finally {
    globalThis.fetch = real;
  }
});

test("ssh keys", async () => {
  const line = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl sdk@test";
  const key = await client.addSshKey(line);
  assert.equal(key.name, "sdk@test");
  assert.ok((await client.sshKeys()).some((listed) => listed.id === key.id));
  await assert.rejects(client.addSshKey(line), { code: "key_exists" });
  await client.removeSshKey(key.id);
  assert.ok(!(await client.sshKeys()).some((listed) => listed.id === key.id));
  assert.deepEqual({ user: box.ssh.user, host: box.ssh.host }, { user: "sdk-a", host: "ssh.isles.run" });
});

test("errors carry a code", async () => {
  await assert.rejects(client.get("no-such-sandbox"), (error) => error instanceof IslesError && error.code === "not_found" && error.status === 404);
  await assert.rejects(isle("Bad_Name"), (error) => error instanceof IslesError && error.code === "invalid");
  await assert.rejects(new Isles({ apiKey: "isl_wrong" }).list(), (error) => error instanceof IslesError && error.status === 401);
});
