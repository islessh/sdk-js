# @islessh/sdk

TypeScript SDK for [isles](https://isles.sh) sandboxes. Node 22 or later, Bun, Deno and browsers. No dependencies.

## Install

```sh
npm install @islessh/sdk
```

## Example

Set `ISLES_API_KEY` to an API key, then:

```ts
import { isle } from "@islessh/sdk";

const box = await isle("demo");
const { stdout } = await box`uname -a`;
console.log(stdout);

const server = await box.spawn(["python3", "-m", "http.server", "8080"]);
server.detach();
await box.expose(8080);
console.log(box.url(8080));
```

`isle("demo")` returns the sandbox named `demo` and creates it if it does not exist.

## Docs

https://docs.isles.sh

## License

MIT
