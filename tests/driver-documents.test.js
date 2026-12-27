import { randomUUID } from 'node:crypto';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { authHeader, cleanupUsers } from './helpers.js';

import { signAccessToken } from '../src/utils/tokens.js';

const prefix = '/api/v1/identity';
const list = '/api/v1/super-admin/identity-verifications';
const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
const users = {}, ids = [], garages = [];
const name = 'Documents ' + randomUUID();
const status = () => request(app).get(prefix + '/status').set(users.driver).expect(200);
const upload = (code, side, row, actor = users.driver) => {
  const req = request(app).post(prefix + '/upload').set(actor).field('documentType', code).field('side', side);
  if (row) req.field('identityId', row.id).field('updatedAt', row.updatedAt);
  return req.attach('file', png, 'photo.png');
};
const review = (doc, action = 'approve', extra = {}, actor = users.support) =>
  request(app).post(list + '/' + doc.id + '/' + action).set(actor).send({ updatedAt: doc.updatedAt, ...extra });
const remove = (doc, actor = users.driver) => request(app).delete(prefix + '/documents/' + doc.id)
  .query({ updatedAt: doc.updatedAt }).set(actor);

beforeAll(async () => {
  const suffix = String(Date.now()).slice(-7);
  for (const role of ['driver', 'support', 'super_admin', 'support_technique', 'support_commercial', 'admin', 'driver', 'client']) {
    const account = await prisma.user.create({ data: { phone: '+2217' + ids.length + suffix, fullName: name + ids.length, role } });
    ids.push(account.id);
    users[users[role] ? 'other' : role] = authHeader(signAccessToken(account));
  }
  for (const city of ['Dakar', 'Thiès']) {
    const garage = await prisma.garage.create({ data: { name: name + city, city, region: city } });
    garages.push(garage.id);
  }
  await prisma.user.update({ where: { id: ids[5] }, data: { garageId: garages[0] } });
}, 30000);

afterAll(async () => {
  for (const row of (await status()).body.documents) await remove(row);
  await cleanupUsers(ids);
  await prisma.garage.deleteMany({ where: { id: { in: garages } } });
  await prisma.$disconnect();
});

test('dépôt authentifié, images privées et confinement de la validation par rôle et garage', async () => {
  await request(app).post(prefix + '/verify').set(users.driver).send({ documentType: 'insurance' }).expect(422);
  const ref = '/api/v1/admin/reference/document-types';
  await request(app).post(ref).set(users.admin).send({ code: 'new', label: 'Visite', appliesTo: 'driver' }).expect(403);
  await request(app).post(ref).set(users.super_admin).send({ code: 'vehicle_photo', label: 'Visite', appliesTo: 'vehicle' }).expect(422);
  await upload('insurance', 'wrong').expect(422);
  await upload('inconnu', 'front').expect(422);
  await upload('insurance', 'front', null, users.client).expect(403);
  await request(app).post(prefix + '/upload').set(users.driver).field('documentType', 'insurance')
    .field('side', 'front').attach('file', Buffer.from('<svg></svg>'), 'photo.png').expect(422);
  const row = (await upload('insurance', 'front').expect(200)).body.identity;
  expect(row.complete).toBe(false);
  await review(row).expect(422);
  await upload('insurance', 'back', row, users.other).expect(404);
  await remove(row, users.other).expect(404);
  const path = '/api/v1' + row.documentFrontUrl;
  expect(path).not.toContain('private:');
  await request(app).get(path).expect(401);
  await request(app).get(path).set(users.other).expect(404);
  await request(app).get(path).set(users.driver).expect('Cache-Control', /no-store/).expect(200, png);
  const raw = await prisma.identityVerification.findUnique({ where: { id: row.id } });
  await request(app).get('/uploads/.identity/' + raw.documentFrontUrl.slice(8)).expect(404);
  for (const role of ['support_technique', 'support_commercial']) {
    await review(row, 'reject', { reason: 'Flou' }, users[role]).expect(403);
    const page = (await request(app).get(list).set(users[role]).query({ search: name }).expect(200)).body;
    expect(page).toMatchObject({ canReview: false, canDelete: false, summary: { total: 1 } });
  }
  await request(app).put('/api/v1/garage-admin/profile').set(users.admin).send({ garageId: garages[1] }).expect(403);
  await review(row, 'reject', { reason: 'Flou' }, users.admin).expect(404);
  await request(app).get(path).set(users.admin).expect(404);
  await prisma.user.update({ where: { id: ids[0] }, data: { garageId: garages[0] } });
  await request(app).get(path).set(users.admin).expect(200);
  await review(row, 'reject', { reason: '   ' }).expect(422);
  const info = (await review(row, 'request-info', { message: '   Joindre le verso   ' }, users.admin).expect(200)).body.verification;
  expect(info).toMatchObject({ needsInfo: true, rejectionReason: 'Joindre le verso' });
  await review(info).expect(409);
  await request(app).delete(list + '/' + info.id).set(users.admin).query({ updatedAt: info.updatedAt }).expect(403);
  const complete = (await upload('insurance', 'back', info).expect(200)).body.identity;
  expect(complete).toMatchObject({ needsInfo: false, reviewedBy: null, reviewedAt: null, rejectionReason: null });
  await request(app).get(path).set(users.support).expect(409);
  await review(row).expect(409);
  const rejected = (await review(complete, 'reject', { reason: ' Photo floue ' }).expect(200)).body.verification;
  expect((await status()).body).toMatchObject({ status: 'rejected', identity: { rejectionReason: 'Photo floue' } });
  const fixed = (await upload('insurance', 'front', rejected).expect(200)).body.identity;
  const accepted = (await review(fixed, 'approve', {}, users.admin).expect(200)).body.verification;
  expect(accepted).toMatchObject({ status: 'approved', rejectionReason: null, user: { isVerified: false } });
  await remove(accepted).expect(200);
});

test('dossier complet, décisions concurrentes, révision et retrait d’une pièce obligatoire', async () => {
  const types = (await status()).body.documentTypes.filter(t => t.isRequired);
  expect(types.map(t => t.code)).toEqual(expect.arrayContaining(['driver_license', 'vehicle_registration', 'insurance', 'id_card']));
  const documents = [];
  for (const { code } of types) {
    const front = (await upload(code, 'front').expect(200)).body.identity;
    documents.push((await upload(code, 'back', front).expect(200)).body.identity);
  }
  const first = documents.shift();
  const responses = await Promise.all([review(first), review(first, 'approve', {}, users.super_admin)]);
  expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
  expect((await status()).body).toMatchObject({ isVerified: false, approvedCount: 1 });
  const page = (await request(app).get(list).set(users.support).query({ search: name, status: 'approved' }).expect(200)).body;
  expect(page).toMatchObject({ pagination: { total: 1 }, summary: { total: types.length, approved: 1 } });
  await Promise.all(documents.map(doc => review(doc).expect(200)));
  const verified = (await status()).body;
  expect(verified).toMatchObject({ isVerified: true, status: 'approved', approvedCount: types.length });
  // Le changement de politique recalcule les dossiers déjà traités. Annuler
  // la transaction pour ne pas modifier la configuration des autres suites.
  const rollback = new Error('fin de simulation');
  await expect(prisma.$transaction(async tx => {
    const current = async () => (await tx.user.findUniqueOrThrow({ where: { id: ids[0] } })).isVerified;
    const extra = await tx.documentType.create({ data: {
      code: 'visit_' + randomUUID(), label: 'Visite technique', appliesTo: 'vehicle', isRequired: true
    } });
    expect(await current()).toBe(false);
    await tx.documentType.update({ where: { id: extra.id }, data: { isRequired: false } });
    expect(await current()).toBe(true);
    await tx.documentType.update({ where: { id: extra.id }, data: { isRequired: true, isActive: false } });
    expect(await current()).toBe(true);
    throw rollback;
  })).rejects.toBe(rollback);
  const photo = (await upload('vehicle_photo', 'front').expect(200)).body.identity;
  const second = (await upload('vehicle_photo', 'front').expect(200)).body.identity;
  expect(second.id).not.toBe(photo.id);
  await remove(photo).expect(200);
  expect((await status()).body.isVerified).toBe(true);
  const approved = verified.documents[0];
  const changed = (await upload(approved.documentType, 'front', approved).expect(200)).body.identity;
  expect(changed.status).toBe('pending');
  expect((await status()).body.isVerified).toBe(false);
  const again = (await review(changed).expect(200)).body.verification;
  expect(again.user.isVerified).toBe(true);
  await request(app).delete(list + '/' + again.id).query({ updatedAt: changed.updatedAt }).set(users.support).expect(409);
  await request(app).delete(list + '/' + again.id).query({ updatedAt: again.updatedAt }).set(users.super_admin).expect(200);
  expect((await status()).body.isVerified).toBe(false);
  expect(await prisma.auditLog.count({ where: { entityId: first.id, action: 'identity.approve' } })).toBe(1);
});
