import { exposeWorker } from "../worker.ts";

// As a worker that loads WebAssembly first: what the page sends meanwhile
// comes before there is a listener.
await new Promise((resolve) => setTimeout(resolve, 100));

const functions = exposeWorker({ add: (a: number, b: number): number => a + b });

export type SlowStart = typeof functions;
