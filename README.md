# @islessh/sdk

Run commands and manage persistent Linux sandboxes from Node.js 22+, Bun, Deno or a browser. Install with `npm install @islessh/sdk` and supply `ISLES_API_KEY` on the server. Keep organization credentials out of browser bundles.

```ts
import { isle, Isles } from "@islessh/sdk";

const box = await isle("demo");
const file = "/etc/os-release";
const { stdout } = await box`cat ${file}`;
console.log(stdout);

const client = new Isles();
const { state, health, operation } = await client.api.getSandbox({ name: "demo" });
console.log(state, health, operation);
```

`isle("demo")` creates the sandbox if missing and starts it if necessary. Creation options apply on first use. Omit the name for a new sandbox with a generated name: `isle()` or `isle({ idleTimeout: 900 })`. Use `client.get("demo")` for inspection without starting it, or `client.api.createNamedSandbox({ name: "demo" })` to reject an existing name.

Keep interpolated values in the command template. The SDK quotes them for their shell context and rejects unsupported positions. Pass an argument array to bypass the shell. Use `for await (const box of client.iterate())` for paginated inventory.

`client.api` exposes the generated HTTP operations and `api` exports the wire types. The higher-level handles also manage execution, files, desktop and streaming. Stopping a sandbox discards memory and retains the disk.

## Resize a sandbox

Use `await box.resize(2)` to resize a stopped sandbox. It stays stopped. To resize a running or sleeping sandbox, save your work and use `await box.resize(2, { restart: true })`. Restarting ends processes and keeps files on disk.

Choose size 1, 2, 4 or 8. Each unit provides 2 vCPUs and 4 GiB of memory. The default is 1, and 2 is recommended for coding agents: `isle("demo", { size: 2 })`. Read the result from `box.info.size` and `box.state`.

[Documentation](https://docs.isles.sh) | [MIT](LICENSE)
