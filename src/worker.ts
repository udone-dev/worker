// Functions of a web worker, called from the page with types. The worker
// exposes an object of functions; the page wraps the Worker and calls them.
export type { ChannelOptions, Receiver, Sender } from "./channel.ts";
export { expose } from "./expose.ts";
export { transfer } from "./transfer.ts";
export type { Functions, Remote, RemoteFunction } from "./types.ts";
export { close, wrap, WorkerError } from "./wrap.ts";
