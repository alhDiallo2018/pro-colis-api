import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { advance, shortName, tickDispatch } from '../src/modules/dispatch/dispatch.service.js';
import { invalidateLimitsCache } from '../src/utils/limits-config.js';
import { invalidateTimingsCache } from '../src/utils/timings-config.js';
import { authHeader, cleanupUsers, registerPublic } from './helpers.js';

// Parcours HTTP réel. Zone volontairement loin de toute donnée de démonstration.
describe('demande groupée : le premier chauffeur qui accepte', () => {
  const suffix = Date.now().toString().slice(-7);
  const LAT = -20.5, LNG = -30.5;
  const drivers = [];
  const settings = { 'timings.dispatchResponseSec': 20, 'limits.dispatchBatchSize': 2, 'limits.dispatchRadiusKm': 3 };
  let client, other, zone, target, previous;

  const as = account => ({ ...authHeader(account.token) });
  const url = (id, end = '') => `/api/v1/client/parcels/${id}/dispatch${end}`;
  const account = async (prefix, name, role) => {
    const r = await registerPublic(`${prefix}${suffix}`, name, role);
    expect(r.status).toBe(201);
    return { id: r.body.user.id, token: r.body.accessToken, phone: r.body.user.phone };
  };
  const parcel = async (price = 1500) => {
    const r = await request(app).post('/api/v1/client/parcels/create').set(as(client)).send({
      receiverName: 'Fatou Sow', receiverPhone: '+221770001234', description: 'Appelez le 77 999 88 77', weight: 5,
      departureZoneId: zone.id, arrivalZoneId: target.id, proposedPrice: price, price
    });
    expect(r.status).toBe(201);
    return r.body.parcel.id;
  };
  const start = (id, body = { vehicleType: 'motorcycle' }) => request(app).post(url(id)).set(as(client)).send(body);
  const read = id => request(app).get(url(id)).set(as(client));
  const offers = async d => (await request(app).get('/api/v1/driver/dispatch-offers').set(as(d))).body.offers;
  const respond = (d, offerId, body) => request(app).post(`/api/v1/driver/dispatch-offers/${offerId}/respond`).set(as(d)).send(body);
  const expire = id => prisma.parcelDispatch.findUnique({ where: { parcelId: id } }).then(async d => {
    const past = new Date(Date.now() - 1000);
    await prisma.parcelDispatchOffer.updateMany({ where: { dispatchId: d.id }, data: { expiresAt: past } });
    await prisma.parcelDispatch.update({ where: { id: d.id }, data: { expiresAt: past } });
    return d.id;
  });

  beforeAll(async () => {
    previous = await prisma.systemConfig.findMany({ where: { key: { in: Object.keys(settings) } } });
    for (const [key, value] of Object.entries(settings)) await prisma.systemConfig.upsert({ where: { key }, update: { value }, create: { key, value } });
    invalidateTimingsCache(); invalidateLimitsCache();
    client = await account('71', 'Awa Client', 'client');
    other = await account('72', 'Autre Client', 'client');
    zone = await prisma.zone.create({ data: { name: `Retrait ${suffix}`, latitude: LAT, longitude: LNG, radiusKm: 1 } });
    target = await prisma.zone.create({ data: { name: `Arrivée ${suffix}`, latitude: LAT + 0.05, longitude: LNG, radiusKm: 1 } });
    // Du plus proche au plus éloigné : 1,1 / 2,2 / 5,6 / 1,7 km (le dernier en camion).
    for (const [i, offset] of [0.01, 0.02, 0.05, 0.015].entries()) {
      const d = await account(`73${i}`, `Chauffeur Numero${i}`, 'driver');
      await prisma.user.update({ where: { id: d.id }, data: { driverStatus: 'available', isVerified: true } });
      await prisma.vehicle.create({ data: { driverId: d.id, type: i === 3 ? 'truck' : 'motorcycle', model: 'Test', plateNumber: `D${i}${suffix}`, capacity: 50 } });
      await prisma.driverDiscoveryPosition.create({ data: { driverId: d.id, latitude: LAT + offset, longitude: LNG } });
      drivers.push(d);
    }
  });
  afterEach(async () => {
    const mine = { parcel: { senderId: client.id } };
    await prisma.parcelDispatch.updateMany({ where: { ...mine, status: 'searching' }, data: { status: 'cancelled' } });
  });
  afterAll(async () => {
    const ids = [client, other, ...drivers].filter(Boolean).map(a => a.id);
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.parcel.deleteMany({ where: { senderId: { in: ids } } });
    await prisma.vehicle.deleteMany({ where: { driverId: { in: ids } } });
    await prisma.zone.deleteMany({ where: { id: { in: [zone?.id, target?.id].filter(Boolean) } } });
    await prisma.systemConfig.deleteMany({ where: { key: { in: Object.keys(settings) } } });
    for (const row of previous ?? []) await prisma.systemConfig.create({ data: { key: row.key, value: row.value } });
    invalidateTimingsCache(); invalidateLimitsCache();
    await cleanupUsers(ids);
    await prisma.$disconnect();
  });

  test('recherche facultative uniquement pour le propriétaire avant le lancement', async () => {
    const id = await parcel();
    const result = await request(app).get(url(id)).query({optional:true}).set(as(client)).expect(200);
    expect(result.body.dispatch).toBeNull();
    await request(app).get(url(id)).set(as(client)).expect(404);
    await request(app).get(url(id)).query({optional:true}).set(as(other)).expect(404);
  });

  test('les plus proches du bon véhicule, avec le délai de l’administration', async () => {
    const id = await parcel();
    const { status, body } = await start(id);
    expect(status).toBe(200);
    expect(body.dispatch).toMatchObject({ status: 'searching', round: 1, price: 1500, responseMs: 20_000 });
    expect(body.dispatch.remainingMs).toBeGreaterThan(15_000);
    expect(body.dispatch.remainingMs).toBeLessThanOrEqual(20_000);
    expect(body.dispatch.offers.map(o => o.name)).toEqual(['Chauffeur N.', 'Chauffeur N.']);
    expect(await offers(drivers[0])).toHaveLength(1);
    expect(await offers(drivers[1])).toHaveLength(1);
    expect(await offers(drivers[2])).toHaveLength(0);
    expect(await offers(drivers[3])).toHaveLength(0);
    expect((await read(id)).body.dispatch.offers.every(o => o.seen)).toBe(true);
  });

  test('aucun numéro ni nom complet avant l’accord', async () => {
    const id = await parcel();
    const seenByClient = JSON.stringify((await start(id)).body);
    const [offer] = await offers(drivers[0]);
    const seenByDriver = JSON.stringify(offer);
    const notes = JSON.stringify(await prisma.notification.findMany({ where: { userId: drivers[0].id, type: 'dispatch_offer' } }));
    for (const text of [seenByDriver, notes]) for (const secret of ['770001234', '77 999', client.phone.slice(-9), 'Fatou', 'Awa', id]) expect(text).not.toContain(secret);
    for (const secret of [drivers[0].phone.slice(-9), drivers[0].id, 'Numero0']) expect(seenByClient).not.toContain(secret);
    expect((await request(app).get(`/api/v1/parcels/${id}`).set(as(drivers[0]))).status).toBeGreaterThanOrEqual(400);
  });

  test('le chauffeur voit les photos, pas la voix ni la vidéo ni le texte', async () => {
    const id = await parcel();
    await prisma.parcelMedia.createMany({ data: ['photo', 'audio', 'video'].map(mediaType => ({ parcelId: id, mediaType, url: `/uploads/${mediaType}-${suffix}` })) });
    await start(id);
    const seen = await offers(drivers[0]);
    expect(seen[0].photos).toEqual([`/uploads/photo-${suffix}`]);
    expect(JSON.stringify(seen)).not.toMatch(/uploads\/(audio|video)|999 88/);
  });

  test('deux acceptations simultanées : une seule passe', async () => {
    const id = await parcel();
    await start(id);
    const [[a], [b]] = [await offers(drivers[0]), await offers(drivers[1])];
    const results = await Promise.all([respond(drivers[0], a.id, { action: 'accept', price: 1500 }), respond(drivers[1], b.id, { action: 'accept', price: 1500 })]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    const winner = results[0].status === 200 ? 0 : 1;
    expect(results[winner].body.parcelId).toBe(id);
    const saved = await prisma.parcel.findUnique({ where: { id } });
    expect(saved).toMatchObject({ status: 'confirmed', assignedDriverId: drivers[winner].id });
    expect(Number(saved.negotiatedPrice)).toBe(1500);
    const { dispatch } = (await read(id)).body;
    expect(dispatch).toMatchObject({ status: 'accepted', driver: { id: drivers[winner].id, name: `Chauffeur Numero${winner}` } });
    expect(dispatch.driver.etaMinutes).toBeGreaterThan(0);
    // Réponse rejouée après une coupure : même résultat.
    expect((await respond(drivers[winner], [a, b][winner].id, { action: 'accept' })).status).toBe(200);
    expect(await offers(drivers[1 - winner])).toHaveLength(0);
  });

  test('sans réponse, la recherche s’élargit seule puis s’arrête', async () => {
    const id = await parcel();
    await start(id);
    const [late] = await offers(drivers[0]);
    await expire(id);
    expect((await respond(drivers[0], late.id, { action: 'accept' })).status).toBe(409);
    await tickDispatch();
    const wider = (await read(id)).body.dispatch;
    expect(wider.round).toBe(2);
    expect(await offers(drivers[2])).toHaveLength(1);
    expect(await offers(drivers[0])).toHaveLength(0);
    await expire(id);
    expect((await read(id)).body.dispatch.status).toBe('expired');
    const active = await request(app).get('/api/v1/client/dispatch/active').set(as(client));
    expect(active.body.active).toEqual({ parcelId: id, status: 'expired' });
    // Relance avec un prix plus haut : les plus proches sont redemandés.
    const again = (await start(id, { vehicleType: 'motorcycle', price: 2000 })).body.dispatch;
    expect(again).toMatchObject({ status: 'searching', round: 1, price: 2000 });
    expect((await offers(drivers[0]))[0].price).toBe(2000);
  });

  test('refus de tous : on passe à la suite sans attendre', async () => {
    const id = await parcel();
    await start(id);
    for (const d of drivers.slice(0, 2)) expect((await respond(d, (await offers(d))[0].id, { action: 'decline' })).status).toBe(200);
    expect((await read(id)).body.dispatch.round).toBe(2);
  });

  test('prix proposé par un chauffeur puis accepté par le client', async () => {
    const id = await parcel();
    await start(id);
    const [offer] = await offers(drivers[0]);
    expect((await respond(drivers[0], offer.id, { action: 'counter' })).status).toBe(422);
    expect((await respond(drivers[0], offer.id, { action: 'counter', price: 2500 })).status).toBe(200);
    const seen = (await read(id)).body.dispatch.offers.find(o => o.status === 'countered');
    expect(seen.counterPrice).toBe(2500);
    expect((await request(app).post(url(id, `/offers/${seen.id}/accept`)).set(as(other))).status).toBe(404);
    const done = await request(app).post(url(id, `/offers/${seen.id}/accept`)).set(as(client));
    expect(done.body.dispatch).toMatchObject({ status: 'accepted', price: 2500 });
    const accepted = await prisma.notification.findFirst({ where: {
      userId: drivers[0].id, type: 'dispatch_accepted', parcelId: id,
    } });
    expect(accepted.data.url).toBe('/driver/missions');
    expect((await prisma.parcel.findUnique({ where: { id } })).assignedDriverId).toBe(drivers[0].id);
  });

  test('pendant la recherche le prix monte, il ne baisse pas', async () => {
    const id = await parcel();
    await start(id);
    const [offer] = await offers(drivers[0]);
    expect((await start(id, { price: 1000 })).status).toBe(409);
    expect((await start(id, { price: 1800 })).body.dispatch).toMatchObject({ price: 1800, round: 1 });
    // Le chauffeur accepte ce qu'il a lu (1 500) : il obtient le prix augmenté.
    expect((await respond(drivers[0], offer.id, { action: 'accept', price: 1500 })).status).toBe(200);
    const accepted = await prisma.notification.findFirst({ where: {
      userId: client.id, type: 'dispatch_accepted', parcelId: id,
    } });
    expect(accepted.data.url).toBe('/client/colis/' + id);
    expect(Number((await prisma.parcel.findUnique({ where: { id } })).totalAmount)).toBe(1800);
  });

  test('arrêt et annonce libre', async () => {
    const id = await parcel();
    await start(id);
    const [offer] = await offers(drivers[0]);
    expect((await request(app).post(url(id, '/stop')).set(as(client))).body.dispatch.status).toBe('cancelled');
    expect((await respond(drivers[0], offer.id, { action: 'accept' })).status).toBe(409);
    expect((await request(app).post(url(id, '/publish')).set(as(client))).status).toBe(200);
    expect(await prisma.parcel.findUnique({ where: { id } })).toMatchObject({ status: 'free', isFreeForBidding: true });
    expect((await start(id)).status).toBe(409);
  });

  test('un chauffeur n’est sollicité que pour une demande à la fois', async () => {
    const [first, second] = [await parcel(), await parcel()];
    await start(first);
    const { dispatch } = (await start(second)).body;
    expect(dispatch.round).toBe(2);
    expect(await offers(drivers[0])).toHaveLength(1);
    expect(await offers(drivers[2])).toHaveLength(1);
  });

  test('accès réservé au client du colis et aux chauffeurs sollicités', async () => {
    const id = await parcel();
    await start(id);
    const [offer] = await offers(drivers[0]);
    expect((await request(app).get(url(id)).set(as(other))).status).toBe(404);
    expect((await request(app).get(url(id)).set(as(drivers[0]))).status).toBe(403);
    expect((await respond(drivers[2], offer.id, { action: 'accept' })).status).toBe(404);
    expect((await request(app).get(url(id))).status).toBe(401);
  });

  test('colis annulé ailleurs : la recherche se ferme', async () => {
    const id = await parcel();
    await start(id);
    await prisma.parcel.update({ where: { id }, data: { status: 'cancelled' } });
    expect(await offers(drivers[0])).toHaveLength(0);
    const dispatchId = await expire(id);
    expect((await advance(dispatchId)).status).toBe('cancelled');
  });

  test('nom court', () => {
    expect(shortName('Modou Diop')).toBe('Modou D.');
    expect(shortName('Modou')).toBe('Modou');
    expect(shortName('')).toBe('Chauffeur');
  });
});
