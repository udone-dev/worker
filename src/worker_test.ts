import { test } from "udone:test";
import { assert, assertEquals, assertInstanceOf, assertRejects } from "@std/assert";
import { Channel } from "@okdaichi/golikejs";
import * as synctest from "github.com/udone-dev/synctest";

import { connect, transfer, WorkerError } from "./worker.ts";
import type { api } from "./testdata/api_worker.ts";
import type { api as throwing } from "./testdata/throwing_worker.ts";

function start() {
  return connect<typeof api>(new Worker(new URL("./testdata/api_worker.ts", import.meta.url), { type: "module" }));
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
export function typeErrors(worker: ReturnType<typeof start>): void {
  // @ts-expect-error an argument of the wrong type
  worker.add("2", 3);
  // @ts-expect-error a function the worker does not serve
  worker.subtract(2, 3);
  // @ts-expect-error a signal where the function takes none
  worker.add(2, 3, new AbortController().signal);
  // @ts-expect-error a generator's call is read, not awaited for a number
  const n: Promise<number> = worker.count("types", 1);
  // @ts-expect-error a channel of another type
  worker.takeOne(new Channel<string>());
  // @ts-expect-error a promise, though the function never returns
  const never: string = worker.fail("range");
  void [n, never];
}

test("a script that does not load rejects the calls in flight and later ones", async () => {
  using worker = connect<typeof api>(new Worker(new URL("./testdata/gone_worker.ts", import.meta.url), { type: "module" }));

  const error = await assertRejects(() => worker.add(1, 1), WorkerError);
  await assertRejects(() => worker.add(1, 1), WorkerError, "did not load");

  assertEquals(error.message, "the worker did not start: its script did not load");
});

test("a script that throws at its top level rejects calls with its message", async () => {
  using worker = connect<typeof throwing>(
    new Worker(new URL("./testdata/throwing_worker.ts", import.meta.url), { type: "module" }),
  );

  const error = await assertRejects(() => worker.rate(), WorkerError);

  assert(error.message.includes("bad settings"), error.message);
});

test("a script that does not load rejects the reading of a generator", async () => {
  using worker = connect<typeof api>(new Worker(new URL("./testdata/gone_worker.ts", import.meta.url), { type: "module" }));

  const read = async (): Promise<void> => {
    for await (const _ of worker.count("gone", 1));
  };

  await assertRejects(read, WorkerError);
});

test("disposing rejects the calls in flight and later ones", async () => {
  const worker = start();
  const pending = worker.untilAborted("disposed", new AbortController().signal);

  worker[Symbol.dispose]();

  await assertRejects(() => pending, WorkerError, "terminated");
  await assertRejects(() => worker.add(1, 1), WorkerError, "terminated");
});

const errors = [
  { kind: "range", type: RangeError, name: "RangeError", message: "out of range" },
  { kind: "dom", type: DOMException, name: "NotFoundError", message: "no such thing" },
  { kind: "custom", type: Error, name: "OurError", message: "ours" },
  { kind: "cause", type: TypeError, name: "TypeError", message: "outer" },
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
  assert(error.stack?.includes("api_worker"), error.stack);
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

test("an uncaught error in a worker that serves leaves it answering", async () => {
  const raw = new Worker(new URL("./testdata/api_worker.ts", import.meta.url), { type: "module" });
  using worker = connect<typeof api>(raw);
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
  const raw = new Worker(new URL("./testdata/api_worker.ts", import.meta.url), { type: "module" });
  using worker = connect<typeof api>(raw);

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
