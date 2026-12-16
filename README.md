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

In a command template, the shell reads each interpolated value as text, never as syntax: ``box`grep ${pattern} "${dir}/log"` ``. A value is quoted or escaped for where it sits, and refused where neither is safe.

## Docs

https://docs.isles.sh

## License

MIT
