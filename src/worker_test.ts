import { test } from "udone:test";
import { assert, assertEquals, assertInstanceOf, assertMatch, assertRejects, assertThrows } from "@std/assert";
import { Channel } from "@okdaichi/golikejs";
import * as synctest from "github.com/udone-dev/synctest";

import { exposeWorker, importWorker, transfer, WorkerError } from "./worker.ts";
import type { Remote, Sender } from "./worker.ts";
import type { Tested } from "./testdata/functions_worker.ts";
import type * as Mixer from "./testdata/mixer.ts";
import type { SlowStart } from "./testdata/slow_start_worker.ts";
import type { Throwing } from "./testdata/throwing_worker.ts";

function start() {
  return importWorker<Tested>(new Worker(new URL("./testdata/functions_worker.ts", import.meta.url), { type: "module" }));
}

// caught is what promise rejects with.
async function caught(promise: Promise<unknown>): Promise<unknown> {
  return await promise.then((value) => {
    throw new Error(`resolved to ${String(value)}`);
  }, (error: unknown) => error);
}

test("a call resolves to what the function returns", async () => {
  using worker = start();

  const sum: number = await worker.add(2, 3);

  assertEquals(sum, 5);
});

test("calls in flight get each their own answer", async () => {
  using worker = start();

  const sums = await Promise.all([worker.add(1, 1), worker.add(2, 2), worker.add(3, 3)]);

  assertEquals(sums, [2, 4, 6]);
});

// Never run: udone check reads it, and each line must be an error.
export function typeErrors(
  worker: ReturnType<typeof start>,
  { callsBack }: Remote<{ callsBack(f: () => void): void }>,
): void {
  // @ts-expect-error an argument of the wrong type
  worker.add("2", 3);
  // @ts-expect-error a function the worker does not expose
  worker.subtract(2, 3);
  // @ts-expect-error a signal where the function takes none
  worker.add(2, 3, new AbortController().signal);
  // @ts-expect-error a generator's call is read, not awaited for a number
  const n: Promise<number> = worker.count("types", 1);
  // @ts-expect-error a channel of another type
  worker.takeOne(new Channel<string>());
  // @ts-expect-error a promise, though the function never returns
  const never: string = worker.fail("range");
  // A function of any answers any, not an iterable.
  const parsed: Promise<{ a: number }> = worker.parse("{}");
  const later: Promise<{ a: number }> = worker.parseLater("{}");
  // @ts-expect-error the worker could send what the channel does not take
  const wide: Sender<number | string> = new Channel<number>();
  // @ts-expect-error a method of a promise would make the object look like one
  exposeWorker({ then: () => 1 });
  // @ts-expect-error close is the page's, to end the worker
  exposeWorker({ close: () => {} });
  // @ts-expect-error a function cannot be sent
  callsBack(() => {});
  void [n, never, parsed, later, wide];
}

test("a script that does not load rejects the calls in flight and later ones", async () => {
  using worker = importWorker<Tested>(new Worker(new URL("./testdata/gone_worker.ts", import.meta.url), { type: "module" }));

  const error = await assertRejects(() => worker.add(1, 1), WorkerError);
  await assertRejects(() => worker.add(1, 1), WorkerError, "did not load");

  assertEquals(error.message, "the worker did not start: its script did not load");
});

test("a script that throws at its top level rejects calls with its message", async () => {
  using worker = importWorker<Throwing>(
    new Worker(new URL("./testdata/throwing_worker.ts", import.meta.url), { type: "module" }),
  );

  const error = await assertRejects(() => worker.rate(), WorkerError);

  assert(error.message.includes("bad settings"), error.message);
});

test("a script that does not load rejects the reading of a generator", async () => {
  using worker = importWorker<Tested>(new Worker(new URL("./testdata/gone_worker.ts", import.meta.url), { type: "module" }));

  const read = async (): Promise<void> => {
    for await (const _ of worker.count("gone", 1));
  };

  await assertRejects(read, WorkerError);
});

test("disposing rejects the calls in flight and later ones", async () => {
  const worker = start();
  const pending = worker.untilAborted("disposed", new AbortController().signal);

  worker[Symbol.dispose]();

  await assertRejects(() => pending, WorkerError, "closed");
  await assertRejects(() => worker.add(1, 1), WorkerError, "closed");
});

const errors = [
  { kind: "range", type: RangeError, name: "RangeError", message: "out of range" },
  { kind: "dom", type: DOMException, name: "NotFoundError", message: "no such thing" },
  { kind: "custom", type: Error, name: "OurError", message: "ours" },
  { kind: "cause", type: TypeError, name: "TypeError", message: "outer" },
  { kind: "aggregate", type: AggregateError, name: "AggregateError", message: "all failed" },
  { kind: "wasm", type: WebAssembly.RuntimeError, name: "RuntimeError", message: "unreachable" },
  { kind: "odd name", type: Error, name: "Symbol(odd)", message: "named by a symbol" },
] as const;

for (const c of errors) {
  test(`a thrown error keeps its class, name and message: ${c.name}`, async () => {
    using worker = start();

    const error = await caught(worker.fail(c.kind));

    assertInstanceOf(error, c.type);
    assertEquals([error.name, error.message], [c.name, c.message]);
  });
}

test("a thrown error keeps the worker's stack", async () => {
  using worker = start();

  const error = await caught(worker.fail("range"));

  assertInstanceOf(error, RangeError);
  assert(error.stack?.includes("functions_worker"), error.stack);
});

test("a thrown error keeps its cause, of its class", async () => {
  using worker = start();

  const error = await caught(worker.fail("cause"));

  assertInstanceOf(error, TypeError);
  assertInstanceOf(error.cause, RangeError);
  assertEquals(error.cause.message, "inner");
});

test("a thrown value that is no error arrives as it is", async () => {
  using worker = start();

  assertEquals(await caught(worker.fail("string")), "plain");
});

test("a result that cannot be cloned rejects the call", async () => {
  using worker = start();

  const error = await caught(worker.uncloneable());

  assertInstanceOf(error, DOMException);
  assertEquals(error.name, "DataCloneError");
});

test("an uncaught error once the worker answers leaves it answering", async () => {
  const raw = new Worker(new URL("./testdata/functions_worker.ts", import.meta.url), { type: "module" });
  using worker = importWorker<Tested>(raw);
  const reported = new Promise<string>((resolve) => {
    raw.addEventListener("error", (event) => {
      event.preventDefault(); // or the page reports it, which fails the test
      resolve(event.message);
    });
  });
  await worker.throwLater();

  assert((await reported).includes("uncaught in the worker"));
  assertEquals(await worker.add(1, 2), 3);
});

test("aborting rejects the call at once with the signal's reason", async () => {
  using worker = start();
  const aborter = new AbortController();
  const reason = new Error("changed my mind");
  const pending = worker.untilAborted("reason", aborter.signal);

  aborter.abort(reason);

  assert(await caught(pending) === reason, "the page's own reason, not a copy");
});

test("aborting reaches the function's signal, with its reason", async () => {
  using worker = start();
  const aborter = new AbortController();
  const pending = worker.untilAborted("reached", aborter.signal);

  aborter.abort();
  await caught(pending);

  assertEquals(await worker.seen(), ["reached aborted: AbortError"]);
});

test("a signal already aborted rejects without calling", async () => {
  using worker = start();

  const error = await caught(worker.untilAborted("never", AbortSignal.abort()));

  assertInstanceOf(error, DOMException);
  assertEquals(error.name, "AbortError");
  assertEquals(await worker.seen(), []);
});

test("an argument is copied unless transferred", async () => {
  using worker = start();
  const samples = new Float32Array([1, 2]);

  const out = await worker.double(samples, "copy");

  assertEquals([...out], [2, 4]);
  assertEquals([...samples], [1, 2]);
});

test("transfer moves an argument to the worker", async () => {
  using worker = start();
  const samples = new Float32Array([1, 2]);

  const out = await worker.double(transfer(samples, [samples.buffer]), "copy");

  assertEquals([...out], [2, 4]);
  assertEquals(samples.byteLength, 0);
});

test("transfer moves a result to the page", async () => {
  await synctest.test({ name: "transfer" }, async () => {
    using worker = start();

    const out = await worker.double(new Float32Array([1, 2]), "transfer");
    await synctest.sleep(1);

    assertEquals([...out], [2, 4]);
    assertEquals(await worker.seen(), ["left 0"]);
  });
});

test("a generator's values are read to its end", async () => {
  using worker = start();

  const got: number[] = [];
  for await (const n of worker.count("whole", 3)) got.push(n);

  assertEquals(got, [1, 2, 3]);
});

test("a generator makes only the values that are read, and ends when reading stops", async () => {
  using worker = start();

  for await (const n of worker.count("stopped", 100)) {
    if (n === 2) break;
  }

  assertEquals(await worker.seen(), ["stopped made 1", "stopped made 2", "stopped ended"]);
});

test("a generator's error rejects the read after its values", async () => {
  using worker = start();
  const got: number[] = [];

  const error = await caught((async () => {
    for await (const n of worker.failAfter(2)) got.push(n);
  })());

  assertEquals(got, [1, 2]);
  assertInstanceOf(error, RangeError);
});

test("aborting a generator between reads rejects the next and ends it", async () => {
  using worker = start();
  const aborter = new AbortController();
  const got: number[] = [];

  const error = await caught((async () => {
    for await (const n of worker.count("cut", 100, aborter.signal)) {
      got.push(n);
      if (n === 2) aborter.abort();
    }
  })());

  assertInstanceOf(error, DOMException);
  assertEquals(error.name, "AbortError");
  assertEquals(got, [1, 2]);
  assertEquals(await worker.seen(), ["cut made 1", "cut made 2", "cut ended aborted"]);
});

test("a generator outlives an async function that returns it", async () => {
  using worker = start();
  const open = async (): Promise<AsyncIterable<number>> => worker.count("returned", 2);

  const got: number[] = [];
  for await (const n of await open()) got.push(n);

  assertEquals(got, [1, 2]);
});

test("the app's own messages on the worker are left alone", async () => {
  const raw = new Worker(new URL("./testdata/functions_worker.ts", import.meta.url), { type: "module" });
  using worker = importWorker<Tested>(raw);

  raw.postMessage({ type: "call", id: 1, name: "fail", args: ["range"], signals: [] });
  raw.postMessage(null);

  assertEquals(await worker.add(1, 2), 3);
});

test("a call waits on synctest's clock", async (t) => {
  await synctest.test(t, async () => {
    using worker = start();
    let sum: number | null = null;
    const pending = worker.addLater(1, 2).then((n) => (sum = n));

    await synctest.wait();
    assertEquals(sum, null);
    await synctest.sleep(3_000);

    assertEquals(await pending, 3);
  });
});

// drain is all that is left in channel once it closes.
async function drain<T>(channel: Channel<T>): Promise<T[]> {
  const all: T[] = [];
  for (;;) {
    const [value, ok] = await channel.receive();
    if (!ok) return all;
    all.push(value);
  }
}

for (const capacity of [0, 2]) {
  test(`channels carry values both ways while a call runs, with room for ${capacity}`, async () => {
    using worker = start();
    const input = new Channel<number>(capacity);
    const output = new Channel<number>(capacity);

    const done = worker.pipe(input, output);
    const doubled = drain(output);
    for (const n of [1, 2, 3]) await input.send(n);
    input.close();

    assertEquals(await doubled, [2, 4, 6]);
    await done;
  });
}

test("a value waits until the other side takes it", async () => {
  using worker = start();
  const input = new Channel<number>();
  const output = new Channel<number>();
  const done = worker.pipe(input, output);
  await input.send(1);
  const second = input.send(2);
  const ended = caught(done); // disposing ends it

  // The worker holds 1 until the page receives it, so 2 is not taken yet.
  await worker.add(0, 0);
  const before = await worker.seen();
  const first = await output.receive();
  await second;

  assertEquals(before, ["took 1"]);
  assertEquals(first, [2, true]);
  worker[Symbol.dispose]();
  await ended;
});

test("aborting a receive in the worker takes no value", async () => {
  using worker = start();
  const input = new Channel<number>();
  const stop = new AbortController();
  const aborted = worker.takeOne(input, stop.signal);
  await worker.add(0, 0);
  stop.abort();
  await caught(aborted);
  // Until the abort reaches the channel, by the worker, a value still goes there.
  for (let i = 0; i < 2; i++) await worker.add(0, 0);

  const next = worker.takeOne(input);
  await input.send(7);

  assertEquals(await next, 7);
});

test("disposing releases a channel the worker waits on", async () => {
  const input = new Channel<number>(1);
  const worker = start();
  const waiting = caught(worker.takeOne(input));
  await worker.add(0, 0);
  worker[Symbol.dispose]();
  await waiting;

  await input.send(7);

  assertEquals(input.length, 1, "the value is still there for another");
});

test("sending on a closed channel rejects in the worker", async () => {
  using worker = start();
  const output = new Channel<number>();
  output.close();

  const error = await caught(worker.put(output, 1));

  assertInstanceOf(error, Error);
  assertEquals(error.message, "Channel: send on closed channel");
});

test("transfer moves a value sent on a channel", async () => {
  using worker = start();
  const output = new Channel<ArrayBuffer>();

  const left = worker.putBuffer(output);
  const [buffer] = await output.receive();

  assertEquals(buffer?.byteLength, 8);
  assertEquals(await left, 0);
});

test("a channel waits on synctest's clock", async (t) => {
  await synctest.test(t, async () => {
    using worker = start();
    const input = new Channel<number>();
    const got = worker.takeOne(input);
    setTimeout(() => input.send(7), 5_000);

    await synctest.sleep(5_000);

    assertEquals(await got, 7);
  });
});

test("calls made while the script awaits at its top level are answered", async () => {
  using worker = importWorker<SlowStart>(
    new Worker(new URL("./testdata/slow_start_worker.ts", import.meta.url), { type: "module" }),
  );

  assertEquals(await Promise.all([worker.add(1, 2), worker.add(3, 4)]), [3, 7]);
});

test("a worker is imported once", () => {
  const raw = new Worker(new URL("./testdata/functions_worker.ts", import.meta.url), { type: "module" });
  using _ = importWorker<Tested>(raw);

  assertThrows(() => importWorker<Tested>(raw), Error, "imported already");
});

test("a worker imported after it has started answers", async () => {
  const raw = new Worker(new URL("./testdata/functions_worker.ts", import.meta.url), { type: "module" });
  await new Promise((resolve) => raw.addEventListener("message", resolve, { once: true })); // it has exposed

  using late = importWorker<Tested>(raw);

  assertEquals(await late.add(2, 2), 4);
});

test("a worker exposes a module", async () => {
  using mixer = importWorker<typeof Mixer>(
    new Worker(new URL("./testdata/mixer_worker.ts", import.meta.url), { type: "module" }),
  );

  const mixed: Float32Array = await mixer.mix(new Float32Array([1, 2]), new Float32Array([3, 4]));
  const steps: number[] = [];
  for await (const step of mixer.ramp(2)) steps.push(step);

  assertEquals([...mixed], [4, 6]);
  assertEquals(steps, [0.5, 1]);
});

test("a worker that exposes a function named close does not start, and says why", async () => {
  using worker = importWorker<{ other(): void }>(
    new Worker(new URL("./testdata/close_worker.ts", import.meta.url), { type: "module" }),
  );

  const error = await caught(worker.other());

  assertInstanceOf(error, WorkerError);
  assertEquals(error.reason, "failed");
  assertMatch(error.message, /cannot expose a function named close/);
});

test("a worker exposes its functions once", async () => {
  using worker = start();

  const error = await caught(worker.exposeAgain());

  assertEquals(String(error), "Error: this worker has exposed its functions already");
});

test("close terminates the worker, and says that it did", async () => {
  const worker = start();
  const pending = caught(worker.untilAborted("closed", new AbortController().signal));

  worker.close();

  const error = await pending;
  assertInstanceOf(error, WorkerError);
  assertEquals(error.reason, "closed");
});

test("an aggregate error keeps its errors", async () => {
  using worker = start();

  const error = await caught(worker.fail("aggregate"));

  assertInstanceOf(error, AggregateError);
  assertInstanceOf(error.errors[0], RangeError);
  assertEquals(error.errors[1], "second");
});

test("a thrown value that cannot be sent arrives as text", async () => {
  using worker = start();

  assertEquals(await caught(worker.fail("odd value")), "[object Object]");
});

test("an abort whose reason cannot be sent still rejects the call", async () => {
  using worker = start();
  const stop = new AbortController();
  const reason = Object.assign(Object.create(null), { cannotBeSent() {} });
  const pending = caught(worker.untilAborted("odd reason", stop.signal));

  stop.abort(reason);

  assertEquals(await pending, reason);
});

test("aborting ends a generator's cleanup after its reader left", async () => {
  using worker = start();
  const stop = new AbortController();
  const left = (async (): Promise<void> => {
    for await (const _ of worker.cleansUp(stop.signal)) break;
  })();
  while ((await worker.seen()).length === 0);

  stop.abort();

  await left;
  assertEquals(await worker.seen(), ["cleaning up", "cleaned up"]);
});

test("closing the worker inside a loop lets the loop be left", async () => {
  const worker = start();

  for await (const _ of worker.count("closed", 3)) {
    worker.close();
    break;
  }
});

test("a generator nobody reads is no uncaught error when it is stopped", async () => {
  const uncaught: unknown[] = [];
  const listen = (event: PromiseRejectionEvent): void => {
    event.preventDefault();
    event.stopImmediatePropagation();
    uncaught.push(event.reason);
  };
  addEventListener("unhandledrejection", listen, { capture: true });
  const worker = start();
  const stop = new AbortController();

  worker.count("aborted", 1, stop.signal);
  stop.abort();
  worker.count("closed", 1);
  worker.close();
  await new Promise((resolve) => setTimeout(resolve, 50));

  removeEventListener("unhandledrejection", listen, { capture: true });
  assertEquals(uncaught, []);
});

test("closing the worker while a loop is being left lets it be left", async () => {
  const worker = start();
  const left = (async (): Promise<void> => {
    for await (const _ of worker.cleansUp(new AbortController().signal)) break;
  })();
  while ((await worker.seen()).length === 0);

  worker.close();

  await left;
});

test("work that ends as it should is no uncaught error in the worker", async () => {
  const raw = new Worker(new URL("./testdata/functions_worker.ts", import.meta.url), { type: "module" });
  using worker = importWorker<Tested>(raw);
  const uncaught: string[] = [];
  raw.addEventListener("error", (event) => {
    event.preventDefault();
    uncaught.push(event.message);
  });
  const stop = new AbortController();

  await worker.putAndClose(new Channel<number>(1), 1); // does not await its send
  for await (const _ of worker.saysBye(new Channel<string>(), stop.signal)) {
    stop.abort();
    break;
  }
  for (let i = 0; i < 3; i++) await worker.add(0, 0);

  assertEquals([uncaught, await worker.seen()], [[], []]);
});

test("an app's error by the name of a built-in one is no such error", async () => {
  using worker = start();

  const error = await caught(worker.fail("own runtime"));

  assertInstanceOf(error, Error);
  assertEquals([error.name, error instanceof WebAssembly.RuntimeError], ["RuntimeError", false]);
});

test("a generator behind a promise is read as one", async () => {
  using worker = start();
  const read: number[] = [];

  for await (const n of worker.later()) read.push(n);

  assertEquals(read, [1, 2]);
});

test("an iterator with next alone rejects the read", async () => {
  using worker = start();

  const error = await caught((async (): Promise<void> => {
    for await (const _ of await worker.bare());
  })());

  assertInstanceOf(error, RangeError);
});

test("reads made at once are answered in order", async () => {
  using worker = start();
  const values = worker.count("at once", 3)[Symbol.asyncIterator]();

  const read = await Promise.all([values.next(), values.next(), values.next(), values.next(), values.next()]);

  assertEquals(read.map((r) => r.value), [1, 2, 3, undefined, undefined]);
});

test("views of one buffer transfer it together", async () => {
  using worker = start();
  const buffer = new ArrayBuffer(8);

  const length = await worker.lengths(
    transfer(new Uint8Array(buffer, 0, 4), [buffer]),
    transfer(new Uint8Array(buffer, 4), [buffer]),
  );

  assertEquals([length, buffer.byteLength], [8, 0]);
});

test("an object transferred itself is not taken for a channel", async () => {
  using worker = start();
  const { port1 } = new MessageChannel();
  Object.assign(port1, { send() {} }); // it has close already

  assertEquals(await worker.portReceived(transfer(port1, [port1])), true);
});

test("an aborted call takes no more from its channel", async () => {
  using worker = start();
  const stop = new AbortController();
  const input = new Channel<number>();
  const sum = caught(worker.sum(input, stop.signal));
  await input.send(1);
  stop.abort();
  await sum;
  await worker.add(0, 0); // by now the call has asked for the next

  const own = input.receive();
  await input.send(2);

  assertEquals(await own, [2, true]);
});

test("a call that returned takes no more from its channel", async () => {
  using worker = start();
  const input = new Channel<number>();
  await worker.leaveReceiving(input);

  // At once, before the worker can let go of the channel itself.
  const own = input.receive();
  await input.send(2);

  assertEquals(await own, [2, true]);
  assertEquals(await worker.seen(), ["the call this channel was passed to is over"]);
});

test("what a call sent last still arrives after it returns", async () => {
  using worker = start();
  const output = new Channel<number>(1);

  await worker.putAndClose(output, 7);

  assertEquals(await drain(output), [7]);
});

test("a call's channels are let go when it is over, or was never sent", async () => {
  using worker = start();
  let made = 0;
  let closed = 0;
  const Native = globalThis.MessageChannel;
  const nativeClose = MessagePort.prototype.close;
  await worker.add(0, 0);
  globalThis.MessageChannel = class extends Native {
    constructor() {
      super();
      made++;
    }
  };
  MessagePort.prototype.close = function (): void {
    closed++;
    nativeClose.call(this);
  };
  try {
    await worker.takeOne(Channel.from([1]));
    await caught(worker.fail("range"));
    // reason: what the types do not let through, to have the call not sent.
    await caught(Reflect.apply(worker.takeOne, undefined, [new Channel<number>(), () => {}]));
    await worker.add(0, 0);
  } finally {
    globalThis.MessageChannel = Native;
    MessagePort.prototype.close = nativeClose;
  }

  assertEquals([made, closed], [2, 2]);
});
