import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { registerPublic, authHeader, cleanupUsers } from './helpers.js';
import { pickupDeadline, legCapacity } from '../src/modules/trips/pickup.js';

const users = [], zones = [];
const suffix = Date.now().toString().slice(-7);
let driver, client, line;
beforeAll(async () => {
  for (const [prefix, role] of [['81', 'driver'], ['82', 'client']]) {
    const r = await registerPublic(prefix + suffix, 'Remise directe', role);
    expect(r.status).toBe(201);
    users.push(r.body.user.id);
    const actor = { id: r.body.user.id, headers: authHeader(r.body.accessToken) };
    if (role === 'driver') driver = actor;
    else client = actor;
  }
  await prisma.user.update({ where: { id: driver.id }, data: { isVerified: true } });
  await prisma.vehicle.create({ data: { driverId: driver.id, plateNumber: 'COL-' + suffix, model: 'Tata', type: 'bus', capacity: 50 } });
  for (const name of ['Dakar', 'Diamniadio', 'Thiès', 'Kaolack']) {
    zones.push(await prisma.zone.create({ data: { name: name + suffix, latitude: 14.7, longitude: -17.4 } }));
  }
  line = await prisma.transitLine.create({ data: { operator: 'aftu', number: suffix, direction: 'aller',
    name: 'Essai', origin: 'Dakar', destination: 'Kaolack',
    stops: { create: zones.map((z, i) => ({ zoneId: z.id, label: z.name, order: i * 5 + 1 })) } } });
});
afterAll(async () => {
  if (driver) await prisma.advertisement.deleteMany({ where: { driverId: driver.id } });
  if (line) await prisma.transitLine.delete({ where: { id: line.id } });
  await prisma.parcelEvent.deleteMany({ where: { userId: { in: users } } });
  await prisma.parcel.deleteMany({ where: { createdBy: { in: users } } });
  await prisma.zone.deleteMany({ where: { id: { in: zones.map(z => z.id) } } });
  await prisma.vehicle.deleteMany({ where: { driverId: { in: users } } });
  await cleanupUsers(users);
  await prisma.$disconnect();
});

async function journey(official) {
  const ad = await prisma.advertisement.create({ data: { driverId: driver.id, availableWeight: 5,
    transitLineId: official ? line.id : null, departureAt: new Date(Date.now() - 3600000),
    metadata: { itinerary: { serviceType: official ? 'shuttle' : 'trip', stops: zones.map((z, i) => ({
      name: z.name, zoneId: z.id, scheduledAt: new Date(Date.now() + (i - 1.5) * 1800000).toISOString()
    })) } } } });
  return '/api/v1/advertisements/' + ad.id;
}
const send = (path, data, actor = driver) => request(app).post(path).set(actor.headers).send(data);
const change = (path, index, action = 'open', actor = driver) =>
  send(path + '/pickup-window', { zoneId: zones[index].id, action }, actor);
const express = (from, to, weight) => ({ requestId: randomUUID(), price: 1500, newParcel: {
  receiverName: 'Client test', receiverPhone: '770000001', paymentChannel: 'platform',
  description: 'Livres', departureZoneId: zones[from].id, arrivalZoneId: zones[to].id, weight
} });

test.each([false, true])('remise spontanée et manifeste, ligne officielle %p', async official => {
  const path = await journey(official);
  const offer = body => send(path + '/offers', body, client);
  const body = express(1, 3, 3);
  const before = await prisma.parcel.count({ where: { senderId: client.id } });
  expect((await offer(body)).status).toBe(409);
  expect((await change(path, 1, 'open', client)).status).toBe(403);
  expect((await change(path, 1)).status).toBe(200);
  expect((await change(path, 0)).status).toBe(409);
  expect((await change(path, 3)).status).toBe(422);
  if (official) expect((await offer({ ...body, boardingStopOrder: 1, dropOffStopOrder: 16 })).status).toBe(422);
  const created = await offer(body);
  expect(created.status).toBe(201);
  expect((await offer(body)).body.offer.id).toBe(created.body.offer.id);
  expect(await prisma.parcel.count({ where: { senderId: client.id } })).toBe(before + 1);
  const accept = await send(path + '/offers/' + created.body.offer.id + '/accept', {});
  expect(accept.status).toBe(200);
  expect(accept.body.parcel.status).toBe('confirmed');
  const detail = (await request(app).get(path)).body.advertisement;
  expect(detail.pickupPlan.legs.map(l => l.remainingKg)).toEqual([5, 2, 2]);
  expect((await offer(express(2, 3, 3))).status).toBe(409);
  const manifest = (await request(app).get(path + '/manifest').set(driver.headers)).body;
  expect(manifest.stops[1].picked).toHaveLength(1);
  expect(manifest.stops[3].dropOffs).toHaveLength(1);
  const proofPath = path + '/offers/' + created.body.offer.id + '/pickup-pin';
  const pickupPath = '/api/v1/driver/parcels/' + accept.body.parcel.id;
  const step = (name, pickupPin) => request(app).put(pickupPath + '/' + name).set(driver.headers).send({ pickupPin });
  expect((await send(proofPath, {})).status).toBe(403);
  expect((await step('pickup')).status).toBe(409);
  expect((await step('transit')).status).toBe(409);
  const issued = await send(proofPath, {}, client);
  expect(issued.status).toBe(200);
  expect(issued.body.pin).toMatch(/^\d{6}$/);
  expect((await step('pickup', '000000')).status).toBe(409);
  const results = await Promise.all([step('pickup', issued.body.pin),step('pickup', issued.body.pin)]);
  expect(results.map(r=>r.status).sort()).toEqual([200,409]);
  expect((await send(proofPath, {}, client)).status).toBe(409);
  const pending = await offer(express(1, 2, 1));
  expect(pending.status).toBe(201);
  expect((await change(path, 1, 'close')).status).toBe(200);
  expect((await send(path + '/offers/' + pending.body.offer.id + '/accept', {})).status).toBe(409);
  expect((await offer(express(1, 2, 1))).status).toBe(409);
  expect((await change(path, 1)).status).toBe(409);
  expect((await change(path, 2)).status).toBe(200);
});
test('le créneau réel remplace l’horaire et conserve les centièmes de kg', () => {
  const stops = zones.map(z => ({ zoneId: z.id, scheduledAt: '2027-01-01T00:00:00Z' }));
  const ad = { availableWeight: 0.3, metadata: { itinerary: { stops }, pickupWindow: {
    zoneId: zones[1].id, openUntil: '2026-12-27T14:10:00Z' } } };
  expect(pickupDeadline(ad, 0)).toBe(0);
  expect(pickupDeadline(ad, 1)).toBe(Date.parse('2026-12-27T14:10:00Z'));
  expect(legCapacity(ad, [{ parcel: express(1, 3, 0.1).newParcel }])).toEqual([0.3, 0.2, 0.2]);
});

test('la ligne d’un opérateur (ordre 1, 6, 11…) donne un départ publiable', async () => {
  const draft = await request(app).get('/api/v1/transit/lines/' + line.id + '/draft').set(driver.headers);
  expect(draft.status).toBe(200);
  // Le premier départ est à 0 et chaque arrêt suit le précédent.
  const offsets = draft.body.itinerary.stops.map(s => s.offsetMinutes);
  expect(offsets[0]).toBe(0);
  expect(offsets.every((minutes, i) => i === 0 || minutes > offsets[i - 1])).toBe(true);
  const { success, message, ...body } = draft.body;
  const published = await send('/api/v1/advertisements', { ...body, availableWeight: 5, proposedPrice: 500,
    departureAt: new Date(Date.now() + 3600000).toISOString() });
  expect(published.status).toBe(201);
});

test('un seul code de remise, même demandé plusieurs fois au même instant', async () => {
  const parcel = await prisma.parcel.create({ data: { trackingNumber: 'COD-' + suffix, senderId: client.id, createdBy: client.id,
    senderName: 'A', senderPhone: '770000001', receiverName: 'B', receiverPhone: '770000002', description: 'Livres',
    weight: 1, status: 'arrived', assignedDriverId: driver.id } });
  const url = '/api/v1/client/parcels/' + parcel.id + '/delivery-code';
  const [out, ...codes] = await Promise.all([
    request(app).put('/api/v1/driver/parcels/' + parcel.id + '/out-for-delivery').set(driver.headers).send({}),
    ...[1, 2, 3].map(() => request(app).get(url).set(client.headers))
  ]);
  expect(out.status).toBe(200);
  await new Promise(resolve => setTimeout(resolve, 200));
  const rows = await prisma.otpCode.findMany({ where: { type: 'delivery:' + parcel.id } });
  expect(rows).toHaveLength(1);
  expect(new Set(codes.map(c => c.body.code))).toEqual(new Set([rows[0].codeHash]));
  // Le code prouve la présence du destinataire : le chauffeur ne doit pas pouvoir le lire.
  for (const role of ['driver', 'client']) {
    const seen = await request(app).get('/api/v1/' + role + '/parcels/' + parcel.id + '/delivery-code').set(driver.headers);
    expect(seen.status).toBeGreaterThanOrEqual(403);
    expect(JSON.stringify(seen.body)).not.toContain(rows[0].codeHash);
  }
  const mission = await request(app).get('/api/v1/driver/parcels/' + parcel.id).set(driver.headers);
  expect(JSON.stringify(mission.body)).not.toMatch(new RegExp('"' + rows[0].codeHash + '"'));
  // Un colis déjà parti avec deux codes reste livrable avec chacun, une seule fois.
  await prisma.otpCode.create({ data: { type: 'delivery:' + parcel.id, codeHash: 'ancien', expiresAt: new Date(Date.now() + 60000) } });
  const deliver = otp => request(app).put('/api/v1/driver/parcels/' + parcel.id + '/deliver').set(driver.headers).send({ otp });
  expect((await deliver('0')).status).toBe(422);
  expect((await deliver('ancien')).status).toBe(200);
  expect((await deliver(rows[0].codeHash)).status).toBe(422);
  await prisma.otpCode.deleteMany({ where: { type: 'delivery:' + parcel.id } });
});
