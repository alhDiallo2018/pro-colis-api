import { randomInt } from 'node:crypto';
import request from 'supertest';
import { app } from '../src/app.js';
import { prisma } from '../src/config/prisma.js';
import { registerUser } from '../src/modules/auth/auth.service.js';
import { publicSiteConfig, SOCIAL_DEFAULTS } from '../src/utils/site-config.js';

const path = '/api/v1/admin/system-config';
const keys = ['social.youtube', 'social.instagram', 'social.whatsapp', 'social.custom', 'site.location', 'site.simulation'];
const authorization = (user) => ({ Authorization: 'Bearer ' + user.accessToken });
const sessions = [];
let previous;
let admin;
let client;

// Les tests utilisent la base dédiée et rétablissent les clés préexistantes.
beforeAll(async () => {
  previous = await prisma.systemConfig.findMany({ where: { key: { in: keys } } });
  for (const role of ['super_admin', 'client']) {
    const session = await registerUser({
      fullName: 'Test configuration site', phone: '+2217' + randomInt(10000000, 99999999),
      pin: '123456', role: 'client'
    });
    sessions.push(session);
    if (role === 'super_admin') {
      await prisma.user.update({ where: { id: session.user.id }, data: { role } });
      admin = session;
    } else client = session;
  }
});

const clearSettings = () => prisma.systemConfig.deleteMany({ where: { key: { in: keys } } });
beforeEach(async () => { await clearSettings(); });
afterAll(async () => {
  if (previous) {
    await clearSettings();
    if (previous.length) await prisma.systemConfig.createMany({ data: previous });
  }
  const ids = sessions.map(session => session.user.id);
  await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
  await prisma.refreshToken.deleteMany({ where: { userId: { in: ids } } });
  await prisma.user.deleteMany({ where: { id: { in: ids } } });
  await prisma.$disconnect();
});

const publicConfig = async () => (await request(app).get('/api/v1/public/config').expect(200)).body.config;

test('la configuration publique ne contient que les liens actifs et les données validées', async () => {
  const defaults = (await request(app).get(path).set(authorization(admin)).expect(200)).body.defaults;
  expect(defaults).toEqual(SOCIAL_DEFAULTS);
  const initial = await publicConfig();
  expect(initial.social.youtube).toBeUndefined();
  expect(initial.social.instagram).toBe(defaults['social.instagram'].url);
  const url = 'https://www.youtube.com/@exemple';
  const simulation = [{ from: 'Kaolack', to: 'Thiès', price: 3500, trips: 2 }];
  const updates = [
    { key: 'social.youtube', value: { enabled: true, url } },
    { key: 'social.instagram', value: { enabled: false, url: 'https://instagram.com/reserve' } },
    { key: 'site.location', value: '  Thiès  ' },
    { key: 'site.simulation', value: simulation }
  ];
  await request(app).put(path + '/batch').set(authorization(admin)).send({ updates }).expect(200);
  const saved = await publicConfig();
  expect(saved.social.youtube).toBe(url);
  expect(saved.social.instagram).toBeUndefined();
  expect(JSON.stringify(saved)).not.toContain('instagram.com/reserve');
  expect(saved.site).toMatchObject({ location: 'Thiès', simulation });
  const settings = (await request(app).get(path).set(authorization(admin)).expect(200)).body;
  expect(settings.groups.social.instagram).toEqual(updates[1].value);
  await request(app).put(path + '/social.youtube').set(authorization(admin))
    .send({ value: { enabled: false, url } }).expect(200);
  expect((await publicConfig()).social.youtube).toBeUndefined();
  await request(app).delete(path + '/social.instagram').set(authorization(admin)).expect(200);
  expect((await publicConfig()).social.instagram).toBe(defaults['social.instagram'].url);
});

test('WhatsApp et les réseaux libres sont publiés, masqués et supprimés sans exposer les brouillons', async () => {
  const first = await publicConfig();
  expect(first.social.whatsapp).toBeUndefined();
  expect(first.customSocialLinks).toEqual([]);
  const links = [
    { name: 'Mastodon', url: 'https://social.example.org/@demo', enabled: true },
    { name: 'Réseau en préparation', url: 'https://example.org/prive', enabled: false }
  ];
  const updates = [
    { key: 'social.whatsapp', value: { enabled: true, url: '+221 77 123 45 67' } },
    { key: 'social.custom', value: links }
  ];
  await request(app).put(path + '/batch').set(authorization(admin)).send({ updates }).expect(200);
  const saved = await publicConfig();
  expect(saved.social.whatsapp).toBe('https://wa.me/221771234567');
  expect(saved.social.custom).toBeUndefined();
  expect(saved.customSocialLinks).toEqual([{ name: links[0].name, url: links[0].url }]);
  expect(JSON.stringify(saved)).not.toContain(links[1].url);
  const settings = (await request(app).get(path).set(authorization(admin)).expect(200)).body;
  expect(settings.groups.social.custom).toEqual(links);
  await request(app).put(path + '/social.whatsapp').set(authorization(admin))
    .send({ value: { enabled: false, url: 'https://chat.whatsapp.com/exemple' } }).expect(200);
  await request(app).put(path + '/social.custom').set(authorization(admin)).send({ value: [] }).expect(200);
  const final = await publicConfig();
  expect(final.social.whatsapp).toBeUndefined();
  expect(final.customSocialLinks).toEqual([]);
});

test('refuse les liens trompeurs et les noms de réseaux en double', async () => {
  const link = { name: 'Exemple', url: 'https://example.org', enabled: true };
  for (const value of [
    [{ ...link, name: 'WhatsApp' }], [link, { ...link, name: ' exemple ' }],
    [{ ...link, url: 'javascript:alert(1)' }], [{ ...link, url: 'https://user@example.org' }],
    [{ ...link, name: '' }], [{ ...link, enabled: 'false' }]
  ]) {
    await request(app).put(path + '/social.custom').set(authorization(admin)).send({ value }).expect(422);
  }
  for (const url of ['771234567', 'https://wa.me.example.org/test', 'http://whatsapp.com/']) {
    await request(app).put(path + '/social.whatsapp').set(authorization(admin))
      .send({ value: { url, enabled: true } }).expect(422);
  }
});

test('une erreur de validation annule tout le lot', async () => {
  const updates = [
    { key: 'site.location', value: 'Thiès' },
    { key: 'site.simulation', value: [{ from: 'A', to: 'B', price: -1, trips: 0 }] }
  ];
  await request(app).put(path + '/batch').set(authorization(admin)).send({ updates }).expect(422);
  expect((await publicConfig()).site.location).toBeUndefined();
});

test('refuse les adresses invalides, les données mal typées et les clés inconnues', async () => {
  for (const url of ['', 'http://youtube.com', 'https://youtube.com.example.org', 'https://a@youtube.com', 'javascript:alert(1)']) {
    await request(app).put(path + '/social.youtube').set(authorization(admin))
      .send({ value: { url, enabled: true } }).expect(422);
  }
  for (const [key, value] of [['social.youtube', { enabled: 'true', url: 'https://youtu.be/abc' }],
    ['site.demoVideo', '//example.org/a'], ['site.playStoreUrl', 'https://example.org'],
    ['site.unsupported', 'test'], ['site.stats', [{}]]]) {
    await request(app).put(path + '/' + key).set(authorization(admin)).send({ value }).expect(422);
  }
  const safe = publicSiteConfig({ 'social.instagram': { enabled: true, url: 'javascript:alert(1)' }, 'site.secret': 'x' });
  expect(safe.social.instagram).toBeUndefined();
  expect(safe.site).toEqual({});
});

test('écriture réservée au super admin via le contrôleur dédié', async () => {
  await request(app).put(path + '/site.location').set(authorization(client)).send({ value: 'Test' }).expect(403);
  await request(app).put('/api/v1/super-admin/config').set(authorization(admin))
    .send({ 'site.location': 'Test' }).expect(422);
  expect((await publicConfig()).site.location).toBeUndefined();
});
