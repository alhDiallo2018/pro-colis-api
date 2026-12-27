import { once } from 'node:events';
import { createServer } from 'node:http';
import request from 'supertest';
import { app } from '../src/app.js';

// Supertest ouvre sinon un port à chaque appel de request(app). Pour les
// longues séquences, toutes les requêtes doivent viser le même serveur local,
// sur la même famille d'adresses, sans conserver de cookie entre comptes.
export function localHttp() {
  const server = createServer(app);
  beforeAll(async () => {
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
  });
  afterAll(async () => {
    if (!server.listening) return;
    const closed = once(server, 'close');
    server.close();
    await closed;
  });
  return request(server);
}
