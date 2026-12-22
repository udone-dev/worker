export function mix(a: Float32Array, b: Float32Array): Float32Array {
  return a.map((x, i) => x + (b[i] ?? 0));
}

export async function* ramp(steps: number): AsyncGenerator<number> {
  for (let i = 1; i <= steps; i++) yield i / steps;
}
