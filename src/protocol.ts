// What the page and the worker say to each other.
import type { SentError } from "./errors.ts";

// mark sets this package's messages on the worker itself apart from an app's.
const mark = "github.com/udone-dev/worker";

/**
 * What crosses on the worker itself, only to set a connection up: the worker
 * says exposed once it can be called, and again to hello, for a page that imports
 * it later, and the page
 * answers with a port of its own for the calls. Until then they wait in the
 * port: a message to a worker that has no listener yet, as while its script
 * awaits at the top level, is lost.
 */
export type Setup =
  | { readonly mark: typeof mark; readonly type: "hello" | "exposed" }
  | { readonly mark: typeof mark; readonly type: "port"; readonly port: MessagePort };

export function setup(type: "hello" | "exposed"): Setup {
  return { mark, type };
}

export function setupPort(port: MessagePort): Setup {
  return { mark, type: "port", port };
}

/** Reports whether data is this package's: both sides run the same version, so its mark vouches for the rest. */
export function isSetup(data: unknown): data is Setup {
  return typeof data === "object" && data !== null && "mark" in data && data.mark === mark;
}

/** What the page asks. Each has an id of its own but abort, which has the call's; next and return name the call. */
export type Request =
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

/** What the worker answers. */
export type Response =
  | { readonly type: "value"; readonly id: number; readonly value: unknown }
  | { readonly type: "generator"; readonly id: number }
  | { readonly type: "done"; readonly id: number }
  | { readonly type: "error"; readonly id: number; readonly error: SentError }
  | { readonly type: "unreadable" }; // a request the worker could not read, so nobody knows whose

export type Answer = Exclude<Response, { readonly type: "error" | "unreadable" }>;
