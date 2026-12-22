import { exposeWorker } from "../worker.ts";

const ready: unknown = JSON.parse("false");
if (!ready) throw new Error("bad settings");

const functions = exposeWorker({ rate: (): number => 48_000 });

export type Throwing = typeof functions;
