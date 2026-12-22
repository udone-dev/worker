// Errors as they cross between the page and the worker. Structured clone
// keeps the class of the built-in errors, but browsers differ on the stack and
// the cause, and an error of the app's own class loses its name.

/** A thrown value as it is sent: an error's parts, or a value that is no error. */
export type SentError = SentErrorParts | { readonly kind: "value"; readonly value: unknown };

interface SentErrorParts {
  readonly kind: "error" | "dom";
  readonly name: string;
  readonly message: string;
  readonly stack: string | undefined;
  readonly cause: SentError | undefined;
}

const classes: ReadonlyMap<string, new (message: string) => Error> = new Map<string, new (message: string) => Error>([
  ["EvalError", EvalError],
  ["RangeError", RangeError],
  ["ReferenceError", ReferenceError],
  ["SyntaxError", SyntaxError],
  ["TypeError", TypeError],
  ["URIError", URIError],
]);

/** Takes a thrown value apart for sending. */
export function packError(thrown: unknown): SentError {
  return pack(thrown, new Set());
}

// seen holds the errors above this one: a cause may lead back to one.
function pack(thrown: unknown, seen: ReadonlySet<unknown>): SentError {
  if (!(thrown instanceof Error)) {
    return { kind: "value", value: cloneable(thrown) ? thrown : String(thrown) };
  }
  const { cause } = thrown;
  return {
    kind: thrown instanceof DOMException ? "dom" : "error",
    name: thrown.name,
    message: thrown.message,
    stack: thrown.stack,
    cause: cause === undefined || seen.has(cause) || cause === thrown
      ? undefined
      : pack(cause, new Set([...seen, thrown])),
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

/** Puts a sent error together again: of its class if built in, or an Error with its name. */
export function unpackError(sent: SentError): unknown {
  if (sent.kind === "value") return sent.value;
  const error = sent.kind === "dom"
    ? new DOMException(sent.message, sent.name)
    : new (classes.get(sent.name) ?? Error)(sent.message);
  const define = (key: string, value: unknown): void => {
    Object.defineProperty(error, key, { value, configurable: true, writable: true });
  };
  if (error.name !== sent.name) define("name", sent.name);
  if (sent.stack !== undefined) define("stack", sent.stack);
  if (sent.cause !== undefined) define("cause", unpackError(sent.cause));
  return error;
}
