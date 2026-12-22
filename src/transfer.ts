const transfers = new WeakMap<object, readonly Transferable[]>();

/**
 * Marks value, an argument, a returned value, or one yielded or sent on a
 * channel, to move transferables rather than copy them the next time it is
 * sent: the sender can no longer use them. Without it, everything is copied.
 */
export function transfer<T extends object>(value: T, transferables: readonly Transferable[]): T {
  transfers.set(value, transferables);
  return value;
}

/** Reports whether transfer marked value to be moved itself, as a MessagePort is. */
export function movesItself(value: object): boolean {
  return transfers.get(value)?.some((t) => t === value) ?? false;
}

/** Takes what transfer marked of values, each once: views of one buffer may both name it. */
export function takeTransfers(values: readonly unknown[]): Transferable[] {
  const all = new Set<Transferable>();
  for (const value of values) {
    if (typeof value !== "object" || value === null) continue;
    for (const t of transfers.get(value) ?? []) all.add(t);
    transfers.delete(value);
  }
  return [...all];
}
