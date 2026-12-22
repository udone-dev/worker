# worker

Call functions in a web worker, with types. The worker serves an object of functions; the page calls them as async functions, and reads async generators with `for await`. No dependencies.

```ts
// src/mix_worker.ts
import { serve } from "github.com/udone-dev/worker";

export const api = serve({
  mix(a: Float32Array, b: Float32Array): Float32Array {
    return a.map((x, i) => x + b[i]);
  },
});
```

```ts
// src/main.ts
import { connect } from "github.com/udone-dev/worker";
import type { api } from "./mix_worker.ts";

const mixer = connect<typeof api>(new Worker(new URL("./mix_worker.ts", import.meta.url), { type: "module" }));
const out = await mixer.mix(new Float32Array([1, 2]), new Float32Array([3, 4]));
```

`import type` is erased, so the page does not load the worker's code. `new Worker(new URL(…))` stays in the app, where bundlers look for it.

## Install

In an app built with [udone](https://udone.dev):

```json
{
  "dependencies": {
    "github.com/udone-dev/worker": "git:^0.1.0"
  }
}
```

## Errors

A call rejects with what the function throws. A built-in error keeps its class, and every error its name, message, cause and the worker's stack. An error of the app's own class arrives as an `Error` with its name.

A worker that does not start, because its script does not load or throws at its top level, rejects the calls in flight and later ones with a `WorkerError`, rather than leaving them waiting. Call `connect` right after `new Worker()`, so that it hears of the failure.

## Terminating

`mixer[Symbol.dispose]()`, or `using mixer = connect(…)`, terminates the worker and rejects the calls in flight with a `WorkerError`. `worker.terminate()` does not tell anyone, so calls in flight would wait forever: dispose instead.

## Cancelling

A function that can be cancelled takes an `AbortSignal` as an argument of its own. The page passes its signal there, and the worker gets one that aborts with it:

```ts
// worker
async search(query: string, signal: AbortSignal): Promise<Hit[]> { … }

// page
await engine.search("tea", controller.signal);
```

Aborting rejects the call at once with the signal's reason, whether or not the function has stopped. A signal inside another argument, such as an options object, cannot be sent, and the call rejects with a `DataCloneError`.

## Streaming

An async generator in the worker is an async iterable on the page:

```ts
for await (const frame of decoder.frames(file)) {
  if (enough(frame)) break; // the generator's finally blocks run in the worker
}
```

The page asks for one value at a time, so the worker makes none that is not read.

## Channels

To send values both ways while a function runs, pass it channels, as a Go function takes them. [golikejs](https://jsr.io/@okdaichi/golikejs)'s `Channel` fits, and so does any object with its `receive`, `send` and `close`:

```ts
// worker
import { serve, type Receiver, type Sender } from "github.com/udone-dev/worker";

export const api = serve({
  async gain(input: Receiver<Float32Array>, output: Sender<Float32Array>): Promise<void> {
    for await (const samples of input) await output.send(samples.map((s) => s * 2));
    output.close();
  },
});

// page
import { Channel } from "@okdaichi/golikejs";

const input = new Channel<Float32Array>();
const output = new Channel<Float32Array>(8);
const done = audio.gain(input, output); // rejects if the function throws
```

The channel stays on the page, and the worker asks for each value, so a `send` waits as it does beside the channel: until the value is received, or there is room for it. A slow worker holds its sender back rather than piling up messages. Each value is a round trip between the threads, of some 0.1 ms: send frames, not samples.

In the worker, `receive` and `send` take a `signal`. Aborting a `receive` leaves the values that come after for others. `select` does not work there, as it needs to know at once whether a channel is ready. A channel is an argument of its own, not part of another.

## Transferring

Everything is copied unless marked. `transfer` moves what it lists, for an argument, a returned value, or one yielded or sent on a channel; the sender can no longer use it:

```ts
await mixer.gain(transfer(samples, [samples.buffer]), 0.5);
```

## Testing

Calls are plain messages with no timers of their own, so [synctest](https://github.com/udone-dev/synctest) sees a call in flight, and the worker's timers run on its clock.

## Not covered

`SharedWorker`, a pool of workers, and functions as arguments.
