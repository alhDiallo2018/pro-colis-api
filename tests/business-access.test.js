import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { dispatchShipmentEvent } from '../src/utils/shipment-webhook-service.js';
import { authHeader, cleanupUsers, registerPublic, registerStaff } from './helpers.js';

const root = '/api/v1/';
const business = root + 'business-shipper/';
const partner = root + 'public/business/';
const admin = root + 'admin/business-profiles';
const fields = { companyName: 'Atelier de test', address: 'Rue de Dakar', contactEmail: 'test@example.org' };
const ids = [], zones = [];
const key = 'business.requireApproval';
let previous, client, staff, subscription;
beforeAll(async () => {
  previous = await prisma.systemConfig.findUnique({ where: { key } });
  const phone = String(Date.now()).slice(-8);
  const a = await registerPublic('+2217' + phone, 'Test Client');
  const b = await registerStaff('+2218' + phone, 'Test Responsable', 'super_admin');
  ids.push(a.body.user.id, b.userId);
  client = authHeader(a.body.accessToken);
  staff = authHeader(b.accessToken);
  for (const city of ['Dakar', 'Thiès']) {
    const zone = await prisma.zone.create({ data: { name: city + randomUUID(), latitude: 14.7, longitude: -17.4 } });
    zones.push(zone.id);
  }
});
afterAll(async () => {
  if (subscription) await prisma.webhookDelivery.deleteMany({ where: { partnerKeyId: 'owner:' + subscription } });
  if (previous) await prisma.systemConfig.update({ where: { key }, data: { value: previous.value, updatedBy: previous.updatedBy } });
  else await prisma.systemConfig.deleteMany({ where: { key } });
  await prisma.parcelEvent.deleteMany({ where: { userId: { in: ids } } });
  await prisma.parcel.deleteMany({ where: { senderId: { in: ids } } });
  await prisma.zone.deleteMany({ where: { id: { in: zones } } });
  await cleanupUsers(ids);
  await prisma.$disconnect();
});

test('particulier, validation, clés limitées, publication idempotente, suivi et révocation', async () => {
  await request(app).get(admin).set(client).expect(403);
  await request(app).put(admin + '/settings').set(staff).send({ requireApproval: true }).expect(200);
  for (const path of [business + 'api-keys', business + 'dashboard', business + 'invoices', root + 'shipment-batches']) {
    await request(app).get(path).set(client).expect(403);
  }
  await request(app).post(root + 'client/parcels/bulk-create').set(client).send({}).expect(403);
  const submitted = await request(app).post(business + 'profile').set(client).send(fields).expect(201);
  expect(submitted.body.profile.status).toBe('pending');
  const { submittedAt } = submitted.body.profile;
  await request(app).post(business + 'profile').set(client).send(fields).expect(409);
  await request(app).get(business + 'api-keys').set(client).expect(403);
  const review = admin + '/' + ids[0];
  await request(app).patch(review).set(staff).send({ status: 'approved', submittedAt }).expect(200);
  await request(app).get(business + 'dashboard').set(client).expect(200);
  await request(app).post(business + 'api-keys').set(client).send({ partnerName: 'refus', webhookUrl: 'https://127.0.0.1' }).expect(422);
  // Même modèle dans les deux écrans. L'aperçu ne publie aucun colis.
  const template = new URL('../public/outputs/procolis-imports/colis.xlsx', import.meta.url);
  for (const mode of ['drafts', 'bulk']) {
    const preview = await request(app).post(root + 'experience/imports/preview?mode=' + mode)
      .set(client).attach('file', decodeURIComponent(template.pathname)).expect(200);
    expect(preview.body.drafts[0].data).toMatchObject({ receiverPhone: '+221770000001', weight: 2.5 });
    expect(preview.body.drafts).toHaveLength(2);
  }
  const issue = async opts => (await request(app).post(business + 'api-keys').set(client).send({ partnerName: 'ERP', ...opts }).expect(201)).body.key;
  const reader = await issue({ scopes: ['parcel.read'] });
  const writer = await issue({ scopes: ['parcel.write', 'webhook.receive'], webhookUrl: 'https://example.org/callback' });
  subscription = writer.keyId;
  const edit = await request(app).patch(business + 'api-keys/' + writer.keyId).set(client)
    .send({ webhookUrl: 'https://example.org/updated' }).expect(200);
  expect(edit.body.webhookSecretOnce).toBeTruthy();
  expect(edit.body.key.webhookSecret).toBeUndefined();
  const list = await request(app).get(business + 'api-keys').set(client).expect(200);
  expect(JSON.stringify(list.body)).not.toContain(edit.body.webhookSecretOnce);
  const read = { 'X-Api-Key': reader.secretOnce }, write = { 'X-Api-Key': writer.secretOnce };
  await request(app).get(partner + 'parcels').set(write).expect(403);
  await request(app).post(partner + 'parcels').set(read).send({}).expect(403);
  await request(app).get(partner + 'zones').set(write).expect(200);
  const body = { requestId: randomUUID(), receiverName: 'Awa Diop', receiverPhone: '770000000',
    description: 'Test', weight: 1, price: 2000, departureZoneId: zones[0], arrivalZoneId: zones[1] };
  await request(app).post(partner + 'parcels').set(write).send({ ...body, senderId: ids[1] }).expect(422);
  const publish = async () => (await request(app).post(partner + 'parcels').set(write).send(body).expect(201)).body.parcel;
  const parcel = await publish();
  expect((await publish()).id).toBe(parcel.id);
  const bulkBody = { parcels: [{ ...body, requestId: randomUUID(), isFreeForBidding: true }] };
  const bulk = async () => (await request(app).post(root + 'client/parcels/bulk-create').set(client).send(bulkBody).expect(201)).body.results[0];
  const line = await bulk();
  expect(line.success).toBe(true);
  expect((await bulk()).parcelId).toBe(line.parcelId);
  const result = await request(app).get(partner + 'parcels/' + parcel.id).set(read).expect(200);
  expect(result.body.parcel.trackingNumber).toBe(parcel.trackingNumber);
  expect(result.body.parcel.receiverPhone).toBeUndefined();
  for (const senderId of ids) await dispatchShipmentEvent({ type: 'shipment.updated', parcel: { ...parcel, senderId } });
  expect(await prisma.webhookDelivery.count({ where: { partnerKeyId: 'owner:' + subscription } })).toBe(1);
  await request(app).patch(review).set(staff).send({ status: 'rejected', note: 'À corriger', submittedAt }).expect(200);
  await request(app).get(partner + 'parcels').set(read).expect(401);
  await request(app).put(admin + '/settings').set(staff).send({ requireApproval: false }).expect(200);
  const again = await request(app).post(business + 'profile').set(client).send(fields).expect(201);
  expect(again.body.profile.status).toBe('pending');
  const fresh = await registerPublic('+2216' + String(Date.now()).slice(-8), 'Test Auto');
  ids.push(fresh.body.user.id);
  const automatic = await request(app).post(business + 'profile').set(authHeader(fresh.body.accessToken)).send(fields).expect(201);
  expect(automatic.body.profile.status).toBe('approved');
  const other = await request(app).post(business + 'api-keys').set(authHeader(fresh.body.accessToken))
    .send({ partnerName: 'Autre boutique', scopes: ['parcel.read'] }).expect(201);
  await request(app).get(partner + 'parcels/' + parcel.id).set('X-Api-Key', other.body.key.secretOnce).expect(404);
});
