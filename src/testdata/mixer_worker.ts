import { exposeWorker } from "../worker.ts";
import * as mixer from "./mixer.ts";

exposeWorker(mixer);
