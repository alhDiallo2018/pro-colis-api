import { jest } from '@jest/globals';
import { createHash } from 'node:crypto';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { registerPublic, registerStaff, cleanupUsers } from './helpers.js';

/**
 * C5 — Idempotence de l'IPN PayDunya (aucun double crédit, y compris concurrent).
 * C6 — Sous-paiement PayDunya rejeté (aucun crédit, aucun statut « payé »).
 *
 * On installe une config PayDunya de test en base puis on rejoue l'IPN signé
 * (SHA-512 de la masterKey) pour exercer `processCompletedPayment` de bout en bout.
 */
describe('C5/C6 - PayDunya IPN idempotence et sous-paiement', () => {
  const suffix = Date.now().toString().slice(-7);
  const MASTER_KEY = `test-master-${suffix}`;
  const userIds = [];
  const parcelIds = [];
  const tokens = [];
  let clientId;
  let clientAuth;
  let driverAuth;
  let driverId;

  const ipnHash = createHash('sha512').update(MASTER_KEY).digest('hex');

  function ipn({ token, totalAmount, customData, status = 'completed' }) {
    return request(app).post('/api/v1/payments/paydunya/ipn').send({
      data: {
        hash: ipnHash,
        status,
        invoice: { token, total_amount: totalAmount },
        custom_data: customData
      }
    });
  }

  beforeAll(async () => {
    await prisma.systemConfig.upsert({
      where: { key: 'paydunya.masterKey' },
      update: { value: MASTER_KEY },
      create: { key: 'paydunya.masterKey', value: MASTER_KEY }
    });
    await prisma.systemConfig.upsert({
      where: { key: 'paydunya.privateKey' },
      update: { value: `test-private-${suffix}` },
      create: { key: 'paydunya.privateKey', value: `test-private-${suffix}` }
    });
    await prisma.systemConfig.upsert({
      where: { key: 'paydunya.token' },
      update: { value: `test-token-${suffix}` },
      create: { key: 'paydunya.token', value: `test-token-${suffix}` }
    });

    const client = await registerPublic(`78${suffix}`, 'Client PayDunya', 'client');
    clientAuth = { Authorization: 'Bearer ' + client.body.accessToken };
    clientId = client.body.user.id;
    userIds.push(clientId);
    const driver = await registerPublic(`76${suffix}`, 'Driver PayDunya', 'driver');
    driverAuth = { Authorization: 'Bearer ' + driver.body.accessToken };
    driverId = driver.body.user.id;
    userIds.push(driverId);
  });

  afterAll(async () => {
    await prisma.payment.deleteMany({ where: { userId: { in: userIds } } });
    await prisma.parcelEvent.deleteMany({ where: { parcelId: { in: parcelIds } } });
    await prisma.parcel.deleteMany({ where: { id: { in: parcelIds } } });
    await prisma.systemConfig.deleteMany({ where: { key: { startsWith: 'paydunya.' } } });
    await cleanupUsers(userIds);
    await prisma.$disconnect();
  });

  async function scorePoints(userId) {
    const score = await prisma.score.findUnique({ where: { userId } });
    return score?.points ?? 0;
  }

  it('rejette une signature IPN invalide (403)', async () => {
    const res = await request(app).post('/api/v1/payments/paydunya/ipn').send({
      data: { hash: 'wrong-hash', status: 'completed', invoice: { token: 'BAD', total_amount: 500 }, custom_data: { type: 'score', userId: clientId, points: 500 } }
    });
    expect(res.status).toBe(403);
  });

  it('crédite les points une seule fois, même après rejeu', async () => {
    const token = `SCORE-${suffix}-1`;
    tokens.push(token);

    const first = await ipn({ token, totalAmount: 500, customData: { type: 'score', userId: clientId, points: 500 } });
    expect(first.status).toBe(200);
    expect(await scorePoints(clientId)).toBe(500);

    const replay = await ipn({ token, totalAmount: 500, customData: { type: 'score', userId: clientId, points: 500 } });
    expect(replay.status).toBe(200);
    expect(await scorePoints(clientId)).toBe(500);
  });

  it('ne crédite qu une seule fois en cas de deux IPN concurrents', async () => {
    const token = `SCORE-${suffix}-CONC`;
    tokens.push(token);

    await Promise.all([
      ipn({ token, totalAmount: 300, customData: { type: 'score', userId: clientId, points: 300 } }),
      ipn({ token, totalAmount: 300, customData: { type: 'score', userId: clientId, points: 300 } })
    ]);

    expect(await scorePoints(clientId)).toBe(500 + 300);
  });

  it('ne crédite aucun point sur un sous-paiement', async () => {
    const before = await scorePoints(clientId);
    const token = `SCORE-${suffix}-UNDER`;

    const res = await ipn({ token, totalAmount: 100, customData: { type: 'score', userId: clientId, points: 500 } });
    expect(res.status).toBe(200);
    expect(await scorePoints(clientId)).toBe(before);

    const payment = await prisma.payment.findUnique({ where: { transactionId: token } });
    expect(payment).toBeNull();
  });

  it('ne crédite aucun wallet sur un sous-paiement de colis', async () => {
    const parcel = await prisma.parcel.create({
      data: {
        trackingNumber: `PD-UNDER-${suffix}`,
        senderId: clientId,
        senderName: 'Client PayDunya',
        senderPhone: `78${suffix}`,
        receiverName: 'Dest PayDunya',
        receiverPhone: `70${suffix}`,
        description: 'Colis PayDunya',
        weight: '1.00',
        status: 'delivered',
        assignedDriverId: driverId,
        price: '5000',
        totalAmount: '5000'
      }
    });
    parcelIds.push(parcel.id);
    const token = `PARCEL-${suffix}-UNDER`;

    const res = await ipn({ token, totalAmount: 200, customData: { type: 'parcel', userId: clientId, parcelId: parcel.id } });
    expect(res.status).toBe(200);

    const updated = await prisma.parcel.findUnique({ where: { id: parcel.id } });
    expect(updated.paymentStatus).toBeNull();
    const wallet = await prisma.wallet.findUnique({ where: { userId: driverId } });
    expect(Number(wallet?.balance ?? 0)).toBe(0);
  });

  it('marque le colis payé et crédite le chauffeur au montant exact', async () => {
    const parcel = await prisma.parcel.create({
      data: {
        trackingNumber: `PD-OK-${suffix}`,
        senderId: clientId,
        senderName: 'Client PayDunya',
        senderPhone: `78${suffix}`,
        receiverName: 'Dest PayDunya',
        receiverPhone: `70${suffix}`,
        description: 'Colis PayDunya OK',
        weight: '1.00',
        status: 'delivered',
        assignedDriverId: driverId,
        price: '5000',
        totalAmount: '5000'
      }
    });
    parcelIds.push(parcel.id);
    const token = `PARCEL-${suffix}-OK`;

    const res = await ipn({ token, totalAmount: 5000, customData: { type: 'parcel', userId: clientId, parcelId: parcel.id } });
    expect(res.status).toBe(200);

    const updated = await prisma.parcel.findUnique({ where: { id: parcel.id } });
    expect(updated.paymentStatus).toBe('completed');

    const wallet = await prisma.wallet.findUnique({ where: { userId: driverId } });
    // commission 0 (aucune config active) → gain = prix
    expect(Number(wallet?.balance ?? 0)).toBe(5000);

    // Rejeu idempotent : pas de double crédit du chauffeur.
    await ipn({ token, totalAmount: 5000, customData: { type: 'parcel', userId: clientId, parcelId: parcel.id } });
    const walletAfterReplay = await prisma.wallet.findUnique({ where: { userId: driverId } });
    expect(Number(walletAfterReplay?.balance ?? 0)).toBe(5000);
  });

  it('crédite le wallet une seule fois (top-up libre)', async () => {
    const token = `WALLET-${suffix}-1`;
    const before = Number((await prisma.wallet.findUnique({ where: { userId: clientId } }))?.balance ?? 0);

    await ipn({ token, totalAmount: 300, customData: { type: 'wallet', userId: clientId } });
    const afterFirst = Number((await prisma.wallet.findUnique({ where: { userId: clientId } })).balance ?? 0);
    expect(afterFirst).toBe(before + 300);

    await ipn({ token, totalAmount: 300, customData: { type: 'wallet', userId: clientId } });
    const afterReplay = Number((await prisma.wallet.findUnique({ where: { userId: clientId } })).balance ?? 0);
    expect(afterReplay).toBe(before + 300);
  });

  it('ignore un IPN non « completed » (échec/annulation)', async () => {
    const before = await scorePoints(clientId);
    await ipn({ token: `SCORE-${suffix}-FAILED`, totalAmount: 500, customData: { type: 'score', userId: clientId, points: 500 }, status: 'failed' });
    expect(await scorePoints(clientId)).toBe(before);
  });

  it('crée la facture au tarif du colis, sans opérateur imposé, et autorise un changement après abandon', async () => {
    const parcel = await prisma.parcel.create({ data: {
      trackingNumber: 'PD-CHOICE-' + suffix, senderId: clientId, assignedDriverId: driverId,
      senderName: 'Expéditeur', senderPhone: '78' + suffix, receiverName: 'Destinataire',
      receiverPhone: '70' + suffix, description: 'Colis', weight: '1.00',
      status: 'delivered', paymentChannel: 'platform', paymentMethod: 'paydunya', totalAmount: '5000'
    } });
    parcelIds.push(parcel.id);
    const create = (auth, payload) => request(app).post('/api/v1/payments/paydunya/create').set(auth).send(payload);
    // Seul le prestataire est simulé. Le contrôle du propriétaire et le
    // calcul du prix s'exécutent sur la base de test.
    const outbound = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => ({
      ok: true, json: async () => ({ response_code: '00', token: 'invoice', response_text: 'https://example.test/checkout' })
    }));
    try {
      const payload = { type: 'parcel', parcelId: parcel.id, amount: 1, method: 'wave' };
      await create(driverAuth, payload).expect(403);
      await create(clientAuth, payload).expect(201);
      const body = JSON.parse(outbound.mock.calls[0][1].body);
      expect(body.invoice.total_amount).toBe(5000);
      expect(body.invoice.channels).toBeUndefined();
      expect(body.actions.cancel_url).toContain('parcelId=' + parcel.id);
      await request(app).patch('/api/v1/parcels/' + parcel.id + '/payment-channel')
        .set(clientAuth).send({ paymentChannel: 'cash' }).expect(200);
      await create(clientAuth, payload).expect(409);
      expect(outbound).toHaveBeenCalledTimes(1);

      await prisma.wallet.upsert({ where: { userId: driverId }, create: { userId: driverId, commissionDebt: 600 },
        update: { commissionDebt: 600, balance: 0 } });
      await create(driverAuth, { type: 'commission_debt', amount: 601 }).expect(422);
      await create(driverAuth, { type: 'commission_debt' }).expect(201);
      const commission = JSON.parse(outbound.mock.calls[1][1].body);
      expect(commission.invoice.total_amount).toBe(600);
      expect(commission.custom_data).toMatchObject({ type: 'commission_debt', expectedAmount: 600, userId: driverId });
    } finally {
      outbound.mockRestore();
    }
  });
});
