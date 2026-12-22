// Calls into a web worker, with types. A worker serves an object of functions;
// the page connects to the worker and calls them.
import { bridge, isChannel, RemoteChannel } from "./channel.ts";
import type { Receiver } from "./channel.ts";
import { packError, unpackError } from "./errors.ts";
import type { SentError } from "./errors.ts";
import { transfersOf } from "./transfer.ts";

export type { ChannelOptions, Receiver, Sender } from "./channel.ts";
export { transfer } from "./transfer.ts";

/** An object of functions, as a worker serves it. */
export type Functions<T> = { readonly [K in keyof T]: (...args: never[]) => unknown };

/** The page's side of a function: a call returns a promise, or an async iterable for an async generator. */
export type RemoteFunction<F> = F extends (...args: infer A) => infer R
  ? (...args: { [I in keyof A]: Passed<A[I]> }) => Answered<R>
  : never;

// What the page passes for an argument of type A. For a channel to receive
// from, only receive is used: the worker's end has an iterator of its own.
type Passed<A> = A extends Receiver<unknown> ? Omit<A, typeof Symbol.asyncIterator> : A;

// In brackets, a union is taken whole, and never is not every type at once.
type Answered<R> = [R] extends [never] ? Promise<never>
  : [R] extends [AsyncGenerator<infer T, unknown, unknown>] ? AsyncIterable<T>
  : Promise<Awaited<R>>;

/** The page's side of what a worker serves. Disposing of it terminates the worker. */
export type Remote<T> = { readonly [K in keyof T]: RemoteFunction<T[K]> } & Disposable;

/** Why calls into a worker fail for good: it did not start, or was terminated. */
export class WorkerError extends Error {
  override readonly name = "WorkerError";
}

// protocol marks this package's messages, so that an app's own on the same
// worker are left alone.
const protocol = "github.com/udone-dev/worker";

// What the page sends. Each has an id of its own but abort, which has the
// call's; next and return name the call that made the generator.
type Request =
  | {
    readonly type: "call";
    readonly id: number;
    readonly name: string;
    readonly args: readonly unknown[];
    readonly signals: readonly number[]; // where in args a signal was
    readonly channels: readonly number[]; // where in args a channel was, its port there now
  }
  | { readonly type: "next" | "return"; readonly id: number; readonly call: number }
  | { readonly type: "abort"; readonly id: number; readonly signal: number; readonly reason: SentError };

// What the worker sends: ready once it serves, then an answer per request.
type Response =
  | { readonly type: "ready" }
  | { readonly type: "value"; readonly id: number; readonly value: unknown }
  | { readonly type: "generator"; readonly id: number }
  | { readonly type: "done"; readonly id: number }
  | { readonly type: "error"; readonly id: number; readonly error: SentError };

type Answer = Exclude<Response, { readonly type: "ready" | "error" }>;

// unwrap is the message of this package that data holds, if it does. Both
// sides run the same version, so the mark vouches for the rest.
function unwrap<M>(data: unknown): M | undefined {
  if (typeof data !== "object" || data === null || !("protocol" in data) || !("message" in data)) return undefined;
  return data.protocol === protocol ? data.message as M : undefined;
}

// The part of a dedicated worker's global scope that serve uses.
interface WorkerScope {
  postMessage(message: unknown, transfer: Transferable[]): void;
  addEventListener(type: "message", listener: (event: MessageEvent<unknown>) => void): void;
}

// A call the worker runs, until it has an answer or, for a generator, ends.
interface Running {
  readonly signals: ReadonlyMap<number, AbortController>;
  generator?: AsyncGenerator<unknown, unknown, unknown>;
}

/**
 * Serves the functions of api to the page that started this worker, and
 * returns api, for the page to take its type from. An AbortSignal the page
 * passes arrives as a signal of the worker's own that aborts with it, and a
 * channel as a Receiver and Sender of its own that reach it.
 */
export function serve<T extends Functions<T>>(api: T): T {
  // reason: the types describe a page's global scope, not a worker's.
  const scope = globalThis as unknown as WorkerScope;
  const running = new Map<number, Running>();
  const send = (message: Response, values: readonly unknown[] = []): void => {
    scope.postMessage({ protocol, message }, transfersOf(values));
  };
  // end stops a call's generator: its finally blocks run.
  const end = (id: number): void => {
    const generator = running.get(id)?.generator;
    running.delete(id);
    // Nobody waits for it: what a finally block throws is the worker's own.
    generator?.return(undefined).catch(reportError);
  };

  const call = async (request: Extract<Request, { type: "call" }>): Promise<void> => {
    const { id, name } = request;
    const signals = new Map(request.signals.map((at) => [at, new AbortController()]));
    const args = request.args.map((arg, at) => {
      // reason: connect puts the channel's port there.
      if (request.channels.includes(at)) return new RemoteChannel(arg as MessagePort);
      return signals.get(at)?.signal ?? arg;
    });
    const entry: Running = { signals };
    running.set(id, entry);
    const fn: unknown = Reflect.get(api, name);
    if (typeof fn !== "function") throw new TypeError(`the worker serves no function ${JSON.stringify(name)}`);
    const result: unknown = Reflect.apply(fn, api, args);
    if (isGenerator(result)) {
      entry.generator = result;
      send({ type: "generator", id });
      return;
    }
    const value = await result;
    send({ type: "value", id, value }, [value]);
    running.delete(id);
  };

  const next = async (id: number, callId: number): Promise<void> => {
    const result = await running.get(callId)?.generator?.next();
    if (result === undefined || result.done) {
      running.delete(callId);
      send({ type: "done", id });
      return;
    }
    send({ type: "value", id, value: result.value }, [result.value]);
  };

  const stop = async (id: number, callId: number): Promise<void> => {
    const generator = running.get(callId)?.generator;
    running.delete(callId);
    await generator?.return(undefined);
    send({ type: "done", id });
  };

  // answer sends what work throws, a value that cannot be cloned included.
  const answer = (id: number, callId: number, work: Promise<void>): void => {
    work.catch((error: unknown) => {
      end(callId);
      send({ type: "error", id, error: packError(error) });
    });
  };

  scope.addEventListener("message", (event) => {
    const request = unwrap<Request>(event.data);
    if (request === undefined) return;
    switch (request.type) {
      case "call":
        return answer(request.id, request.id, call(request));
      case "next":
        return answer(request.id, request.call, next(request.id, request.call));
      case "return":
        return answer(request.id, request.call, stop(request.id, request.call));
      case "abort":
        running.get(request.id)?.signals.get(request.signal)?.abort(unpackError(request.reason));
        // A function goes on until it heeds its signal; a generator, which
        // the page no longer reads, ends at its next yield regardless.
        if (running.get(request.id)?.generator !== undefined) end(request.id);
        return;
      default:
        request satisfies never;
    }
  });
  send({ type: "ready" });
  return api;
}

function isGenerator(value: unknown): value is AsyncGenerator<unknown, unknown, unknown> {
  return typeof value === "object" && value !== null && Symbol.asyncIterator in value && "next" in value;
}

/**
 * Connects to worker, whose script serves an api of type T, and returns its
 * functions to call. Connect right after new Worker(), before its script can
 * fail unheard.
 *
 * A call rejects with what the function throws; with the signal's reason, at
 * once, when an AbortSignal among its arguments aborts; and with a WorkerError
 * when the worker does not start or is terminated by disposing of the result.
 */
export function connect<T extends Functions<T>>(worker: Worker): Remote<T> {
  const connection = new Connection(worker);
  const remote = new Proxy({}, {
    get(_, key) {
      if (key === dispose) return () => connection.close(new WorkerError("the worker was terminated"));
      // No then, which would make the api itself look like a promise.
      if (typeof key === "symbol" || key === "then") return undefined;
      return (...args: unknown[]) => connection.call(key, args);
    },
  });
  // reason: the proxy has whatever function T says the worker serves.
  return remote as Remote<T>;
}

// Where a browser has no Symbol.dispose yet, what compiled using looks for.
const dispose: symbol = Symbol.dispose ?? Symbol.for("Symbol.dispose");

interface Pending {
  readonly call: number; // the call it is for, its own id if it is the call
  readonly resolve: (answer: Answer) => void;
  readonly reject: (reason: unknown) => void;
}

class Connection {
  readonly #worker: Worker;
  readonly #pending = new Map<number, Pending>();
  #lastId = 0;
  #started = false;
  #closed: WorkerError | null = null;
  readonly #gone = new AbortController(); // aborts when closed, for the channels

  constructor(worker: Worker) {
    this.#worker = worker;
    worker.addEventListener("message", (event: MessageEvent<unknown>) => {
      const response = unwrap<Response>(event.data);
      if (response !== undefined) this.#receive(response);
    });
    // Once the script has run, an uncaught error is the worker's own affair:
    // it still answers. Before, it never will.
    worker.addEventListener("error", (event: Event) => {
      if (this.#started || this.#closed !== null) return;
      // A script that does not load gives an event with no message.
      const why = event instanceof ErrorEvent && event.message !== ""
        ? `${event.message} (${event.filename}:${event.lineno})`
        : "its script did not load";
      // The calls report it; with none, the page does, as uncaught.
      if (this.#pending.size > 0) event.preventDefault();
      this.close(new WorkerError(`the worker did not start: ${why}`));
    });
  }

  // close rejects the calls in flight, and those to come, with error.
  close(error: WorkerError): void {
    if (this.#closed !== null) return;
    this.#closed = error;
    this.#worker.terminate();
    this.#gone.abort();
    const pending = [...this.#pending.values()];
    this.#pending.clear();
    for (const p of pending) p.reject(error);
  }

  #receive(response: Response): void {
    this.#started = true;
    if (response.type === "ready") return;
    const pending = this.#pending.get(response.id);
    if (pending === undefined) return; // aborted
    this.#pending.delete(response.id);
    if (response.type === "error") pending.reject(unpackError(response.error));
    else pending.resolve(response);
  }

  /** Sends request, for the call named, and resolves to its answer. */
  request(request: Request, call: number, transferables: Transferable[] = []): Promise<Answer> {
    if (this.#closed !== null) return Promise.reject(this.#closed);
    return new Promise((resolve, reject) => {
      // Before it is pending: it throws if an argument cannot be cloned.
      this.#worker.postMessage({ protocol, message: request }, transferables);
      this.#pending.set(request.id, { call, resolve, reject });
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
    const settled = new AbortController(); // removes the listeners below
    const answer = this.#start(id, name, args, signals);
    const stream = new RemoteGenerator(this, id, answer, () => settled.abort());
    for (const [at, signal] of signals) {
      signal.addEventListener("abort", () => this.#abort(id, at, signal.reason, stream), { signal: settled.signal });
    }
    const result = answer.then((a) => {
      if (a.type === "generator") return stream;
      settled.abort();
      return a.type === "value" ? a.value : undefined;
    });
    answer.catch(() => settled.abort());
    return Object.assign(result, {
      [Symbol.asyncIterator]: () => {
        result.catch(() => {}); // reason: reading the stream rejects with it too
        return stream;
      },
    });
  }

  #start(id: number, name: string, args: readonly unknown[], signals: ReadonlyMap<number, AbortSignal>): Promise<Answer> {
    const aborted = [...signals.values()].find((s) => s.aborted);
    if (aborted !== undefined) return Promise.reject(aborted.reason);
    if (this.#closed !== null) return Promise.reject(this.#closed);
    const channels: number[] = [];
    const ports: MessagePort[] = [];
    const sent = args.map((arg, at) => {
      if (signals.has(at)) return undefined;
      if (!isChannel(arg)) return arg;
      const port = bridge(arg, this.#gone.signal);
      channels.push(at);
      ports.push(port);
      return port;
    });
    return this.request(
      { type: "call", id, name, args: sent, signals: [...signals.keys()], channels },
      id,
      [...transfersOf(args), ...ports],
    );
  }

  #abort(id: number, at: number, reason: unknown, stream: RemoteGenerator): void {
    if (this.#closed !== null) return;
    const message: Request = { type: "abort", id, signal: at, reason: packError(reason) };
    this.#worker.postMessage({ protocol, message });
    const waiting = [...this.#pending].filter(([, p]) => p.call === id);
    if (waiting.length === 0) stream.fail(reason);
    for (const [request, p] of waiting) {
      this.#pending.delete(request);
      p.reject(reason);
    }
  }
}

const end: IteratorReturnResult<undefined> = { done: true, value: undefined };

// RemoteGenerator is the page's side of a generator the worker runs. It asks
// for one value at a time, so the worker makes none the page does not read.
class RemoteGenerator implements AsyncIterableIterator<unknown, undefined> {
  readonly #opened: Promise<Answer>; // the call's, which says the generator is there
  readonly #connection: Connection;
  readonly #call: number;
  readonly #ended: () => void;
  #done = false;
  #failure: { readonly reason: unknown } | null = null;

  constructor(connection: Connection, call: number, opened: Promise<Answer>, ended: () => void) {
    this.#opened = opened;
    this.#connection = connection;
    this.#call = call;
    this.#ended = ended;
  }

  [Symbol.asyncIterator](): this {
    return this;
  }

  /** Has the next read reject with reason: it aborted while none was waiting. */
  fail(reason: unknown): void {
    this.#failure = { reason };
  }

  async next(): Promise<IteratorResult<unknown, undefined>> {
    if (this.#done) return end;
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
    return end;
  }

  async return(): Promise<IteratorResult<unknown, undefined>> {
    if (this.#done) return end;
    this.#finish();
    await this.#opened;
    await this.#ask("return");
    return end;
  }

  #ask(type: "next" | "return"): Promise<Answer> {
    return this.#connection.request({ type, id: this.#connection.nextId(), call: this.#call }, this.#call);
  }

  #finish(): void {
    this.#done = true;
    this.#ended();
  }
}
