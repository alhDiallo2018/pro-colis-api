import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { authHeader, cleanupUsers, registerStaff } from './helpers.js';

describe('Périmètres du tableau des colis', () => {
  const tag = String(Date.now()).slice(-7);
  const ids = [];
  const garages = [];
  const actors = {};
  const root = '/api/v1/';
  let local, remote, client, parcel;
  const call = (role, path = '', method = 'get') => request(app)[method](root +
    (role === 'admin' || role === 'other' ? 'garage-admin' : 'super-admin') + '/parcels' + path)
    .set(authHeader(actors[role].accessToken));
  const create = extra => call('admin', '/create', 'post').send({
    senderId: client, receiverName: 'Réception ' + tag, receiverPhone: '770000000', weight: 3,
    description: 'Carton', price: 4500, arrivalGarageId: remote, paymentChannel: 'platform', ...extra
  });

  beforeAll(async () => {
    for (const name of ['A', 'B']) {
      const garage = await prisma.garage.create({ data: { name: name + tag, city: 'Dakar', region: 'Dakar' } });
      garages.push(garage.id);
    }
    [local, remote] = garages;
    for (const name of ['admin', 'other', 'client', 'driver', 'outside', 'support', 'support_technique', 'support_commercial', 'super_admin']) {
      const role = name === 'outside' ? 'driver' : name === 'other' ? 'admin' : name;
      const actor = await registerStaff('7' + ids.length + tag, 'Compte ' + name, role);
      actors[name] = actor;
      ids.push(actor.userId);
      if (ids.length <= 5) await prisma.user.update({ where: { id: actor.userId }, data: {
        garageId: ['other', 'outside'].includes(name) ? remote : local
      } });
    }
    client = actors.client.userId;
    parcel = await prisma.parcel.create({ data: {
      trackingNumber: 'HORS-' + tag, senderId: client, senderName: 'Hors ' + tag, senderPhone: '770000001',
      receiverName: 'Autre', receiverPhone: '770000002', description: 'Autre', weight: 2, departureGarageId: remote
    } });
  }, 60000);

  afterAll(async () => {
    await prisma.parcel.deleteMany({ where: { senderId: client } });
    await cleanupUsers(ids);
    await prisma.garage.deleteMany({ where: { id: { in: garages } } });
    await prisma.$disconnect();
  });

  it('applique le même périmètre à la recherche, au détail, au statut et à la modification', async () => {
    const list = await call('admin', '?q=HORS-' + tag + '&summary=1').expect(200);
    expect(list.body.counts.all).toBe(0);
    const search = await request(app).get(root + 'search/parcels?q=HORS-' + tag).set(authHeader(actors.admin.accessToken)).expect(200);
    expect(search.body.parcels).toHaveLength(0);
    await call('admin', '/' + parcel.id).expect(404);
    await call('admin', '/' + parcel.id + '/cancel/quote').expect(404);
    await call('other', '/' + parcel.id + '/cancel/quote').expect(200);
    await call('admin', '/' + parcel.id, 'put').send({ receiverName: 'Non' }).expect(404);
    await call('admin', '/' + parcel.id + '/status', 'put').send({ status: 'cancelled' }).expect(404);
    await create({ departureGarageId: remote }).expect(403);
    await call('other', '/' + parcel.id).expect(200);
  });

  it('permet de créer pour le client local, modifier, paginer et affecter uniquement dans le garage', async () => {
    const row = (await create({ senderName: 'Usurpation', totalAmount: 1 }).expect(201)).body.parcel;
    expect(row).toMatchObject({ senderId: client, departureGarageId: local, totalAmount: 4500, paymentMethod: 'paydunya' });
    expect(row.senderName).toBe('Compte client');
    const url = '/' + row.id;
    await call('other', url).expect(200);
    const data = (await call('admin', '?q=' + tag + '&summary=1&queue=unassigned&limit=1&paymentChannel=platform').expect(200)).body;
    expect(data.counts.unassigned).toBe(1);
    expect(data.pagination.total).toBe(1);
    expect(data.parcels[0].id).toBe(row.id);
    await call('admin', url, 'put').send({ departureGarageId: remote }).expect(422);
    await call('admin', url, 'put').send({ receiverName: 'Rectifié', updatedAt: row.updatedAt }).expect(200);
    await call('support', url, 'put').send({ receiverName: 'Conflit', updatedAt: row.updatedAt }).expect(409);
    const assign = key => call('admin', url + '/status', 'put').send({ status: 'confirmed', driverId: actors[key].userId });
    await assign('outside').expect(404);
    await assign('driver').expect(200);
    await assign('driver').expect(409);
    await call('support', url, 'put').send({ receiverName: 'Trop tard' }).expect(409);
    await call('admin', url + '/status', 'put').send({ status: 'delivered' }).expect(422);
  });

  it('filtre le garage sans élargir le périmètre et compte toutes les pages', async () => {
    const a = (await create({}).expect(201)).body.parcel;
    const b = (await create({}).expect(201)).body.parcel;
    const filter = '?garageId=' + local + '&limit=1&summary=1&queue=unassigned';
    const view = (await call('super_admin', filter).expect(200)).body;
    expect(view.parcels).toHaveLength(1);
    expect(view.counts.unassigned).toBe(2);
    expect(view.pagination.totalPages).toBe(2);
    expect((await call('admin', '?garageId=' + remote + '&q=HORS-' + tag).expect(200)).body.parcels).toHaveLength(0);
    await prisma.parcel.update({ where: { id: b.id }, data: { paymentStatus: 'processing' } });
    const filtered = (await call('admin', filter).expect(200)).body;
    expect(filtered.counts).toMatchObject({ unassigned: 1, review: 1 });
    expect(filtered.parcels[0].id).toBe(a.id);
    await call('admin', '/' + b.id + '/status', 'put').send({ status: 'confirmed', driverId: actors.driver.userId }).expect(409);
    await request(app).get(root + 'super-admin/payments/cash-declarations?parcelId=bad')
      .set(authHeader(actors.support.accessToken)).expect(422);
  });

  it.each(['support_technique', 'support_commercial'])('laisse %s consulter sans écrire', async role => {
    const url = '/' + parcel.id;
    await call(role, url).expect(200);
    await call(role, url, 'put').send({ receiverName: 'Non' }).expect(403);
    await call(role, url, 'delete').expect(403);
    await call(role, url + '/cancel/quote').expect(403);
    await call(role, '/create', 'post').send({}).expect(403);
  });

  it('le support général corrige et annule avec historique, sans modifier un compte staff', async () => {
    const url = '/' + parcel.id;
    await call('support', url, 'put').send({ receiverName: 'Client corrigé' }).expect(200);
    await request(app).put(root + 'super-admin/users/' + actors.admin.userId)
      .set(authHeader(actors.support.accessToken)).send({ garageId: remote }).expect(403);
    const quote = await call('support', url + '/cancel/quote').expect(200);
    expect(quote.body.allowed).toBe(true);
    expect((await call('support', url).expect(200)).body.parcel.status).not.toBe('cancelled');
    await call('support', url, 'delete').send({ reason: 'client_change_of_mind' }).expect(200);
    const record = (await call('super_admin', url).expect(200)).body.parcel;
    expect(record.status).toBe('cancelled');
    expect(record.events.length).toBeGreaterThan(0);
  });

  it('rattache un compte à un garage existant et protège les rôles', async () => {
    const url = root + 'super-admin/users/' + actors.other.userId;
    await request(app).put(url).set(authHeader(actors.super_admin.accessToken)).send({ garageId: client }).expect(422);
    await request(app).put(url).set(authHeader(actors.super_admin.accessToken)).send({ garageId: local }).expect(200);
    await call('other', '/' + parcel.id).expect(404);
    await request(app).patch(url + '/status').set(authHeader(actors.support.accessToken)).send({ status: 'suspended' }).expect(403);
    await request(app).delete(url).set(authHeader(actors.support.accessToken)).expect(403);
  });

  it('calcule le volume global, la répartition et les douze mois réels', async () => {
    const stats = async () => (await request(app).get(root + 'super-admin/stats')
      .set(authHeader(actors.support.accessToken)).expect(200)).body.stats;
    const before = await stats();
    await create({}).expect(201);
    const after = await stats();
    expect(after.totalParcels).toBe(before.totalParcels + 1);
    expect(after.monthly).toHaveLength(12);
    expect(after.monthly.at(-1).parcels).toBe(before.monthly.at(-1).parcels + 1);
    expect(Object.values(after.parcelsByStatus).reduce((sum, value) => sum + value, 0)).toBe(after.totalParcels);
  });

  it('refuse un compte de garage sans affectation', async () => {
    await prisma.user.update({ where: { id: actors.other.userId }, data: { garageId: null } });
    await call('other').expect(403);
    await call('other', '/' + parcel.id).expect(403);
    await request(app).get(root + 'garage-admin/drivers').set(authHeader(actors.other.accessToken)).expect(403);
  });

  describe('Guichet des départs et retraits', () => {
    beforeEach(async () => {
      // Les scénarios de rattachement précédents modifient ce compte.
      await prisma.user.update({ where: { id: actors.other.userId }, data: { garageId: remote } });
    });

    const desk = (role, path, method = 'post') => request(app)[method](root + path)
      .set(authHeader(actors[role].accessToken));

    it('réserve les étapes au bon guichet et réclame une preuve de retrait unique', async () => {
      const row = (await create({}).expect(201)).body.parcel;
      const step = (role, action, otp) => desk(role, 'staff/parcels/' + row.id + '/point').send({ action, otp });
      expect(row.managedByPoint).toBe(false);
      expect((await call('admin', '/' + row.id)).body.parcel.pointAction).toBe('deposit');
      expect((await call('other', '/' + row.id)).body.parcel.pointAction).toBeNull();
      await step('support_technique', 'deposit').expect(403);
      await step('other', 'deposit').expect(403);
      await step('admin', 'dispatch').expect(409);
      const receipt = (await step('admin', 'deposit').expect(200)).body.parcel;
      expect(receipt).toMatchObject({ managedByPoint: true, pointAction: 'dispatch', status: 'picked_up', assignedDriverId: null });
      await step('admin', 'deposit').expect(409);
      await call('admin', '/' + row.id + '/status', 'put').send({ status: 'confirmed', driverId: actors.driver.userId }).expect(409);
      await step('other', 'dispatch').expect(403);
      await step('support', 'dispatch').expect(200);
      await step('admin', 'receive').expect(403);
      await step('other', 'receive').expect(200);
      await step('other', 'deliver', '0000').expect(409);
      const type = 'delivery:' + row.id;
      expect((await prisma.otpCode.findFirst({ where: { type } })).attempts).toBe(1);
      const { code } = (await desk('client', 'client/parcels/' + row.id + '/delivery-code', 'get').expect(200)).body;
      await step('admin', 'deliver', code).expect(403);
      const results = await Promise.all([step('other', 'deliver', code), step('super_admin', 'deliver', code)]);
      expect(results.map(r => r.status).sort()).toEqual([200, 409]);
      const delivered = (await call('admin', '/' + row.id).expect(200)).body.parcel;
      expect(delivered).toMatchObject({ status: 'delivered', managedByPoint: true, assignedDriverId: null });
      expect(await prisma.otpCode.count({ where: { type, isUsed: false } })).toBe(0);
      await prisma.otpCode.deleteMany({ where: { type } });
    });

    it('ne déduit jamais la garde du seul statut du colis', async () => {
      const row = (await create({}).expect(201)).body.parcel;
      await prisma.parcel.update({ where: { id: row.id }, data: { status: 'picked_up' } });
      await desk('support', 'staff/parcels/' + row.id + '/point').send({ action: 'dispatch' }).expect(409);
    });

    it('publie un départ pour le bon propriétaire et vérifie son véhicule et son garage', async () => {
      const driverId = actors.driver.userId;
      const outside = actors.outside.userId;
      const zones = [];
      try {
        await prisma.user.updateMany({ where: { id: { in: [driverId, outside] } }, data: { isVerified: true } });
        const vehicles = [];
        for (const [owner, type] of [[driverId, 'bus'], [outside, 'gp']]) {
          vehicles.push(await prisma.vehicle.create({ data: { driverId: owner, type, model: 'Test ' + type,
            plateNumber: 'PRO-' + type + tag, capacity: 15 } }));
        }
        for (const name of ['Dakar', 'Kaolack', 'Tamba']) {
          zones.push(await prisma.zone.create({ data: { name: name + tag, latitude: 14.7, longitude: -17.4 } }));
        }
        const payload = { driverId, vehicleId: vehicles[0].id, departureZoneId: zones[0].id, arrivalZoneId: zones[2].id,
          departureAt: new Date(Date.now() + 3600000).toISOString(), availableWeight: 12,
          itinerary: { serviceType: 'trip', lineNumber: '45', stops: zones.map((z, i) => ({ zoneId: z.id, offsetMinutes: i * 30 })) } };
        const choices = (await desk('admin', 'staff/departure-drivers', 'get').expect(200)).body.drivers;
        expect(choices.map(c => c.id)).toEqual([driverId]);
        await desk('support_commercial', 'staff/departure-drivers', 'get').expect(403);
        await desk('support_technique', 'advertisements').send(payload).expect(403);
        await desk('other', 'advertisements').send(payload).expect(404);
        await desk('admin', 'advertisements').send({ ...payload, vehicleId: vehicles[1].id }).expect(422);
        const ad = (await desk('admin', 'advertisements').send(payload).expect(201)).body.advertisement;
        expect(ad).toMatchObject({ driverId, departureGarageId: local, itinerary: { serviceType: 'shuttle' } });
        const gp = (await desk('support', 'advertisements').send({ ...payload, driverId: outside, vehicleId: vehicles[1].id }).expect(201)).body.advertisement;
        expect(gp).toMatchObject({ driverId: outside, itinerary: { serviceType: 'gp' } });
        const mine = (await desk('outside', 'advertisements/my', 'get').expect(200)).body.advertisements;
        expect(mine.map(a => a.id)).toContain(gp.id);
      } finally {
        await prisma.advertisement.deleteMany({ where: { driverId: { in: [driverId, outside] } } });
        await prisma.zone.deleteMany({ where: { id: { in: zones.map(z => z.id) } } });
        await prisma.vehicle.deleteMany({ where: { driverId: { in: [driverId, outside] } } });
      }
    });
  });
});
