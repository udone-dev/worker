import { serve } from "../worker.ts";

const ready: unknown = JSON.parse("false");
if (!ready) throw new Error("bad settings");

export const api = serve({ rate: (): number => 48_000 });
