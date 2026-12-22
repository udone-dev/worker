# worker

Call functions in a web worker, with types. Write the functions in a module, and import it from a worker. No dependencies, about 4 kB.

```ts
// src/mixer.ts
export function mix(a: Float32Array, b: Float32Array): Float32Array {
  return a.map((x, i) => x + b[i]);
}
```

```ts
// src/mixer.worker.ts
import { exposeWorker } from "github.com/udone-dev/worker";
import * as mixer from "./mixer.ts";

exposeWorker(mixer);
```

```ts
// src/main.ts
import { importWorker } from "github.com/udone-dev/worker";
import type * as Mixer from "./mixer.ts";

const mixer = importWorker<typeof Mixer>(new Worker(new URL("./mixer.worker.ts", import.meta.url), { type: "module" }));
const out = await mixer.mix(new Float32Array([1, 2]), new Float32Array([3, 4]));
```

`import type` is erased, so the page does not load the worker's code. The module exports functions alone, and can be tested without a worker. `new Worker(new URL(…))` stays in the app, where bundlers look for it.

A small worker can be one file. It exposes an object, and exports its type for the page:

```ts
// src/mixer.worker.ts
const mixer = exposeWorker({
  mix(a: Float32Array, b: Float32Array): Float32Array {
    return a.map((x, i) => x + b[i]);
  },
});

export type Mixer = typeof mixer;
```

```ts
// src/main.ts
import type { Mixer } from "./mixer.worker.ts";

const mixer = importWorker<Mixer>(new Worker(new URL("./mixer.worker.ts", import.meta.url), { type: "module" }));
```

## What it does

The browser runs the worker and carries the messages, with `Worker` and `postMessage`. A message has no answer of its own, so by hand you number each one, keep a table of who waits for which, and send errors back in some form. That is what this does. A call is a message to the worker, and what the function returns is a message back.

| | the browser's | added here |
|---|---|---|
| a call | `postMessage` | which answer is whose |
| an error | the `error` event of a script that fails | the error of each call, of its class |
| cancelling | `AbortSignal`, which cannot be sent | a message that aborts one in the worker |
| a stream | `async function*` and `for await` | a message for each value read |
| a channel | `MessagePort` | `receive` and `send` that wait |

## Install

In an app built with [udone](https://udone.dev), later than 0.6.1:

```json
{
  "dependencies": {
    "github.com/udone-dev/worker": "git:^0.1.0"
  }
}
```

## Errors

A call rejects with what the function throws. A `RangeError`, `TypeError` and the like, an `AggregateError`, WebAssembly's errors and a `DOMException` keep their class, and every error its name, message, cause and the worker's stack. An error of another class, such as the app's own, arrives as an `Error` with its name.

A worker that does not start, because its script does not load or something throws before it calls `exposeWorker`, rejects its calls with a `WorkerError` whose `reason` is `"failed"`. Call `importWorker` once, right after `new Worker()`, so that it hears of the failure. The script may `await` before it calls `exposeWorker`: calls wait for it.

## Closing

```ts
mixer.close();                               // terminates the worker
using mixer = importWorker<typeof Mixer>(…); // or at the end of the block
```

Calls in flight, and later ones, reject with a `WorkerError` whose `reason` is `"closed"`. Do not end the worker by `worker.terminate()` or, inside it, `self.close()`: the browser tells nobody, and calls would wait forever. So would calls into a script that never calls `exposeWorker`.

So a worker exposes no function named `close`: it is a type error, and an error when the worker starts.

## Cancelling

A function that can be cancelled takes an `AbortSignal` as an argument of its own. The worker gets one that aborts with the page's:

```ts
// worker
async search(query: string, signal: AbortSignal): Promise<Hit[]> { … }

// page
await engine.search("tea", controller.signal);
```

Aborting rejects the call at once with the signal's reason, whether or not the function has stopped. The worker hears of it between tasks, so a loop that never awaits runs on. A signal inside another argument, such as an options object, cannot be sent, and the call rejects with a `DataCloneError`.

## Streaming

An async generator in the worker is an async iterable on the page:

```ts
for await (const frame of decoder.frames(file)) {
  if (enough(frame)) break; // the generator's finally blocks run in the worker
}
```

The page asks for one value at a time, so the worker makes none that is not read.

## Channels

To send values both ways while a function runs, pass it channels, as a Go function takes them. [golikejs](https://jsr.io/@okdaichi/golikejs)'s `Channel` fits, and so does any object with its `receive`, or its `send` and `close`:

```ts
// worker
import { exposeWorker, type Receiver, type Sender } from "github.com/udone-dev/worker";

const gain = exposeWorker({
  async run(input: Receiver<Float32Array>, output: Sender<Float32Array>): Promise<void> {
    for await (const samples of input) await output.send(samples.map((s) => s * 2));
  },
});

// page
import { Channel } from "@okdaichi/golikejs";

const input = new Channel<Float32Array>();
const output = new Channel<Float32Array>(8);
const done = gain.run(input, output).finally(() => {
  input.close();
  output.close();
});
```

The channel stays on the page, and the worker asks for each value, so a `send` waits as it does beside the channel: until the value is received, or there is room for it. A slow worker holds its sender back rather than piling up messages. Each value is a round trip between the threads: send frames, not samples.

The worker has a channel while the call runs. Once the call returns, throws or aborts, its `receive`s reject, and take nothing more. As in Go, nobody closes a channel for you: if the call ends early, whoever reads `output` or sends to `input` waits, so close both when it ends, as above.

In the worker, `receive` and `send` take a `signal`. golikejs's `select` does not work there, as it needs to know at once whether a channel is ready.

## Transferring

Everything is copied unless marked. `transfer` moves what it lists, for an argument, a returned value, or one yielded or sent on a channel; the sender can no longer use it. A mark is for the next send alone:

```ts
await mixer.gain(transfer(samples, [samples.buffer]), 0.5);
```

## Testing

Calls are plain messages with no timers of their own, so [synctest](https://github.com/udone-dev/synctest) sees a call in flight, and the worker's timers run on its clock.

## Not covered

`SharedWorker`, a pool of workers, and functions as arguments. The types of a generic function's results become `unknown`, and of an overloaded one's only the last overload is seen: TypeScript gives no way to carry them over.
