import { exposeWorker, transfer } from "../worker.ts";
import type { Receiver, Sender } from "../worker.ts";

// What the tests see of the functions that go on after the page stops
// listening: each function's own record of it.
const seen: string[] = [];

// The page's Worker hears of uncaught errors, but not of these.
addEventListener("unhandledrejection", (event) => {
  event.preventDefault();
  seen.push(`unhandled: ${event.reason}`);
});

const functions = exposeWorker({
  add: (a: number, b: number): number => a + b,
  addLater: async (a: number, b: number): Promise<number> => {
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    return a + b;
  },
  seen: (): string[] => seen,
  double(samples: Float32Array<ArrayBuffer>, how: "copy" | "transfer"): Float32Array<ArrayBuffer> {
    const out = samples.map((s) => s * 2);
    if (how === "copy") return out;
    transfer(out, [out.buffer]);
    // Once it is sent, the buffer moved leaves nothing here.
    setTimeout(() => seen.push(`left ${out.byteLength}`), 0);
    return out;
  },
  fail(kind: "range" | "dom" | "custom" | "cause" | "string" | "aggregate" | "wasm" | "odd name" | "odd value" | "own runtime"): never {
    switch (kind) {
      case "range":
        throw new RangeError("out of range");
      case "dom":
        throw new DOMException("no such thing", "NotFoundError");
      case "custom":
        throw Object.assign(new Error("ours"), { name: "OurError" });
      case "cause":
        throw new TypeError("outer", { cause: new RangeError("inner") });
      case "string":
        throw "plain";
      case "aggregate":
        throw new AggregateError([new RangeError("first"), "second"], "all failed");
      case "wasm":
        throw new WebAssembly.RuntimeError("unreachable");
      case "own runtime":
        throw Object.assign(new Error("ours, not WebAssembly's"), { name: "RuntimeError" });
      case "odd name":
        throw Object.assign(new Error("named by a symbol"), { name: Symbol("odd") });
      case "odd value":
        throw Object.assign(Object.create(null), { cannotBeSent() {} });
    }
  },
  uncloneable: (): unknown => () => {},
  // Doubles each value of input into output, then closes it.
  async pipe(input: Receiver<number>, output: Sender<number>): Promise<void> {
    for await (const n of input) {
      seen.push(`took ${n}`);
      await output.send(n * 2);
    }
    output.close();
  },
  async takeOne(input: Receiver<number>, signal?: AbortSignal): Promise<number | undefined> {
    const [value] = await input.receive(signal === undefined ? {} : { signal });
    return value;
  },
  // Leaves a receive behind when it returns.
  leaveReceiving(input: Receiver<number>): void {
    input.receive().then(([n]) => seen.push(`late ${n}`), (error: Error) => seen.push(error.message));
  },
  sum: async (input: Receiver<number>, _signal: AbortSignal): Promise<number> => {
    let total = 0;
    for await (const n of input) total += n;
    return total;
  },
  putAndClose(output: Sender<number>, n: number): void {
    void output.send(n);
    output.close();
  },
  put: (output: Sender<number>, n: number): Promise<void> => output.send(n),
  async putBuffer(output: Sender<ArrayBuffer>): Promise<number> {
    const buffer = new ArrayBuffer(8);
    await output.send(transfer(buffer, [buffer]));
    return buffer.byteLength;
  },
  untilAborted(tag: string, signal: AbortSignal): Promise<never> {
    return new Promise((_, reject) => {
      signal.addEventListener("abort", () => {
        seen.push(`${tag} aborted: ${signal.reason?.name}`);
        reject(signal.reason);
      });
    });
  },
  async *count(tag: string, to: number, signal?: AbortSignal): AsyncGenerator<number> {
    try {
      for (let i = 1; i <= to; i++) {
        seen.push(`${tag} made ${i}`);
        yield i;
      }
    } finally {
      seen.push(`${tag} ended${signal?.aborted ? " aborted" : ""}`);
    }
  },
  // Waits for signal in a finally block, as one that flushes with a deadline.
  async *cleansUp(signal: AbortSignal): AsyncGenerator<number> {
    try {
      yield 1;
      yield 2;
    } finally {
      seen.push("cleaning up");
      await new Promise<void>((resolve) => signal.addEventListener("abort", () => resolve()));
      seen.push("cleaned up");
    }
  },
  later: async (): Promise<AsyncGenerator<number>> => (async function* () {
    yield 1;
    yield 2;
  })(),
  // An iterator with next alone, as some libraries' are.
  bare(): AsyncIterableIterator<number> {
    return {
      [Symbol.asyncIterator]() {
        return this;
      },
      next: () => Promise.reject(new RangeError("bare")),
    };
  },
  lengths: (a: Uint8Array, b: Uint8Array): number => a.length + b.length,
  portReceived: (port: MessagePort): boolean => port instanceof MessagePort,
  parse: (json: string) => JSON.parse(json),
  parseLater: async (json: string) => JSON.parse(json),
  // Sends in a finally block, which an abort makes fail.
  async *saysBye(output: Sender<string>, _signal: AbortSignal): AsyncGenerator<number> {
    try {
      yield 1;
    } finally {
      await output.send("bye");
    }
  },
  exposeAgain(): void {
    exposeWorker({});
  },
  async *failAfter(n: number): AsyncGenerator<number> {
    for (let i = 1; i <= n; i++) yield i;
    throw new RangeError("ran out");
  },
  throwLater(): void {
    setTimeout(() => {
      throw new Error("uncaught in the worker");
    }, 0);
  },
});

export type Tested = typeof functions;
