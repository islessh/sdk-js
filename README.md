# Isles TypeScript SDK

Run code in [Isles](https://isles.sh) sandboxes: Linux machines with their own disk, memory and URLs that sleep when idle.

[Docs](https://docs.isles.sh) · [Quickstart](https://docs.isles.sh/quickstart) · [SDK reference](https://docs.isles.sh/reference/sdk/)

## Install

```sh
npm install @islessh/sdk
```

Requires Node.js 22+, Bun or Deno.

## Quickstart

Create an API key in the [dashboard](https://app.isles.sh) and set it as `ISLES_API_KEY`.

```ts
import { isle } from "@islessh/sdk";

const box = await isle();

await box.write("/home/user/hello.py", "print('Hello from Isles')");
console.log(await box`python3 hello.py`.text());

await box.rm();
```

To reuse a sandbox, give it a name. `isle("acme-dev")` returns the existing sandbox or creates it. Names are globally unique.

```ts
const box = await isle("acme-dev", { size: 4, idleTimeout: 900 });
```

## Run commands

Values in a template string are shell-quoted:

```ts
const message = "it's done";
await box`git commit -m ${message}`;
```

Stream the output line by line:

```ts
for await (const line of box`npm test`.lines()) console.log(line);
```

A non-zero exit code throws `ExecError`. Use `.nothrow()` to check it yourself:

```ts
const { code, stderr } = await box`npm test`.nothrow();
```

## Serve a web app

```ts
await box.spawn(["python3", "-m", "http.server", "8080"]);
console.log(box.url(8080, { withToken: true }));
```

Ports are private, and the token in the URL grants access to them. `box.expose(8080)` makes a port public.

## Snapshots

```ts
const snapshot = await box.snapshot();
const copy = await isle({ from: snapshot.id });
```

## Use the client

`isle()` reads `ISLES_API_KEY`. To pass a key, or to manage environments, connections and billing, create a client:

```ts
import { Isles } from "@islessh/sdk";

const isles = new Isles({ apiKey: process.env.ACME_ISLES_KEY });
const boxes = await isles.list();
```

`isles.api` has a typed method for every endpoint of the [HTTP API](https://docs.isles.sh/reference/api/).

Keep API keys server-side. In the browser, use [`viewDesktop()`](https://docs.isles.sh/sandboxes/desktop#show-it-in-your-own-page) to show a sandbox's desktop.

## More

- [Run commands](https://docs.isles.sh/sandboxes/commands)
- [Give each user a sandbox](https://docs.isles.sh/guides/sandbox-per-user)
- [Run untrusted code from an agent](https://docs.isles.sh/guides/untrusted-code)
- [Errors](https://docs.isles.sh/errors)

## License

[MIT](https://github.com/islessh/sdk-js/blob/main/LICENSE)
