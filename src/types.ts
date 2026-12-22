import type { Receiver } from "./channel.ts";

/**
 * Functions a worker exposes, in an object or a module. None is then, a
 * promise's method, which would make it look like one, or close, Remote's own.
 */
export type Functions<T> = { readonly [K in keyof T]: K extends "then" | "close" ? never : (...args: never[]) => unknown };

/** The page's side of a function: a call returns a promise, or an async iterable for an async generator. */
export type RemoteFunction<F> = F extends (...args: infer A) => infer R
  ? (...args: { [I in keyof A]: Passed<A[I]> }) => Answered<R>
  : never;

/** The page's side of the functions T a worker exposes. */
export type Remote<T> = { readonly [K in keyof T]: RemoteFunction<T[K]> } & Disposable & {
  /** Terminates the worker, as disposing of this does. Its calls reject with a WorkerError. */
  close(): void;
};

// What the page passes for an argument of type A. For a channel to receive
// from, only receive is used: the worker's end has an iterator of its own. A
// function cannot be sent.
type Passed<A> = A extends Receiver<unknown> ? Omit<A, typeof Symbol.asyncIterator>
  : A extends (...args: never[]) => unknown ? never
  : A;

// any and never are each of every type at once, so they come first. In
// brackets, a union is taken whole.
// deno-lint-ignore no-explicit-any -- a function of any answers any
type Answered<R> = 0 extends 1 & Awaited<R> ? Promise<any>
  : [R] extends [never] ? Promise<never>
  : [Awaited<R>] extends [never] ? Promise<never>
  : [Awaited<R>] extends [AsyncGenerator<infer T, unknown, unknown>] ? AsyncIterable<T>
  : Promise<Awaited<R>>;
