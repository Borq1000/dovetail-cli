import { parentPort, workerData } from "node:worker_threads";
import { scan } from "./scan.js";
const { root, name, args } = workerData;
parentPort!.postMessage(scan(root, name, args));
