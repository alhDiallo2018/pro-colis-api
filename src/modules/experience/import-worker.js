import { parentPort, workerData } from "node:worker_threads";
import { importPreview, readRows } from "./imports.js";
try {
  parentPort.postMessage({
    result: workerData.mode === 'navettes'
      ? await readRows(Buffer.from(workerData.buffer), workerData.filename)
      : await importPreview(Buffer.from(workerData.buffer), workerData.filename, workerData.mode === 'bulk'),
  });
} catch (error) {
  parentPort.postMessage({
    error: error.publicMessage || "Fichier invalide ou trop volumineux",
  });
}
