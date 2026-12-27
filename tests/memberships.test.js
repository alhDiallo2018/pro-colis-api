import { jest } from '@jest/globals';
import { randomUUID, createHash } from 'node:crypto';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { authHeader, cleanupUsers, registerPublic, registerStaff } from './helpers.js';
import { invalidatePaydunyaConfigCache } from '../src/utils/paydunya-config.js';

const base = '/api/v1/';
const plans = base + 'admin/membership-plans';
const pay = base + 'payments/paydunya/';
const dashboard = base + 'business-shipper/dashboard';
const mine = base + 'me/membership';
const master = randomUUID();
const config = { masterKey: master, privateKey: randomUUID(), token: randomUUID(), minAmount: 200 };
let admin, client, driver, ids, before, previous, gateway;
const bills = new Map();
const terms = { enabled: true, priceXof: 2500, durationDays: 14 };

beforeAll(async () => {
  before = await prisma.membershipPlan.findMany();
  previous = await prisma.systemConfig.findMany({ where: { key: { in: Object.keys(config).map(k => 'paydunya.' + k) } } });
  for (const [field, value] of Object.entries(config)) {
    const key = 'paydunya.' + field;
    await prisma.systemConfig.upsert({ where: { key }, update: { value }, create: { key, value } });
  }
  invalidatePaydunyaConfigCache();
  const phone = String(Date.now()).slice(-7);
  const a = await registerPublic('77' + phone, 'Client Pro');
  const b = await registerPublic('78' + phone, 'Chauffeur Pro', 'driver');
  const c = await registerStaff('81' + phone, 'Admin Pro', 'super_admin');
  ids = [a.body.user.id, b.body.user.id, c.userId];
  client = authHeader(a.body.accessToken);
  driver = authHeader(b.body.accessToken);
  admin = authHeader(c.accessToken);
  // Aucun paiement réel. La passerelle renvoie la facture que l'API lui a
  // transmise. Seul le transport HTTP PayDunya est simulé.
  gateway = jest.spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (!String(url).includes('paydunya.com/')) throw new Error('Service externe indisponible en test');
    if (String(url).endsWith('/create')) {
      const token = randomUUID();
      bills.set(token, JSON.parse(options.body));
      return Response.json({ token, response_code: '00', response_text: 'https://app.paydunya.com/' + token });
    }
    const bill = bills.get(String(url).split('/').pop());
    return Response.json({ response_code: '00', status: 'completed', ...bill });
  });
}, 60000);

afterAll(async () => {
  gateway?.mockRestore();
  for (const plan of before) await prisma.membershipPlan.update({ where: { code: plan.code }, data: plan });
  for (const field of Object.keys(config)) {
    const key = 'paydunya.' + field;
    const saved = previous.find(r => r.key === key);
    if (saved) await prisma.systemConfig.update({ where: { key }, data: { value: saved.value } });
    else await prisma.systemConfig.deleteMany({ where: { key } });
  }
  invalidatePaydunyaConfigCache();
  if (ids) {
    await prisma.payment.deleteMany({ where: { userId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.businessProfile.deleteMany({ where: { userId: ids[0] } });
    await cleanupUsers(ids);
  }
  await prisma.$disconnect();
});

const checkout = (user, plan) => request(app).post(pay + 'create').set(user)
  .send({ type: 'membership', plan: plan.code, revision: plan.revision });
const update = (old, values = terms) => request(app).put(plans + '/' + old.code).set(admin)
  .send({ ...values, revision: old.revision });

test('une offre ne peut être modifiée que par le super admin avec une version récente', async () => {
  await request(app).get(plans).set(client).expect(403);
  await request(app).get(plans).set(admin).expect(200);
  await request(app).put(plans + '/driver').set(driver).send(terms).expect(403);
  const old = before.find(p => p.code === 'business');
  await update(old, { ...terms, durationDays: 0 }).expect(422);
  await update(old, { ...terms, priceXof: 0 }).expect(422);
  await update(old).expect(200);
  await update(old).expect(409);
  await checkout(client, (await request(app).get(mine).set(client)).body.membership).expect(403);
});

test('validation et paiement sont cumulés, renouvellement et rejeu IPN préservent les jours', async () => {
  await prisma.businessProfile.create({ data: { userId: ids[0], companyName: 'Atelier',
    contactEmail: 'atelier@example.org', address: 'Rue Dakar', status: 'approved' } });
  const plan = (await request(app).get(mine).set(client).expect(200)).body.membership;
  expect(plan).toMatchObject({ ...terms, active: false });
  for (const path of [dashboard, base + 'shipment-batches', base + 'business-shipper/api-keys']) {
    await request(app).get(path).set(client).expect(403);
  }
  await checkout(driver, plan).expect(403);
  await request(app).post(pay + 'create').set(client).send({ type: 'membership', plan: 'business',
    revision: plan.revision, amount: 1 }).expect(422);
  const { token } = (await checkout(client, plan).expect(201)).body;
  expect(bills.get(token).invoice.total_amount).toBe(2500);
  expect((await checkout(client, plan)).body.token).toBe(token);
  await request(app).get(dashboard).set(client).expect(403);
  const next = (await update(plan, { ...terms, priceXof: 3500, durationDays: 30 }).expect(200)).body.plan;
  await checkout(client, plan).expect(409);
  await request(app).get(pay + 'confirm/' + token).set(driver).expect(403);
  const confirm = () => request(app).get(pay + 'confirm/' + token).set(client);
  bills.get(token).invoice.total_amount = 1;
  await confirm().expect(422);
  await request(app).get(dashboard).set(client).expect(403);
  bills.get(token).invoice.total_amount = 2500;
  const ipn = request(app).post(pay + 'ipn').send({ data: {
    status: 'completed', invoice: { token }, custom_data: bills.get(token).custom_data,
    hash: createHash('sha512').update(master).digest('hex')
  } });
  await Promise.all([confirm().expect(200), ipn.expect(200)]);
  expect(await prisma.payment.count({ where: { transactionId: token } })).toBe(1);
  const first = await prisma.membershipInvoice.findUnique({ where: { token } });
  expect(first.expiresAt - first.paidAt).toBe(14 * 86400000);
  await request(app).get(dashboard).set(client).expect(200);
  const renewal = (await checkout(client, next).expect(201)).body;
  await request(app).get(pay + 'confirm/' + renewal.token).set(client).expect(200);
  const latest = (await request(app).get(mine).set(client)).body.membership;
  expect(Date.parse(latest.expiresAt) - first.expiresAt.getTime()).toBe(30 * 86400000);
  // Deux ouvertures simultanées doivent présenter le même lien. Deux
  // factures différentes réellement payées doivent, elles, se cumuler.
  const [a, b] = await Promise.all([checkout(client, next), checkout(client, next)]);
  expect(a.body.token).toBeTruthy();
  expect(a.body.token).toBe(b.body.token);
  await prisma.membershipInvoice.update({ where: { token: a.body.token },
    data: { createdAt: new Date(Date.now() - 120000) } });
  const other = (await checkout(client, next).expect(201)).body;
  await Promise.all([a.body.token, other.token].map(id =>
    request(app).get(pay + 'confirm/' + id).set(client).expect(200)));
  const current = (await request(app).get(mine).set(client)).body.membership;
  expect(Date.parse(current.expiresAt) - Date.parse(latest.expiresAt)).toBe(60 * 86400000);
  const summary = (await request(app).get(plans).set(admin).expect(200)).body.plans;
  expect(summary.find(p => p.code === 'business').subscribers).toBe(1);
  await prisma.membershipInvoice.updateMany({ where: { userId: ids[0] },
    data: { paidAt: new Date(1000), expiresAt: new Date(2000) } });
  await request(app).get(dashboard).set(client).expect(403);
  await update(next, { ...terms, enabled: false }).expect(200);
  await request(app).get(dashboard).set(client).expect(200);
});

test('Chauffeur Plus débloque la tournée et ne débloque pas les dossiers professionnels', async () => {
  const plan = (await update(before.find(p => p.code === 'driver')).expect(200)).body.plan;
  const url = base + 'advertisements/' + randomUUID() + '/optimize-route';
  await request(app).post(url).set(driver).expect(403);
  const { token } = (await checkout(driver, plan).expect(201)).body;
  await request(app).get(pay + 'confirm/' + token).set(driver).expect(200);
  expect((await request(app).get(mine).set(driver)).body.membership.paid).toBe(true);
  await request(app).post(url).set(driver).expect(404);
  await request(app).get(dashboard).set(driver).expect(403);
});
