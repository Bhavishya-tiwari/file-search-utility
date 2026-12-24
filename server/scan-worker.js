// Runs a scan off the main thread so searches stay fast while the index is refreshed.
import { parentPort, workerData } from 'node:worker_threads';
import { runScan } from './scanner.js';

const summary = runScan(workerData.config, (data) => parentPort.postMessage({ type: 'progress', data }));
parentPort.postMessage({ type: 'done', data: summary });
