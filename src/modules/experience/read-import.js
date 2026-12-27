import { Worker } from 'node:worker_threads';
import { ValidationError } from '../../utils/errors.js';

// Les modèles Excel peuvent être fournis par des tiers. Les deux parcours
// d'import utilisent les mêmes limites de mémoire et de durée de traitement.
export function readImport(file, mode) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./import-worker.js', import.meta.url), {
      workerData: { buffer: file.buffer, filename: file.originalname, mode },
      resourceLimits: { maxOldGenerationSizeMb: 96 },
    });
    const timer = setTimeout(() => {
      worker.terminate();
      reject(new ValidationError([], 'Classeur trop complexe. Exportez une feuille simple en CSV.'));
    }, 8000);
    worker.once('message', message => {
      clearTimeout(timer);
      worker.terminate();
      if (message.error) reject(new ValidationError([], message.error));
      else resolve(message.result);
    });
    worker.once('error', () => {
      clearTimeout(timer);
      reject(new ValidationError([], 'Impossible de lire ce fichier.'));
    });
  });
}
