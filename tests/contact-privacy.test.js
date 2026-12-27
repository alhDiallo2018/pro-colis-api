import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { serializeBid, serializeParcel } from '../src/utils/mobile-serializers.js';
import { authHeader, cleanupUsers, registerPublic } from './helpers.js';

// Avant l'accord, l'échange passe par la messagerie : aucun numéro ni email.
describe('contacts masqués avant l’accord', () => {
  const suffix = Date.now().toString().slice(-7);
  const RECEIVER = `+22178${suffix}`;
  let client, other, driver, rival, zone, target, ad;

  const as = account => authHeader(account.token);
  const api = (method, path, account, body) => {
    const call = request(app)[method](`/api/v1${path}`);
    if (account) call.set(as(account));
    return body ? call.send(body) : call;
  };
  const account = async (prefix, name, role) => {
    const r = await registerPublic(`${prefix}${suffix}`, name, role);
    expect(r.status).toBe(201);
    const { id, phone } = r.body.user;
    const email = `${prefix}.${suffix}@example.com`;
    await prisma.user.update({ where: { id }, data: { email, address: `Adresse ${prefix}`, ...(role === 'driver' ? { isVerified: true, driverStatus: 'available' } : {}) } });
    return { id, phone, email, token: r.body.accessToken };
  };
  const parcel = async (extra = {}) => {
    const r = await api('post', '/client/parcels/create', client, { receiverName: 'Fatou Sow', receiverPhone: RECEIVER,
      description: 'Petit colis', weight: 2, departureZoneId: zone.id, arrivalZoneId: target.id, proposedPrice: 2000, price: 2000, ...extra });
    expect(r.status).toBe(201);
    return r.body.parcel.id;
  };
  /** Rien, où que ce soit dans la réponse, ne permet de joindre ces personnes. */
  const hidden = (response, ...people) => {
    expect(response.status).toBeLessThan(300);
    const text = JSON.stringify(response.body);
    for (const person of people) {
      expect(text).not.toContain((person.phone ?? person).slice(-9));
      if (person.email) expect(text).not.toContain(person.email);
    }
    expect(text).not.toMatch(/pinHash|passwordHash/);
  };

  beforeAll(async () => {
    client = await account('71', 'Awa Cliente', 'client');
    other = await account('72', 'Autre Client', 'client');
    driver = await account('73', 'Modou Chauffeur', 'driver');
    rival = await account('74', 'Cheikh Rival', 'driver');
    zone = await prisma.zone.create({ data: { name: `Départ ${suffix}`, city: 'Dakar', latitude: -21, longitude: -31, radiusKm: 1 } });
    target = await prisma.zone.create({ data: { name: `Arrivée ${suffix}`, city: 'Thiès', latitude: -21.1, longitude: -31, radiusKm: 1 } });
    ad = await prisma.advertisement.create({ data: { driverId: driver.id, departureZoneId: zone.id, arrivalZoneId: target.id,
      departureAt: new Date(Date.now() + 864e5), availableWeight: 50, proposedPrice: 2000, status: 'open' } });
  });
  afterAll(async () => {
    const ids = [client, other, driver, rival].filter(Boolean).map(a => a.id);
    await prisma.rating.deleteMany({ where: { driverId: { in: ids } } });
    await prisma.advertisement.deleteMany({ where: { driverId: { in: ids } } });
    await prisma.notification.deleteMany({ where: { userId: { in: ids } } });
    await prisma.parcel.deleteMany({ where: { senderId: { in: ids } } });
    await prisma.zone.deleteMany({ where: { id: { in: [zone?.id, target?.id].filter(Boolean) } } });
    await cleanupUsers(ids);
  });

  it('annonce : ni le public, ni un autre client ne voient les contacts et les offres', async () => {
    const parcelId = await parcel();
    const sent = await api('post', `/advertisements/${ad.id}/offers`, client, { parcelId, price: 2000 });
    expect(sent.status).toBe(201);
    const path = `/advertisements/${ad.id}`;
    for (const viewer of [null, other, rival]) {
      const detail = await api('get', path, viewer);
      hidden(detail, driver, client, RECEIVER);
      expect(detail.body.advertisement.driver.fullName).toBe('Modou Chauffeur');
      expect(detail.body.advertisement.offers[0]).toMatchObject({ client: null, parcel: null, message: null });
    }
    hidden(await api('get', '/advertisements?limit=100', null), driver, client, RECEIVER);
    const own = await api('get', path, client);
    hidden(own, driver);
    expect(own.body.advertisement.offers[0].parcel.receiverPhone).toBeTruthy();
    // Le chauffeur juge l'offre sans pouvoir joindre le client.
    for (const url of [path, '/advertisements/my', `${path}/offers`]) {
      const seen = await api('get', url, driver);
      hidden(seen, client, RECEIVER);
      expect(JSON.stringify(seen.body)).toContain('Awa Cliente');
    }
    const accepted = await api('post', `${path}/offers/${sent.body.offer.id}/accept`, driver, {});
    expect(accepted.status).toBe(200);
    expect(accepted.body.parcel.receiverPhone).toBeTruthy();
    expect(accepted.body.offer.client.phone).toBe(client.phone);
    hidden(await api('get', path, other), driver, client, RECEIVER);
  });

  it('proposition directe : contacts seulement après l’acceptation', async () => {
    const parcelId = await parcel({ driverId: driver.id, proposedDriverId: driver.id });
    const proposals = await api('get', '/driver/proposals', driver);
    expect(proposals.body.parcels.map(p => p.id)).toContain(parcelId);
    hidden(proposals, client, RECEIVER);
    hidden(await api('get', `/driver/parcels/${parcelId}`, driver), client, RECEIVER);
    hidden(await api('get', `/client/parcels/${parcelId}`, client), driver);
    hidden(await api('post', `/driver/proposals/${parcelId}/respond`, driver, { action: 'counter', price: 2500 }), client, RECEIVER);
    const accepted = await api('post', `/client/proposals/${parcelId}/respond-counter`, client, { action: 'accept' });
    expect(accepted.status).toBe(200);
    expect(accepted.body.parcel.driverPhone).toBe(driver.phone);
    const mission = await api('get', `/driver/parcels/${parcelId}`, driver);
    expect(mission.body.parcel).toMatchObject({ senderPhone: client.phone });
    expect(mission.body.parcel.receiverPhone).toBeTruthy();
  });

  it('colis libre : numéros masqués pendant les offres, donnés au seul chauffeur retenu', async () => {
    const parcelId = await parcel({ isFreeForBidding: true, status: 'free' });
    await prisma.parcel.update({ where: { id: parcelId }, data: { status: 'free', isFreeForBidding: true } });
    hidden(await api('get', `/driver/parcels/${parcelId}`, rival), client, RECEIVER);
    const bids = [];
    for (const d of [driver, rival]) {
      const sent = await api('post', '/driver/bids', d, { parcelId, price: 2100 });
      hidden(sent, client, d);
      bids.push(sent.body.bid.id);
    }
    hidden(await api('get', '/client/bids/received', client), driver, rival);
    hidden(await api('get', `/client/parcels/${parcelId}`, client), driver, rival);
    hidden(await api('get', `/client/bids/${bids[0]}/negotiation`, client), driver);
    hidden(await api('get', `/driver/parcels/${parcelId}`, driver), rival, client, RECEIVER);
    expect((await api('post', `/client/bids/${bids[0]}/accept`, client, {})).status).toBe(200);
    const detail = await api('get', `/client/parcels/${parcelId}`, client);
    expect(detail.body.parcel.driverPhone).toBe(driver.phone);
    hidden(detail, rival);
    expect((await api('get', `/driver/parcels/${parcelId}`, driver)).body.parcel.receiverPhone).toBeTruthy();
  });

  it('avis publics : seulement le nom et la photo de l’auteur', async () => {
    await prisma.rating.create({ data: { driverId: driver.id, ratedBy: client.id, rating: 5, comment: 'Rapide' } });
    const r = await api('get', `/ratings/driver/${driver.id}`, null);
    hidden(r, client);
    expect(r.body.ratings[0].author).toEqual({ id: client.id, fullName: 'Awa Cliente', profilePhoto: null });
  });

  it('l’équipe garde les numéros pour aider', () => {
    const bid = { id: 'b', status: 'pending', driver: { phone: '+221770000000' } };
    expect(serializeBid(bid, { viewer: { role: 'support_technique' } }).driverPhone).toBe('+221770000000');
    expect(serializeBid(bid).driverPhone).toBeUndefined();
    const p = { senderPhone: '1', receiverPhone: '2', assignedDriverId: null };
    expect(serializeParcel(p, { viewer: { role: 'admin', id: 'x' } })).toMatchObject({ senderPhone: '1', receiverPhone: '2' });
  });
});
