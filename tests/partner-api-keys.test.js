import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { registerStaff, authHeader, cleanupUsers } from './helpers.js';

const path = '/api/v1/super-admin/api-keys';
const roles = ['support', 'support_technique', 'support_commercial'];
const actors = {};
const suffix = Date.now().toString().slice(-7);
const webhookUrl = 'https://example.org/colis';
const payload = { partnerName: 'Partenaire ' + suffix, scopes: ['parcel.read', 'webhook.receive'], webhookUrl };
const auth = role => authHeader(actors[role].accessToken);

describe('clés partenaires de la plateforme', () => {
  let key;
  beforeAll(async () => {
    // Les comptes sont promus par les fixtures après inscription publique.
    for (const [index, role] of ['super_admin', ...roles, 'admin'].entries()) {
      actors[role] = await registerStaff('6' + index + suffix, 'Test ' + role, role);
    }
    const response = await request(app).post(path).set(auth('super_admin')).send(payload).expect(201);
    key = response.body.key;
    expect(key.secretOnce).toBeTruthy();
  }, 60000);

  afterAll(async () => {
    await prisma.apiKey.deleteMany({ where: { partnerName: payload.partnerName } });
    await cleanupUsers(Object.values(actors).map(actor => actor.userId));
    await prisma.$disconnect();
  });

  it.each(roles)('%s ne reçoit ni URL ni secret et ne peut rien modifier', async role => {
    const headers = auth(role);
    const list = await request(app).get(path).set(headers).expect(200);
    const row = list.body.keys.find(item => item.id === key.id);
    expect(row).toMatchObject({ active: true, partnerName: payload.partnerName, webhookUrl: null });
    for (const name of ['secretOnce', 'keyHash', 'webhookSecret', 'webhookSecretOnce']) {
      expect(row).not.toHaveProperty(name);
    }
    const url = path + '/' + key.keyId;
    await request(app).post(path).set(headers).send(payload).expect(403);
    await request(app).patch(url).set(headers).send({ active: false }).expect(403);
    await request(app).post(url + '/rotate').set(headers).expect(403);
    await request(app).post(url + '/deactivate').set(headers).expect(403);
  });

  it('exclut le gestionnaire de garage du registre des partenaires', async () => {
    await request(app).get(path).set(auth('admin')).expect(403);
  });

  it('valide le webhook et distingue un retrait explicite du champ absent', async () => {
    const url = path + '/' + key.keyId;
    const headers = auth('super_admin');
    await request(app).post(path).set(headers).send({ ...payload, webhookUrl: 'http://example.org' }).expect(422);
    await request(app).patch(url).set(headers).send({ webhookUrl: 'http://example.org' }).expect(422);
    const result = await request(app).patch(url).set(headers).send({ active: true }).expect(200);
    expect(result.body.key.webhookUrl).toBe(webhookUrl);
    const cleared = await request(app).patch(url).set(headers).send({ webhookUrl: null }).expect(200);
    expect(cleared.body.key.webhookUrl).toBeNull();
  });
});
