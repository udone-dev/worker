// The worker's side: it runs what the page calls.
import { RemoteChannel } from "./channel.ts";
import { packError, unpackError } from "./errors.ts";
import { isSetup, setup } from "./protocol.ts";
import type { Request, Response, Setup } from "./protocol.ts";
import { takeTransfers } from "./transfer.ts";
import type { Functions } from "./types.ts";

// The part of a dedicated worker's global scope that exposeWorker uses.
interface WorkerScope {
  postMessage(message: Setup): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

let exposed = false;

/**
 * Makes functions, an object or a module of them, callable from the page that
 * started this worker, and returns them, for the page to take their types
 * from. A worker calls it once. None is named close, which ends the worker.
 *
 * An AbortSignal the page passes arrives as a signal of the worker's own that
 * aborts with it, and a channel as a Receiver and Sender of its own that reach
 * it while the call runs.
 */
export function exposeWorker<T extends Functions<T>>(functions: T): T {
  if (exposed) throw new Error("this worker has exposed its functions already");
  if ("close" in functions) throw new TypeError("a worker cannot expose a function named close: the page's close() ends the worker");
  exposed = true;
  // reason: the types describe a page's global scope, not a worker's.
  const scope = globalThis as unknown as WorkerScope;
  scope.addEventListener("message", ({ data }) => {
    if (!isSetup(data)) return;
    if (data.type === "hello") scope.postMessage(setup("exposed"));
    if (data.type === "port") new Calls(functions, data.port);
  });
  scope.postMessage(setup("exposed"));
  return functions;
}

// A call the worker runs, until it has an answer or, for a generator, ends.
interface Running {
  readonly signals: ReadonlyMap<number, AbortController>;
  readonly channels: readonly RemoteChannel[];
  generator?: AsyncIterator<unknown, unknown, undefined>;
}

// Calls runs those of one connection.
class Calls {
  readonly #functions: object;
  readonly #port: MessagePort;
  readonly #running = new Map<number, Running>();

  constructor(functions: object, port: MessagePort) {
    this.#functions = functions;
    this.#port = port;
    port.onmessage = (event: MessageEvent<Request>) => this.#receive(event.data);
    port.onmessageerror = () => this.#send({ type: "unreadable" });
  }

  #receive(request: Request): void {
    switch (request.type) {
      case "call":
        return this.#answer(request.id, request.id, this.#call(request));
      case "next":
        return this.#answer(request.id, request.call, this.#next(request.id, request.call));
      case "return":
        return this.#answer(request.id, request.call, this.#return(request.id, request.call));
      case "abort": {
        const running = this.#running.get(request.id);
        running?.signals.get(request.signal)?.abort(unpackError(request.reason));
        // A function goes on until it heeds its signal; a generator, which
        // the page no longer reads, ends at its next yield regardless.
        if (running?.generator !== undefined) this.#stop(request.id);
        return;
      }
      default:
        request satisfies never;
    }
  }

  // answer sends what work throws, a value that cannot be cloned included.
  #answer(id: number, call: number, work: Promise<void>): void {
    work.catch((error: unknown) => {
      this.#send({ type: "error", id, error: packError(error) });
      this.#stop(call);
    });
  }

  async #call(request: Extract<Request, { type: "call" }>): Promise<void> {
    const { id, name } = request;
    const signals = new Map(request.signals.map((at) => [at, new AbortController()]));
    const channels: RemoteChannel[] = [];
    const args = request.args.map((arg, at) => {
      if (!request.channels.includes(at)) return signals.get(at)?.signal ?? arg;
      // reason: importWorker puts the channel's port there.
      const channel = new RemoteChannel(arg as MessagePort);
      channels.push(channel);
      return channel;
    });
    const running: Running = { signals, channels };
    this.#running.set(id, running);
    const fn: unknown = Reflect.get(this.#functions, name);
    if (typeof fn !== "function") throw new TypeError(`the worker exposes no function ${JSON.stringify(name)}`);
    const result: unknown = await Reflect.apply(fn, this.#functions, args);
    if (isGenerator(result)) {
      running.generator = result;
      this.#send({ type: "generator", id });
      if ([...signals.values()].some((s) => s.signal.aborted)) this.#stop(id);
      return;
    }
    this.#send({ type: "value", id, value: result }, result);
    this.#end(id);
  }

  async #next(id: number, call: number): Promise<void> {
    const result = await this.#running.get(call)?.generator?.next();
    if (result === undefined || result.done) {
      this.#send({ type: "done", id });
      this.#end(call);
      return;
    }
    this.#send({ type: "value", id, value: result.value }, result.value);
  }

  // The call stays until its finally blocks have run: they may wait on its
  // signal, or use its channels.
  async #return(id: number, call: number): Promise<void> {
    await this.#running.get(call)?.generator?.return?.();
    this.#send({ type: "done", id });
    this.#end(call);
  }

  // stop ends a call whose answer nobody waits for. What a finally block then
  // throws is the worker's own, but for the abort, which it may meet too.
  #stop(call: number): void {
    const running = this.#running.get(call);
    const aborted = [...running?.signals.values() ?? []].some((s) => s.signal.aborted);
    const returned = async (): Promise<unknown> => await running?.generator?.return?.();
    returned().catch(aborted ? () => {} : reportError).finally(() => this.#end(call));
  }

  #end(call: number): void {
    for (const channel of this.#running.get(call)?.channels ?? []) channel.release();
    this.#running.delete(call);
  }

  #send(response: Response, value?: unknown): void {
    this.#port.postMessage(response, takeTransfers([value]));
  }
}

function isGenerator(value: unknown): value is AsyncIterator<unknown, unknown, undefined> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value && "next" in value;
}
