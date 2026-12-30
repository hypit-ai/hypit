import { parentPort, workerData } from "node:worker_threads";
import { loadStagedPackComponents, type StagedPackComponents } from "./load.js";

parentPort!.postMessage(await loadStagedPackComponents(workerData as StagedPackComponents));
