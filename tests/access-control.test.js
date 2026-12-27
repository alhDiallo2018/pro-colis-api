import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { registerPublic, authHeader, cleanupUsers } from './helpers.js';

const suffix = Date.now().toString().slice(-7), users = [];
let client, other, driver, rival;
const parcels = [];
beforeAll(async () => {
  const people = [];
  for (const [prefix, role] of [['71', 'client'], ['72', 'client'], ['73', 'driver'], ['74', 'driver']]) {
    const r = await registerPublic(prefix + suffix, 'Accès ' + prefix, role);
    expect(r.status).toBe(201);
    users.push(r.body.user.id);
    people.push({ id: r.body.user.id, phone: prefix + suffix, headers: authHeader(r.body.accessToken) });
  }
  [client, other, driver, rival] = people;
  await prisma.user.updateMany({ where: { id: { in: [driver.id, rival.id] } }, data: { isVerified: true } });
});
afterAll(async () => {
  await prisma.otpCode.deleteMany({ where: { type: { in: parcels.map(id => 'delivery:' + id) } } });
  await prisma.parcelEvent.deleteMany({ where: { parcelId: { in: parcels } } });
  await prisma.parcel.deleteMany({ where: { id: { in: parcels } } });
  await prisma.address.deleteMany({ where: { userId: { in: users } } });
  await cleanupUsers(users);
  await prisma.$disconnect();
});
const call = (method, path, actor, body) => {
  const r = request(app)[method]('/api/v1' + path);
  return (actor ? r.set(actor.headers) : r).send(body);
};
async function offered(...bidders) {
  const parcel = await prisma.parcel.create({ data: { trackingNumber: `ACC-${suffix}-${parcels.length}`, senderId: client.id, createdBy: client.id,
    senderName: 'A', senderPhone: '770000001', receiverName: 'B', receiverPhone: '770000002', description: 'Livres', weight: 1, status: 'free', isFreeForBidding: true } });
  parcels.push(parcel.id);
  const bids = [];
  for (const d of bidders) {
    const r = await call('post', '/driver/bids', d, { parcelId: parcel.id, price: 2000, message: 'Appelez le 770000003' });
    expect(r.status).toBe(201);
    bids.push(r.body.bid.id);
  }
  return { id: parcel.id, tracking: parcel.trackingNumber, bids };
}

test('personne ne modifie l’adresse d’un autre, ni ne la donne à un autre', async () => {
  const made = await call('post', '/addresses', client, { address: 'Rue 10', city: 'Dakar', userId: other.id });
  expect(made.status).toBe(201);
  const id = made.body.address.id;
  expect(made.body.address.userId).toBe(client.id);
  expect((await call('put', '/addresses/' + id, other, { address: 'Piratée' })).status).toBe(404);
  // L'app renvoie l'adresse entière : les champs réservés sont ignorés.
  const saved = await call('put', '/addresses/' + id, client, { ...made.body.address, address: 'Rue 11', userId: other.id });
  expect(saved.status).toBe(200);
  expect(await prisma.address.findUnique({ where: { id } })).toMatchObject({ address: 'Rue 11', userId: client.id });
});

test('deux acceptations simultanées : un seul chauffeur', async () => {
  const p = await offered(driver, rival);
  const results = await Promise.all([
    call('post', `/client/parcels/${p.id}/bids/${p.bids[0]}/accept`, client, {}),
    call('post', `/client/bids/${p.bids[1]}/accept`, client, {})
  ]);
  expect(results.map(r => r.status).sort()).toEqual([200, 409]);
  expect(await prisma.bid.count({ where: { parcelId: p.id, status: 'accepted' } })).toBe(1);
});

test.each(['cancelled', 'in_transit', 'delivered'])('une offre ancienne ne ranime pas un colis %s', async status => {
  const p = await offered(driver);
  await prisma.parcel.update({ where: { id: p.id }, data: { status } });
  for (const path of [`/client/parcels/${p.id}/bids/${p.bids[0]}/accept`, `/client/bids/${p.bids[0]}/accept`]) {
    expect((await call('post', path, client, {})).status).toBe(409);
  }
  expect((await prisma.parcel.findUnique({ where: { id: p.id } })).status).toBe(status);
});

test('un client ne refuse pas l’offre reçue par un autre', async () => {
  const p = await offered(driver);
  const mine = await prisma.parcel.create({ data: { trackingNumber: `ACC-${suffix}-X`, senderId: other.id, createdBy: other.id,
    senderName: 'A', senderPhone: '1', receiverName: 'B', receiverPhone: '2', description: 'x', weight: 1, status: 'free' } });
  parcels.push(mine.id);
  expect((await call('post', `/client/parcels/${mine.id}/bids/${p.bids[0]}/reject`, other, {})).status).toBe(404);
  expect((await prisma.bid.findUnique({ where: { id: p.bids[0] } })).status).toBe('pending');
});

test('prix absurdes refusés', async () => {
  const p = await offered();
  for (const price of ['abc', -5, 0, 1e12]) {
    expect((await call('post', '/driver/bids', driver, { parcelId: p.id, price })).status).toBe(422);
  }
});

test('texte des offres et détails internes réservés aux parties', async () => {
  const p = await offered(driver);
  await prisma.parcelEvent.create({ data: { parcelId: p.id, status: 'free', description: 'Publié', userId: client.id, photoUrl: '/uploads/preuve.jpg', metadata: { notes: 'secret' } } });
  const bids = async actor => JSON.stringify((await call('get', `/public/parcels/${p.id}/bids`, actor)).body);
  for (const actor of [null, other, rival]) expect(await bids(actor)).not.toContain('770000003');
  for (const actor of [client, driver]) expect(await bids(actor)).toContain('770000003');
  for (const path of [`/public/parcels/${p.id}/events`, `/public/parcels/track/${p.tracking}`]) {
    const seen = await call('get', path);
    expect(seen.status).toBe(200);
    expect(JSON.stringify(seen.body.events)).not.toMatch(/preuve|secret|userId/);
  }
});

test('le code de remise ne se devine pas : remplacé après 15 erreurs', async () => {
  const p = await offered();
  await prisma.parcel.update({ where: { id: p.id }, data: { status: 'out_for_delivery', assignedDriverId: driver.id } });
  const before = (await call('get', `/client/parcels/${p.id}/delivery-code`, client)).body.code;
  const deliver = otp => call('put', `/driver/parcels/${p.id}/deliver`, driver, { otp });
  for (let i = 0; i < 14; i++) expect((await deliver('x')).status).toBe(422);
  expect((await deliver('x')).status).toBe(409);
  expect((await deliver(before + '-')).status).toBe(422);
  const rows = await prisma.otpCode.findMany({ where: { type: 'delivery:' + p.id } });
  expect(rows.filter(r => !r.isUsed)).toHaveLength(1);
  expect(rows.filter(r => r.isUsed).map(r => r.codeHash)).toEqual([before]);
});

test('le fil de négociation d’un voyage est complet et réservé aux parties', async () => {
  const ad = await prisma.advertisement.create({ data: { driverId: driver.id, departureCity: 'Dakar', arrivalCity: 'Thiès', availableWeight: 5 } });
  const path = `/advertisements/${ad.id}/offers`;
  const offer = (await call('post', path, client, { price: 1000, message: 'Bonjour' })).body.offer.id;
  expect((await call('post', `${path}/${offer}/negotiate`, driver, { price: 1500 })).status).toBe(200);
  expect((await call('post', `${path}/${offer}/negotiate`, client, { price: 1200, message: 'Dernier prix' })).status).toBe(200);
  const seen = await call('get', `${path}/${offer}/negotiations`, driver);
  expect(seen.body.negotiations.map(n => [n.fromUserRole, n.price, n.message])).toEqual(
    [['client', 1000, 'Bonjour'], ['driver', 1500, null], ['client', 1200, 'Dernier prix']]);
  expect((await call('get', `${path}/${offer}/negotiations`, other)).status).toBe(404);
  await prisma.advertisement.delete({ where: { id: ad.id } });
});

test('un chauffeur ne change pas lui-même de garage', async () => {
  expect((await call('put', '/driver/profile', driver, { garageId: '00000000-0000-4000-8000-000000000001' })).status).toBe(403);
  expect((await call('put', '/driver/profile', driver, { city: 'Thiès' })).status).toBe(200);
});

test('l’ancien écran de configuration refuse les clés secrètes et trace le reste', async () => {
  await prisma.user.update({ where: { id: rival.id }, data: { role: 'support' } });
  const save = body => call('put', '/super-admin/config', rival, body);
  expect((await save({ 'paydunya.masterKey': 'x' })).status).toBe(422);
  const key = `limits.essai${suffix}`;
  expect((await save({ [key]: 3 })).status).toBe(200);
  expect((await prisma.auditLog.findFirst({ where: { actorId: rival.id, action: 'systemConfig.update' } })).afterData).toEqual({ keys: [key] });
  await prisma.systemConfig.delete({ where: { key } });
});

test('un opérateur de navette enregistre son profil', async () => {
  await prisma.user.update({ where: { id: other.id }, data: { role: 'shuttle_operator' } });
  expect((await call('put', '/client/profile', other, { city: 'Dakar' })).status).toBe(200);
  await prisma.user.update({ where: { id: other.id }, data: { role: 'client' } });
});

test('le PIN d’un compte ne se devine pas depuis plusieurs réseaux', async () => {
  const login = (pin, ip) => request(app).post('/api/v1/auth/login').set('X-Forwarded-For', ip).send({ identifier: other.phone, pin });
  for (let i = 0; i < 10; i++) expect((await login('000000', '10.0.0.' + i)).status).toBe(401);
  expect((await login('000000', '10.0.1.1')).status).toBe(429);
  // Les autres comptes ne sont pas bloqués.
  expect((await request(app).post('/api/v1/auth/login').send({ identifier: client.phone, pin: '000000' })).status).toBe(401);
});
