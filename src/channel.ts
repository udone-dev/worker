// Channels a page passes to a function of its worker. The channel stays on the
// page; the worker's end asks for each value over a port, so what it sends or
// receives waits as it would beside the channel, with no buffer in between.
import { packError, unpackError } from "./errors.ts";
import type { SentError } from "./errors.ts";
import { transfersOf } from "./transfer.ts";

export interface ChannelOptions {
  readonly signal?: AbortSignal;
}

/** The end of a channel to receive from: golikejs's Channel has it, and an argument of a worker's function may. */
export interface Receiver<T> extends AsyncIterable<T> {
  /** Resolves to the next value and true, or to undefined and false once the channel is closed and empty. */
  receive(options?: ChannelOptions): Promise<[T, true] | [undefined, false]>;
}

/** The end of a channel to send to: golikejs's Channel has it, and an argument of a worker's function may. */
export interface Sender<T> {
  /** Resolves once the value is received, or in the channel's buffer. */
  send(value: T, options?: ChannelOptions): Promise<void>;
  close(): void;
}

type Ends = Partial<Receiver<unknown> & Sender<unknown>>;

// What the worker's end asks. cancel names the receive or send it is for.
type Request =
  | { readonly type: "receive"; readonly id: number }
  | { readonly type: "send"; readonly id: number; readonly value: unknown }
  | { readonly type: "cancel"; readonly id: number }
  | { readonly type: "close" };

type Response =
  | { readonly type: "received"; readonly id: number; readonly value: unknown; readonly ok: boolean }
  | { readonly type: "sent"; readonly id: number }
  | { readonly type: "error"; readonly id: number; readonly error: SentError };

/** Reports whether value is a channel, or an end of one. It holds functions, so it could not be cloned otherwise. */
export function isChannel(value: unknown): value is Ends {
  return typeof value === "object" && value !== null &&
    ("receive" in value && typeof value.receive === "function" || "send" in value && typeof value.send === "function");
}

/** Answers for channel on the port returned, for a RemoteChannel in the worker, until signal aborts. */
export function bridge(channel: Ends, signal: AbortSignal): MessagePort {
  const { port1: port, port2: remote } = new MessageChannel();
  const running = new Map<number, AbortController>();
  const reply = (message: Response, value?: unknown): void => port.postMessage(message, transfersOf([value]));

  const run = async (request: Extract<Request, { type: "receive" | "send" }>, options: ChannelOptions): Promise<void> => {
    const { id } = request;
    if (request.type === "send") {
      if (channel.send === undefined) throw new TypeError("the channel has no send");
      await channel.send(request.value, options);
      return reply({ type: "sent", id });
    }
    if (channel.receive === undefined) throw new TypeError("the channel has no receive");
    const [value, ok] = await channel.receive(options);
    reply({ type: "received", id, value, ok }, value);
  };

  port.onmessage = (event: MessageEvent<Request>) => {
    const request = event.data;
    switch (request.type) {
      case "close":
        channel.close?.();
        return;
      case "cancel":
        running.get(request.id)?.abort();
        return;
      default: {
        const { id } = request;
        const stop = new AbortController();
        running.set(id, stop);
        run(request, { signal: stop.signal })
          .catch((error: unknown) => reply({ type: "error", id, error: packError(error) }))
          .finally(() => running.delete(id));
      }
    }
  };
  // A worker that is gone must not take the next value.
  signal.addEventListener("abort", () => {
    for (const stop of running.values()) stop.abort();
    port.close();
  }, { once: true });
  return remote;
}

interface Pending {
  readonly resolve: (response: Response) => void;
  readonly reject: (reason: unknown) => void;
  readonly signal: AbortSignal | undefined;
}

/** The worker's end of a channel the page passed. */
export class RemoteChannel implements Receiver<unknown>, Sender<unknown> {
  readonly #port: MessagePort;
  readonly #pending = new Map<number, Pending>();
  #lastId = 0;

  constructor(port: MessagePort) {
    this.#port = port;
    port.onmessage = (event: MessageEvent<Response>) => {
      const response = event.data;
      const pending = this.#pending.get(response.id);
      if (pending === undefined) return;
      this.#pending.delete(response.id);
      if (response.type !== "error") return pending.resolve(response);
      pending.reject(pending.signal?.aborted ? pending.signal.reason : unpackError(response.error));
    };
  }

  async receive(options: ChannelOptions = {}): Promise<[unknown, true] | [undefined, false]> {
    const response = await this.#ask({ type: "receive", id: ++this.#lastId }, options);
    return response.type === "received" && response.ok ? [response.value, true] : [undefined, false];
  }

  async send(value: unknown, options: ChannelOptions = {}): Promise<void> {
    await this.#ask({ type: "send", id: ++this.#lastId, value }, options, value);
  }

  close(): void {
    this.#port.postMessage({ type: "close" } satisfies Request);
  }

  async *[Symbol.asyncIterator](): AsyncGenerator<unknown, void, void> {
    for (;;) {
      const [value, ok] = await this.receive();
      if (!ok) return;
      yield value;
    }
  }

  async #ask(request: Extract<Request, { readonly id: number }>, { signal }: ChannelOptions, value?: unknown): Promise<Response> {
    signal?.throwIfAborted();
    const { id } = request;
    // The page says how it ended: a value received just before the abort is
    // still the caller's, not lost.
    const cancel = (): void => this.#port.postMessage({ type: "cancel", id } satisfies Request);
    signal?.addEventListener("abort", cancel, { once: true });
    try {
      return await new Promise((resolve, reject) => {
        this.#port.postMessage(request, transfersOf([value]));
        this.#pending.set(id, { resolve, reject, signal });
      });
    } finally {
      signal?.removeEventListener("abort", cancel);
    }
  }
}
