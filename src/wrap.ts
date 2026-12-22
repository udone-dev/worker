// The page's side: it calls what a worker exposes.
import { ChannelBridge, isChannel } from "./channel.ts";
import { packError, unpackError } from "./errors.ts";
import { isSetup, setup, setupPort } from "./protocol.ts";
import type { Answer, Request, Response } from "./protocol.ts";
import { takeTransfers } from "./transfer.ts";
import type { Functions, Remote } from "./types.ts";

/** Why calls into a worker fail for good. */
export class WorkerError extends Error {
  override readonly name = "WorkerError";
  /** closed, if the page closed it; failed, if the worker did not start or sent what cannot be read. */
  readonly reason: "closed" | "failed";

  constructor(reason: "closed" | "failed", message: string) {
    super(message);
    this.reason = reason;
  }
}

const wrapped = new WeakSet<Worker>();
const connections = new WeakMap<object, Connection>();

/**
 * Wraps worker, whose script exposes the functions T, in an object of them to
 * call. Wrap it once, right after new Worker(), before its script can fail
 * unheard.
 *
 * A call rejects with what the function throws; with the signal's reason, at
 * once, when an AbortSignal among its arguments aborts; and with a WorkerError
 * when the worker does not start or is closed.
 */
export function wrap<T extends Functions<T>>(worker: Worker): Remote<T> {
  // Two would each end it for the other.
  if (wrapped.has(worker)) throw new Error("this worker is wrapped already");
  wrapped.add(worker);
  const connection = new Connection(worker);
  const remote = new Proxy({}, {
    get(_, key) {
      if (key === dispose) return () => connection.close();
      // No then, which would make the object itself look like a promise.
      if (typeof key === "symbol" || key === "then") return undefined;
      return (...args: unknown[]) => connection.call(key, args);
    },
  });
  connections.set(remote, connection);
  // reason: the proxy has whatever function T says the worker exposes.
  return remote as Remote<T>;
}

/** Terminates the worker of remote, which wrap returned. Its calls reject with a WorkerError. */
export function close(remote: Disposable): void {
  connections.get(remote)?.close();
}

// Where a browser has no Symbol.dispose yet, what compiled using looks for.
const dispose: symbol = Symbol.dispose ?? Symbol.for("Symbol.dispose");

interface Pending {
  readonly call: number; // the call it is for, its own id if it is the call
  readonly type: Request["type"];
  readonly resolve: (answer: Answer) => void;
  readonly reject: (reason: unknown) => void;
}

// What the page keeps of a call until it is over.
interface Call {
  readonly bridges: readonly ChannelBridge[];
  readonly stream: RemoteGenerator;
  /** Takes the call's rejection as handled: the page itself made it fail. */
  readonly quiet: () => void;
  readonly end: () => void;
}

class Connection {
  readonly #worker: Worker;
  readonly #port: MessagePort;
  readonly #calls = new Map<number, Call>();
  readonly #pending = new Map<number, Pending>();
  readonly #bridges = new Set<ChannelBridge>();
  readonly #listening = new AbortController();
  #lastId = 0;
  #exposed = false;
  #closed: WorkerError | null = null;

  constructor(worker: Worker) {
    this.#worker = worker;
    const { port1, port2 } = new MessageChannel();
    this.#port = port1;
    port1.onmessage = (event: MessageEvent<Response>) => this.#receive(event.data);
    port1.onmessageerror = () => this.#fail("a message from the worker could not be read");
    const options = { signal: this.#listening.signal };
    worker.addEventListener("message", ({ data }: MessageEvent<unknown>) => {
      if (this.#exposed || !isSetup(data) || data.type !== "exposed") return;
      this.#exposed = true;
      worker.postMessage(setupPort(port2), [port2]);
    }, options);
    // Once the worker can be called, an uncaught error is its own affair: it
    // still answers. Before, it never will.
    worker.addEventListener("error", (event: Event) => {
      if (this.#exposed) return;
      // A script that does not load gives an event with no message.
      const why = event instanceof ErrorEvent && event.message !== ""
        ? `${event.message} (${event.filename}:${event.lineno})`
        : "its script did not load";
      // The calls report it; with none, the page does, as uncaught.
      if (this.#pending.size > 0) event.preventDefault();
      this.#fail(`the worker did not start: ${why}`);
    }, options);
    worker.postMessage(setup("hello")); // for one that is exposed already
  }

  close(): void {
    for (const call of this.#calls.values()) call.quiet();
    this.#end(new WorkerError("closed", "the worker was closed"));
  }

  #fail(message: string): void {
    this.#end(new WorkerError("failed", message));
  }

  // end rejects the calls in flight, and those to come, with error.
  #end(error: WorkerError): void {
    if (this.#closed !== null) return;
    this.#closed = error;
    this.#listening.abort();
    this.#worker.terminate();
    this.#port.close();
    for (const bridge of [...this.#bridges]) bridge.close();
    const pending = [...this.#pending];
    this.#pending.clear();
    for (const [id, p] of pending) settle(id, p, error);
    for (const call of [...this.#calls.values()]) call.end();
  }

  #receive(response: Response): void {
    if (response.type === "unreadable") return this.#fail("a message to the worker could not be read");
    const pending = this.#pending.get(response.id);
    if (pending === undefined) return; // aborted
    this.#pending.delete(response.id);
    if (response.type === "error") pending.reject(unpackError(response.error));
    else pending.resolve(response);
  }

  get closed(): boolean {
    return this.#closed !== null;
  }

  /** Sends request, for the call named, and resolves to its answer. */
  request(request: Request, call: number, transferables: Transferable[] = []): Promise<Answer> {
    if (this.#closed !== null) return Promise.reject(this.#closed);
    return new Promise((resolve, reject) => {
      // Before it is pending: it throws if an argument cannot be cloned.
      this.#port.postMessage(request, transferables);
      this.#pending.set(request.id, { call, type: request.type, resolve, reject });
    });
  }

  nextId(): number {
    return ++this.#lastId;
  }

  /**
   * Calls the function name. Whether it is a generator only the worker knows,
   * so the promise returned is iterable too; for a generator it resolves to
   * the iterable, as an async function that returns it would have it.
   */
  call(name: string, args: readonly unknown[]): Promise<unknown> & AsyncIterable<unknown> {
    const id = this.nextId();
    const signals = new Map<number, AbortSignal>();
    args.forEach((arg, at) => {
      if (arg instanceof AbortSignal) signals.set(at, arg);
    });
    const over = new AbortController(); // removes the listeners below
    const bridges: ChannelBridge[] = [];
    const end = (): void => {
      over.abort();
      this.#calls.delete(id);
      for (const bridge of bridges) bridge.finish();
    };
    const answer = this.#start(id, name, args, signals, bridges);
    const stream = new RemoteGenerator(this, id, answer, end);
    const result = answer.then((a) => {
      if (a.type === "generator") return stream;
      end();
      return a.type === "value" ? a.value : undefined;
    });
    answer.catch(end);
    const quiet = (): void => void result.catch(() => {}); // reason: see Call
    this.#calls.set(id, { bridges, stream, quiet, end });
    for (const [at, signal] of signals) {
      if (signal.aborted) quiet();
      signal.addEventListener("abort", () => this.#abort(id, at, signal.reason), { signal: over.signal });
    }
    return Object.assign(result, {
      [Symbol.asyncIterator]: () => {
        quiet(); // reading the stream rejects with it too
        return stream;
      },
    });
  }

  async #start(
    id: number,
    name: string,
    args: readonly unknown[],
    signals: ReadonlyMap<number, AbortSignal>,
    bridges: ChannelBridge[],
  ): Promise<Answer> {
    for (const signal of signals.values()) signal.throwIfAborted();
    if (this.#closed !== null) throw this.#closed;
    const channels: number[] = [];
    const sent = args.map((arg, at) => {
      if (signals.has(at)) return undefined;
      if (!isChannel(arg)) return arg;
      const bridge = new ChannelBridge(arg, () => this.#bridges.delete(bridge));
      this.#bridges.add(bridge);
      bridges.push(bridge);
      channels.push(at);
      return bridge.remote;
    });
    const request: Request = { type: "call", id, name, args: sent, signals: [...signals.keys()], channels };
    const answer = this.request(request, id, [...takeTransfers(args), ...bridges.map((b) => b.remote)]);
    // One the worker never got, as an argument cannot be cloned, has nobody
    // there to release its channels.
    if (!this.#pending.has(id)) for (const bridge of bridges) bridge.close();
    return await answer;
  }

  #abort(id: number, at: number, reason: unknown): void {
    const call = this.#calls.get(id);
    if (this.#closed !== null || call === undefined) return;
    call.quiet();
    const waiting = [...this.#pending].filter(([, p]) => p.call === id);
    if (waiting.length === 0) call.stream.fail(reason);
    for (const [request, p] of waiting) {
      this.#pending.delete(request);
      settle(request, p, reason);
    }
    for (const bridge of call.bridges) bridge.abort(reason);
    this.#port.postMessage({ type: "abort", id, signal: at, reason: packError(reason) } satisfies Request);
  }
}

// settle ends the wait of p, which will have no answer. Who has left a loop
// waits only for its generator to clean up, and is not told why it did not.
function settle(id: number, p: Pending, reason: unknown): void {
  if (p.type === "return") p.resolve({ type: "done", id });
  else p.reject(reason);
}

const ended: IteratorReturnResult<undefined> = { done: true, value: undefined };

// RemoteGenerator is the page's side of a generator the worker runs. It asks
// for one value at a time, so the worker makes none the page does not read.
class RemoteGenerator implements AsyncIterableIterator<unknown, undefined> {
  readonly #opened: Promise<Answer>; // the call's, which says the generator is there
  readonly #connection: Connection;
  readonly #call: number;
  readonly #end: () => void;
  #done = false;
  #failure: { readonly reason: unknown } | null = null;

  constructor(connection: Connection, call: number, opened: Promise<Answer>, end: () => void) {
    this.#opened = opened;
    this.#connection = connection;
    this.#call = call;
    this.#end = end;
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  /** Has the next read reject with reason: it aborted while none was waiting. */
  fail(reason: unknown): void {
    this.#failure = { reason };
  }

  async next(): Promise<IteratorResult<unknown, undefined>> {
    if (this.#done) return ended;
    try {
      const opened = await this.#opened;
      if (opened.type !== "generator") throw new TypeError("the worker's function is no async generator");
      if (this.#failure !== null) throw this.#failure.reason;
      const answer = await this.#ask("next");
      if (answer.type === "value") return { done: false, value: answer.value };
    } catch (error) {
      this.#finish();
      throw error;
    }
    this.#finish();
    return ended;
  }

  async return(): Promise<IteratorResult<unknown, undefined>> {
    if (this.#done) return ended;
    this.#done = true;
    try {
      // The worker, if there is one, runs the generator's finally blocks,
      // which an abort may have to end.
      if (this.#connection.closed || this.#failure !== null) return ended;
      await this.#opened;
      await this.#ask("return");
      return ended;
    } finally {
      this.#finish();
    }
  }

  #ask(type: "next" | "return"): Promise<Answer> {
    return this.#connection.request({ type, id: this.#connection.nextId(), call: this.#call }, this.#call);
  }

  #finish(): void {
    this.#done = true;
    this.#end();
  }
}
