import { serve, transfer } from "../worker.ts";

// What the tests see of the functions that go on after the page stops
// listening: each function's own record of it.
const seen: string[] = [];

export const api = serve({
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
  fail(kind: "range" | "dom" | "custom" | "cause" | "string"): never {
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
    }
  },
  uncloneable: (): unknown => () => {},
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
