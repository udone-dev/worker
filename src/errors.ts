// Errors as they cross between the page and the worker. Structured clone
// keeps the class of the built-in errors, but browsers differ on the stack and
// the cause, and an error of the app's own class loses its name.

/** A thrown value as it is sent: an error's parts, or a value that is no error. */
export type SentError = SentErrorParts | { readonly kind: "value"; readonly value: unknown };

interface SentErrorParts {
  readonly kind: "error" | "dom" | "aggregate";
  readonly type: number; // where in classes its class is, or -1
  readonly name: string;
  readonly message: string;
  readonly stack: string | undefined;
  readonly cause: SentError | undefined;
  readonly errors: readonly SentError[] | undefined; // an AggregateError's
}

const classes: readonly (new (message: string) => Error)[] = [
  EvalError,
  RangeError,
  ReferenceError,
  SyntaxError,
  TypeError,
  URIError,
  // A browser may have it turned off.
  ...(typeof WebAssembly === "undefined"
    ? []
    : [WebAssembly.CompileError, WebAssembly.LinkError, WebAssembly.RuntimeError]),
];

/** Takes a thrown value apart for sending. Whatever was thrown, the result can be sent. */
export function packError(thrown: unknown): SentError {
  return pack(thrown, new Set());
}

// seen holds the errors above this one: a cause may lead back to one.
function pack(thrown: unknown, seen: ReadonlySet<unknown>): SentError {
  if (!(thrown instanceof Error)) {
    return { kind: "value", value: cloneable(thrown) ? thrown : text(thrown) };
  }
  const within = new Set([...seen, thrown]);
  const { cause } = thrown;
  const inner: unknown[] | undefined = thrown instanceof AggregateError ? thrown.errors : undefined;
  return {
    kind: thrown instanceof DOMException ? "dom" : inner === undefined ? "error" : "aggregate",
    // By its class, not its name: an app may have a RuntimeError of its own.
    type: classes.findIndex((c) => thrown instanceof c),
    name: text(thrown.name),
    message: text(thrown.message),
    stack: thrown.stack === undefined ? undefined : text(thrown.stack),
    cause: cause === undefined || within.has(cause) ? undefined : pack(cause, within),
    errors: inner?.filter((e) => !within.has(e)).map((e) => pack(e, within)),
  };
}

function cloneable(value: unknown): boolean {
  try {
    structuredClone(value);
    return true;
  } catch {
    // reason: the answer, not a failure: the value is sent as text instead.
    return false;
  }
}

function text(value: unknown): string {
  try {
    return String(value);
  } catch {
    // reason: an object may have no toString, or one that throws.
    return Object.prototype.toString.call(value);
  }
}

/** Puts a sent error together again: of its class if built in, or an Error with its name. */
export function unpackError(sent: SentError): unknown {
  if (sent.kind === "value") return sent.value;
  const error = make(sent);
  const define = (key: string, value: unknown): void => {
    Object.defineProperty(error, key, { value, configurable: true, writable: true });
  };
  if (error.name !== sent.name) define("name", sent.name);
  if (sent.stack !== undefined) define("stack", sent.stack);
  if (sent.cause !== undefined) define("cause", unpackError(sent.cause));
  return error;
}

function make({ kind, type, name, message, errors = [] }: SentErrorParts): Error {
  if (kind === "dom") return new DOMException(message, name);
  if (kind === "aggregate") return new AggregateError(errors.map(unpackError), message);
  return new (classes[type] ?? Error)(message);
}
