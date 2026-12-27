import { app } from './app.js';
import { env } from './config/env.js';
import { logger } from './config/logger.js';
import { disconnectPrisma } from './config/prisma.js';
import { attachNotificationPushBridge } from './utils/push.js';
import { startDispatchWorker } from './modules/dispatch/dispatch.service.js';
import { startSupportReassignmentWorker } from './modules/support/chat.service.js';
import { startWebhookWorker, stopWebhookWorker } from './utils/webhook-queue.js';

// Toute notification creee part aussi en push vers les appareils du
// destinataire. Branche ici et pas dans `app.js` : les tests montent l'app sans
// devoir declencher d'appels reseau.
attachNotificationPushBridge();
const stopSupportWorker = startSupportReassignmentWorker();
// Worker in-process pour rejouer les webhooks sortants échoués avec backoff
// exponentiel. Activé seulement hors tests (les tests appellent
// `tickWebhookWorker` à la main pour déterminisme).
startWebhookWorker();
// Élargit les recherches de chauffeur arrivées au bout de leur délai.
const stopDispatchWorker = startDispatchWorker();

const server = app.listen(env.PORT, () => {
  logger.info({ port: env.PORT }, 'PRO COLIS API started');
});

let shuttingDown = false;

async function shutdown(signal, exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  stopSupportWorker();
  stopWebhookWorker();
  stopDispatchWorker();

  logger.info({ signal, exitCode }, 'Stopping PRO COLIS API');

  // Une erreur fatale ne doit pas laisser le processus bloque indefiniment si
  // une connexion reste ouverte. Docker redemarrera ensuite le conteneur.
  const forcedExit = setTimeout(() => process.exit(exitCode || 1), 10000);
  forcedExit.unref();

  server.close(async () => {
    await disconnectPrisma();
    clearTimeout(forcedExit);
    process.exit(exitCode);
  });
}

// Les callbacks explicites conservent le nom du signal dans les logs. Les
// listeners Node ne transmettent pas ce nom comme argument a la fonction.
process.on('SIGTERM', () => void shutdown('SIGTERM'));
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('unhandledRejection', (error) => {
  logger.fatal({ err: error }, 'Unhandled promise rejection');
  void shutdown('unhandledRejection', 1);
});
process.on('uncaughtException', (error) => {
  logger.fatal({ err: error }, 'Uncaught exception');
  void shutdown('uncaughtException', 1);
});
