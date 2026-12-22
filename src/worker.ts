// Functions of a web worker, called from the page with types. The worker
// exposes an object of functions, or a module of them, and the page imports it.
export type { ChannelOptions, Receiver, Sender } from "./channel.ts";
export { exposeWorker } from "./expose.ts";
export { transfer } from "./transfer.ts";
export type { Functions, Remote, RemoteFunction } from "./types.ts";
export { importWorker, WorkerError } from "./import.ts";
