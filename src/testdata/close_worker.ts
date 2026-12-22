import { exposeWorker } from "../worker.ts";

// @ts-expect-error close is the page's, to end the worker
const functions = exposeWorker({ close: (): void => {} });

export type Closing = typeof functions;
