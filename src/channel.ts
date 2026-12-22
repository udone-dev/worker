// Channels a page passes to a function of its worker. The channel stays on the
// page; the worker's end asks for each value over a port, so what it sends or
// receives waits as it would beside the channel, with no buffer in between.
// The worker has it while the call runs: a call that is over takes no value.
import { packError, unpackError } from "./errors.ts";
import type { SentError } from "./errors.ts";
import { movesItself, takeTransfers } from "./transfer.ts";

export interface ChannelOptions {
  readonly signal?: AbortSignal;
}

/** The end of a channel to receive from: golikejs's Channel has it, and an argument of a worker's function may. */
export interface Receiver<T> extends AsyncIterable<T> {
  /** Resolves to the next value and true, or to undefined and false once the channel is closed and empty. */
  readonly receive: (options?: ChannelOptions) => Promise<[T, true] | [undefined, false]>;
}

/** The end of a channel to send to: golikejs's Channel has it, and an argument of a worker's function may. */
export interface Sender<T> {
  /** Resolves once the value is received, or in the channel's buffer. */
  readonly send: (value: T, options?: ChannelOptions) => Promise<void>;
  readonly close: () => void;
}

/** A channel, or an end of one, as the page has it. */
export type Channel = Partial<Pick<Receiver<unknown>, "receive"> & Sender<unknown>>;

// What the worker's end asks. cancel names the receive or send it is for;
// release, the last, says that the call is over.
type Request =
  | { readonly type: "receive"; readonly id: number }
  | { readonly type: "send"; readonly id: number; readonly value: unknown }
  | { readonly type: "cancel"; readonly id: number }
  | { readonly type: "close" | "release" };

type Response =
  | { readonly type: "received"; readonly id: number; readonly value: unknown; readonly ok: boolean }
  | { readonly type: "sent"; readonly id: number }
  | { readonly type: "error"; readonly id: number; readonly error: SentError }
  | { readonly type: "unreadable" }; // what the worker asked, so nobody knows which

/** Reports whether value is a channel, or an end of one. It holds functions, so it could not be cloned otherwise. */
export function isChannel(value: unknown): value is Channel {
  if (typeof value !== "object" || value === null || movesItself(value)) return false;
  const has = (key: string): boolean => typeof Reflect.get(value, key) === "function";
  return has("receive") || has("send") && has("close");
}

interface Running {
  readonly type: "receive" | "send";
  readonly stop: AbortController;
}

/** The page's side of a channel a call has: it does on the channel what the worker asks. */
export class ChannelBridge {
  /** What to send the worker, for a RemoteChannel. */
  readonly remote: MessagePort;
  readonly #port: MessagePort;
  readonly #channel: Channel;
  readonly #running = new Map<number, Running>();
  readonly #released: () => void;
  #aborted: { readonly reason: unknown } | null = null;
  #over = false;

  /** Calls released once the worker is done with the channel. */
  constructor(channel: Channel, released: () => void) {
    const { port1, port2 } = new MessageChannel();
    this.#channel = channel;
    this.#released = released;
    this.#port = port1;
    this.remote = port2;
    port1.onmessage = (event: MessageEvent<Request>) => this.#receive(event.data);
    port1.onmessageerror = () => this.#reply({ type: "unreadable" });
  }

  /** Fails what the worker has asked, and all it will ask, with reason: its call aborted. */
  abort(reason: unknown): void {
    this.#aborted ??= { reason };
    for (const { stop } of this.#running.values()) stop.abort(reason);
  }

  /** Lets the worker receive no more: its call is over. What it sent last still goes. */
  finish(): void {
    this.#over = true;
    for (const { type, stop } of this.#running.values()) if (type === "receive") stop.abort(over());
  }

  /** Ends it, when the worker is gone. */
  close(): void {
    this.abort(undefined);
    this.#end();
  }

  #end(): void {
    this.#port.onmessage = null; // or the port keeps the channel in memory
    this.#port.close();
    this.#released();
  }

  #receive(request: Request): void {
    switch (request.type) {
      case "close":
        this.#channel.close?.();
        return;
      case "cancel":
        this.#running.get(request.id)?.stop.abort();
        return;
      case "release":
        this.finish();
        this.#end();
        return;
      default: {
        const { id, type } = request;
        const stop = new AbortController();
        this.#running.set(id, { type, stop });
        this.#run(request, stop.signal)
          .catch((error: unknown) => this.#reply({ type: "error", id, error: packError(error) }))
          .finally(() => this.#running.delete(id));
      }
    }
  }

  async #run(request: Extract<Request, { type: "receive" | "send" }>, signal: AbortSignal): Promise<void> {
    if (this.#aborted !== null) throw this.#aborted.reason;
    const { id } = request;
    if (request.type === "send") {
      if (this.#channel.send === undefined) throw new TypeError("the channel has no send");
      await this.#channel.send(request.value, { signal });
      return this.#reply({ type: "sent", id });
    }
    if (this.#over) throw over();
    if (this.#channel.receive === undefined) throw new TypeError("the channel has no receive");
    const [value, ok] = await this.#channel.receive({ signal });
    this.#reply({ type: "received", id, value, ok }, value);
  }

  #reply(response: Response, value?: unknown): void {
    this.#port.postMessage(response, takeTransfers([value]));
  }
}

interface Pending {
  readonly type: "receive" | "send";
  readonly resolve: (response: Response) => void;
  readonly reject: (reason: unknown) => void;
  readonly signal: AbortSignal | undefined;
}

/** The worker's end of a channel the page passed. */
export class RemoteChannel implements Receiver<unknown>, Sender<unknown> {
  readonly #port: MessagePort;
  readonly #pending = new Map<number, Pending>();
  #lastId = 0;
  #released = false;

  constructor(port: MessagePort) {
    this.#port = port;
    port.onmessage = (event: MessageEvent<Response>) => {
      const response = event.data;
      if (response.type === "unreadable") return this.#unreadable();
      const pending = this.#pending.get(response.id);
      if (pending === undefined) return;
      this.#pending.delete(response.id);
      if (response.type !== "error") return pending.resolve(response);
      pending.reject(pending.signal?.aborted ? pending.signal.reason : unpackError(response.error));
    };
    port.onmessageerror = () => this.#unreadable();
  }

  #unreadable(): void {
    for (const { reject } of this.#pending.values()) reject(new DOMException("a value could not be read", "DataCloneError"));
    this.#pending.clear();
  }

  readonly receive = async (options: ChannelOptions = {}): Promise<[unknown, true] | [undefined, false]> => {
    const response = await this.#ask({ type: "receive", id: ++this.#lastId }, options);
    return response.type === "received" && response.ok ? [response.value, true] : [undefined, false];
  };

  readonly send = async (value: unknown, options: ChannelOptions = {}): Promise<void> => {
    await this.#ask({ type: "send", id: ++this.#lastId, value }, options, value);
  };

  readonly close = (): void => {
    if (!this.#released) this.#port.postMessage({ type: "close" } satisfies Request);
  };

  /** Gives the channel back, once the call is over. */
  release(): void {
    if (this.#released) return;
    this.#released = true;
    // On the channel's own port, so after all that was sent on it.
    this.#port.postMessage({ type: "release" } satisfies Request);
    this.#port.close();
    // A send may still arrive, which nobody here will hear of: it is no error.
    for (const { type, reject } of this.#pending.values()) if (type === "receive") reject(over());
    this.#pending.clear();
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown, void, void> {
    for (;;) {
      const [value, ok] = await this.receive();
      if (!ok) return;
      yield value;
    }
  }

  async #ask(request: Extract<Request, { type: "receive" | "send" }>, { signal }: ChannelOptions, value?: unknown): Promise<Response> {
    signal?.throwIfAborted();
    if (this.#released) throw over();
    const { id } = request;
    // The page says how it ended: a value received just before the abort is
    // still the caller's, not lost.
    const cancel = (): void => this.#port.postMessage({ type: "cancel", id } satisfies Request);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        this.#port.postMessage(request, takeTransfers([value]));
        this.#pending.set(id, { type: request.type, resolve, reject, signal });
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }
}

function over(): Error {
  return new Error("the call this channel was passed to is over");
}
