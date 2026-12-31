import assert from "node:assert/strict";
import { test } from "node:test";
import { inspect } from "node:util";
import { Isles, Sandbox } from "../src/index.ts";

const sample = (name: string) => ({
  name,
  id: "id-" + name,
  revision: 1,
  state: "sleeping",
  health: "healthy",
  operation: null,
  url_token: "private-key",
  ports: [],
  host: name + ".isles.test",
  node: { url: `https://${name}.isles.test`, token: "private-node", expires_at: 9000000000 },
});

test("resize keeps a stopped sandbox stopped and rejects unsupported sizes locally", async () => {
  const calls: unknown[] = [];
  const client = new Isles({
    apiKey: "test",
    fetch: async (url, init) => {
      assert.equal(new URL(String(url)).pathname, "/v1/sandboxes/web");
      if (init?.method === "GET") return Response.json({ ...sample("web"), size: 1, state: "stopped" });
      assert.equal(init?.method, "PATCH");
      const body = JSON.parse(String(init.body));
      calls.push(body);
      return Response.json({ ...sample("web"), state: "stopped", size: body.size, revision: 2 });
    },
  });
  const box = await client.get("web");
  assert.equal(await box.resize(2), box);
  assert.equal(box.info.size, 2);
  assert.equal(box.state, "stopped");
  // @ts-expect-error JavaScript callers can supply a size outside the union.
  await assert.rejects(box.resize(16), { code: "invalid" });
  assert.deepEqual(calls, [{ size: 2, restart: false }]);
});

test("resize propagates refusal, then waits for an explicit restart on the same sandbox", async () => {
  const methods: string[] = [];
  const client = new Isles({
    apiKey: "test",
    fetch: async (_, init) => {
      methods.push(init!.method!);
      const vm = sample("web");
      if (methods.length === 1) return Response.json({ ...vm, size: 1 });
      if (init?.method === "GET") return Response.json({ ...vm, state: "running", size: 4, revision: 3 });
      if (!JSON.parse(String(init?.body)).restart) {
        return Response.json({ error: { code: "wrong_state", message: "stop first" } }, { status: 409 });
      }
      assert.deepEqual(JSON.parse(String(init?.body)), { size: 4, restart: true });
      return Response.json({ ...vm, state: "stopped", operation: "start", size: 4, revision: 2 });
    },
  });
  const box = await client.get("web");
  await assert.rejects(box.resize(4), { code: "wrong_state" });
  assert.equal(box.info.size, 1);
  assert.equal(await box.resize(4, { restart: true }), box);
  assert.equal(box.state, "running");
  assert.equal(box.info.size, 4);
  assert.deepEqual(methods, ["GET", "PATCH", "PATCH", "GET"]);
});

test("pagination follows a cursor and never loses the sandbox runner", async () => {
  const calls: string[] = [];
  const client = new Isles({
    apiKey: "test",
    fetch: async (url, init) => {
      assert.equal(init?.redirect, "manual");
      assert.equal(new Headers(init?.headers).get("authorization"), "Bearer test");
      const path = new URL(String(url));
      calls.push(path.pathname + path.search);
      if (path.pathname.endsWith("/a"))
        return Response.json({ ...sample("a"), revision: 2, state: "running" });
      return Response.json(
        path.searchParams.has("after")
          ? { sandboxes: [sample("b")] }
          : { sandboxes: [sample("a")], next: "a" },
      );
    },
  });
  const [first, second] = await client.list();
  assert.deepEqual(calls, ["/v1/sandboxes", "/v1/sandboxes?after=a"]);
  assert.equal(second.name, "b");
  assert.equal(first.state, "sleeping");
  assert.equal(first.health, "healthy");
  assert.equal(typeof first, "function");
  assert.ok(first instanceof Sandbox);
  assert.doesNotMatch(inspect(first.info), /private-/);
  await Promise.all([first.refresh(), first.refresh()]);
  assert.equal(calls.length, 3);
  assert.equal(first.state, "running");
  assert.equal(await first.refresh(), first);
  assert.equal(first.url(3000, { withToken: true }), "https://a--3000.isles.test/?isles_token=private-key");
});

test("a sandbox is named, or generated when only options are passed", async () => {
  const calls: unknown[] = [];
  const client = new Isles({
    apiKey: "test",
    fetch: async (url, init) => {
      calls.push([init?.method, new URL(String(url)).pathname, JSON.parse(String(init?.body))]);
      return Response.json(sample("a"));
    },
  });
  await client.sandbox();
  await client.sandbox({ idleTimeout: 900, from: "snap" });
  await client.sandbox("a", { idleTimeout: 900 });
  assert.deepEqual(calls, [
    ["POST", "/v1/sandboxes", {}],
    ["POST", "/v1/sandboxes", { from_snapshot: "snap", idle_timeout: 900 }],
    ["PUT", "/v1/sandboxes/a", { idle_timeout: 900 }],
  ]);

  const missing = undefined as string | undefined;
  // @ts-expect-error A name that may be undefined is not accepted.
  await assert.rejects(client.sandbox(missing), { code: "invalid" });
  // @ts-expect-error
  await assert.rejects(client.sandbox(missing, { idleTimeout: 900 }), { code: "invalid" });
  // @ts-expect-error
  await assert.rejects(client.sandbox(null), { code: "invalid" });
  assert.equal(calls.length, 3);
});

test("an explicit null clears the cap and request diagnostics propagate", async () => {
  const client = new Isles({
    apiKey: "test",
    fetch: async (url, init) => {
      if (init?.method === "PUT") return Response.json(sample("a"));
      assert.equal(init?.body, '{"spend_cap_micros":null}');
      return Response.json(
        { error: { code: "rate_limited", message: "slow down", request_id: "log1", retry_after: 6 } },
        { status: 429 },
      );
    },
  });
  const box = await client.sandbox("a");
  await assert.rejects(box.setSpendCap(null), {
    code: "rate_limited",
    status: 429,
    requestId: "log1",
    retryAfter: 6,
  });
});

test("credentials stay on the configured origin", async () => {
  assert.throws(() => new Isles({ apiUrl: "https://password@host" }), { code: "invalid" });
  const client = new Isles({ apiKey: "key", fetch: async () => Response.redirect("https://example.test") });
  await assert.rejects(client.get(".."), TypeError);
  await assert.rejects(client.get("a"), { code: "api_error", status: 302 });
});

test("node access cannot silently switch to a new VM reusing a name", async () => {
  let n = 0;
  const client = new Isles({
    apiKey: "key",
    fetch: async () => Response.json({ ...sample("a"), id: String(n++) }),
  });
  const box = await client.get("a");
  await assert.rejects(box.refresh(), { code: "replaced" });
});

test("query parameters and cancellation cross the generated boundary", async () => {
  const signal = AbortSignal.abort(new Error("cancelled"));
  const client = new Isles({
    apiKey: "key",
    fetch: async (url, init) => {
      const path = new URL(String(url));
      assert.equal(path.searchParams.get("tz"), "Europe/London");
      init?.signal?.throwIfAborted();
      return Response.json({});
    },
  });
  await client.usageDays({ timeZone: "Europe/London" });
  await assert.rejects(client.api.dailyUsage({ query: { tz: "Europe/London" }, signal }), /cancelled/);
});

test("MCP agents are set, preserved and cleared per environment", async () => {
  const bodies: unknown[] = [];
  const client = new Isles({
    apiKey: "test",
    fetch: async (url, init) => {
      assert.equal(new URL(String(url)).pathname, "/v1/environments/dev/connections/tools");
      bodies.push(init?.body ? JSON.parse(String(init.body)) : undefined);
      return Response.json({ name: "tools" });
    },
  });
  await client.connections.attach("tools", "dev", ["codex"]);
  await client.connections.attach("tools", "dev");
  await client.connections.attach("tools", "dev", []);
  assert.deepEqual(bodies, [{ mcp_agents: ["codex"] }, undefined, { mcp_agents: [] }]);
});
