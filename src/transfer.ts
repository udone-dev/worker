const transfers = new WeakMap<object, readonly Transferable[]>();

/**
 * Marks value, an argument, a returned value, or one yielded or sent on a
 * channel, to move transferables rather than copy them: the sender can no
 * longer use them. Without it, everything is copied.
 */
export function transfer<T extends object>(value: T, transferables: readonly Transferable[]): T {
  transfers.set(value, transferables);
  return value;
}

/** What transfer marked of values. */
export function transfersOf(values: readonly unknown[]): Transferable[] {
  return values.flatMap((v) => typeof v === "object" && v !== null ? transfers.get(v) ?? [] : []);
}
