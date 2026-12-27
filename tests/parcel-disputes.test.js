import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { authHeader, cleanupUsers, registerPublic } from './helpers.js';

describe('Suivi des litiges depuis la fiche colis', () => {
  const suffix = Date.now().toString().slice(-7);
  const ids = [];
  let owner, other, parcel, ticket;

  beforeAll(async () => {
    for (const prefix of ['77', '78']) {
      const { body } = await registerPublic(prefix + suffix, 'Envoi ' + prefix);
      ids.push(body.user.id);
      if (!owner) owner = authHeader(body.accessToken);
      else other = authHeader(body.accessToken);
    }
    parcel = await prisma.parcel.create({ data: {
      trackingNumber: 'LT' + suffix, senderId: ids[0], senderName: 'Envoi', senderPhone: '77' + suffix,
      receiverName: 'Réception', receiverPhone: '76' + suffix, receiverAddress: 'Thiès',
      description: 'Textile', weight: 2, status: 'pending'
    } });
    const result = await request(app).post('/api/v1/parcels/' + parcel.id + '/disputes')
      .set(owner).send({ category: 'damage', description: 'Emballage endommagé au retrait du colis' }).expect(201);
    ticket = result.body.dispute.id;
  });

  afterAll(async () => {
    if (ticket) {
      await prisma.auditLog.deleteMany({ where: { entityType: 'dispute', entityId: ticket } });
      await prisma.supportTicket.delete({ where: { id: ticket } });
    }
    if (parcel) await prisma.parcel.delete({ where: { id: parcel.id } });
    await cleanupUsers(ids);
    await prisma.$disconnect();
  });

  test('le fil reste rattaché en liste, en détail et après une réponse', async () => {
    const expected = { id: ticket, parcelId: parcel.id, parcelTrackingNumber: parcel.trackingNumber };
    const list = await request(app).get('/api/v1/me/disputes').set(owner).expect(200);
    expect(list.body.disputes[0]).toMatchObject(expected);
    const path = '/api/v1/disputes/' + ticket;
    const detail = await request(app).get(path).set(owner).expect(200);
    expect(detail.body.dispute).toMatchObject(expected);
    const result = await request(app).post(path + '/comments').set(owner).send({ message: 'Vérifié' }).expect(200);
    expect(result.body.dispute).toMatchObject(expected);
    expect(result.body.dispute.events.some(e => e.message === 'Vérifié')).toBe(true);
  });

  test('les droits de lecture et de réponse sont identiques pour deux clients distincts', async () => {
    const path = '/api/v1/disputes/' + ticket;
    await request(app).get(path).set(other).expect(404);
    await request(app).post(path + '/comments').set(other).send({ message: 'Essai' }).expect(404);
    expect(await prisma.auditLog.count({ where: { entityId: ticket, actorId: ids[1] } })).toBe(0);
  });
});
