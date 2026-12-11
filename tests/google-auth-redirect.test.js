/**
 * Tests du flux Google Sign-In Redirect (iOS PWA).
 * Couvre POST /auth/google/callback et POST /auth/google/redeem.
 * N'a aucun impact sur le flux popup existant ni sur les autres routes.
 */
import { jest } from '@jest/globals';
import { createHash, randomBytes, randomUUID, randomInt } from 'node:crypto';
import request from 'supertest';
import { OAuth2Client } from 'google-auth-library';

const brevo = await import('../src/utils/brevo.js');
const sendSms = jest.fn().mockResolvedValue({ messageId: 'test' });
jest.unstable_mockModule('../src/utils/brevo.js', () => ({ ...brevo, sendOtpSms: sendSms }));
const { app } = await import('../src/app.js');
const { prisma } = await import('../src/config/prisma.js');
const { env } = await import('../src/config/env.js');
const auth = await import('../src/modules/auth/auth.service.js');

const BASE = '/api/v1/auth/google';
// Jeton CSRF de test : 32 caractères, valeur fixe connue
const CSRF = 'a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6';
const subjects = [];
const userIds = [];
const orcHashes = [];
const phone = () => `+2217${randomInt(10000000, 99999999)}`;
const digest = v => createHash('sha256').update(v).digest('hex');
let verify;

beforeEach(() => {
  env.GOOGLE_WEB_CLIENT_ID = 'test-web.apps.googleusercontent.com';
  verify = jest.spyOn(OAuth2Client.prototype, 'verifyIdToken');
  sendSms.mockClear();
  sendSms.mockResolvedValue({ messageId: 'test' });
});
afterEach(() => jest.restoreAllMocks());

afterAll(async () => {
  // Supprimer les ORC de test (par hash connu, par email challenge et par userId)
  if (orcHashes.length)
    await prisma.googleReturnCode.deleteMany({ where: { codeHash: { in: orcHashes } } });
  await prisma.googleReturnCode.deleteMany({ where: { challengeEmail: { endsWith: '@redirect.test' } } });
  // Les ORC de type session liés aux users de test
  if (userIds.length)
    await prisma.googleReturnCode.deleteMany({ where: { userId: { in: userIds } } });
  // Challenges créés par startGoogleCallback pour les subjects de test
  await prisma.googleAuthChallenge.deleteMany({ where: { googleSubject: { in: subjects } } });
  // Users liés par startGoogleCallback (googleSubject)
  const created = await prisma.user.findMany({ where: { googleSubject: { in: subjects } }, select: { id: true } });
  const ids = [...userIds, ...created.map(u => u.id)];
  if (ids.length) {
    await prisma.auditLog.deleteMany({ where: { actorId: { in: ids } } });
    await prisma.refreshToken.deleteMany({ where: { userId: { in: ids } } });
    await prisma.score.deleteMany({ where: { userId: { in: ids } } });
    await prisma.user.deleteMany({ where: { id: { in: ids } } });
  }
  await prisma.$disconnect();
});

// --- Helpers ---

function mockVerify(email, sub) {
  subjects.push(sub);
  verify.mockResolvedValue({
    getPayload: () => ({ sub, email, email_verified: true, name: 'Test User' })
  });
}

function cb(cookieValue, body) {
  const req = request(app).post(`${BASE}/callback`).type('form');
  if (cookieValue !== null) req.set('Cookie', `g_csrf_token=${cookieValue}`);
  return req.send(body);
}

function redeem(code) {
  return request(app).post(`${BASE}/redeem`).send({ code });
}

async function createOrc(kind, overrides = {}) {
  const code = randomBytes(32).toString('hex');
  const codeHash = digest(code);
  orcHashes.push(codeHash);
  await prisma.googleReturnCode.create({
    data: { codeHash, kind, expiresAt: new Date(Date.now() + 60000), ...overrides }
  });
  return code;
}

async function createTestUser(emailPrefix = 'user') {
  const result = await auth.registerUser({
    phone: phone(),
    email: `${emailPrefix}-${randomUUID()}@redirect.test`,
    fullName: 'Test',
    pin: '123456'
  });
  userIds.push(result.user.id);
  return result.user;
}

// ============================================================
// POST /auth/google/callback — CSRF
// ============================================================

test('callback : cookie CSRF absent → redirige vers ?error=csrf', async () => {
  const res = await request(app)
    .post(`${BASE}/callback`)
    .type('form')
    .send({ g_csrf_token: CSRF, credential: 'x'.repeat(30) });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('csrf');
});

test('callback : champ CSRF body absent → redirige vers ?error=csrf', async () => {
  const res = await cb(CSRF, { credential: 'x'.repeat(30) });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('csrf');
});

test('callback : CSRF longueurs différentes → redirige vers ?error=csrf (timingSafeEqual throws)', async () => {
  const res = await cb(CSRF, { g_csrf_token: 'court', credential: 'x'.repeat(30) });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('csrf');
});

test('callback : CSRF même longueur valeurs différentes → redirige vers ?error=csrf', async () => {
  const different = CSRF.split('').reverse().join(''); // même longueur, valeur inversée
  const res = await cb(CSRF, { g_csrf_token: different, credential: 'x'.repeat(30) });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('csrf');
});

test('callback : CSRF valide + credential absent → ?error=token (CSRF ne bloque plus)', async () => {
  const res = await cb(CSRF, { g_csrf_token: CSRF });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('token');
});

// ============================================================
// POST /auth/google/callback — Validation credential
// ============================================================

test('callback : credential trop court (< 20 car.) → ?error=token', async () => {
  const res = await cb(CSRF, { g_csrf_token: CSRF, credential: 'court' });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('token');
});

test('callback : credential trop long (> 12 000 car.) → ?error=token', async () => {
  const res = await cb(CSRF, { g_csrf_token: CSRF, credential: 'x'.repeat(12001) });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('token');
});

// ============================================================
// POST /auth/google/callback — JWT invalide
// ============================================================

test('callback : JWT invalide → ?error=server', async () => {
  verify.mockRejectedValue(new Error('Invalid token'));
  const res = await cb(CSRF, { g_csrf_token: CSRF, credential: 'x'.repeat(30) });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('server');
});

test('callback : email non vérifié → ?error=server', async () => {
  const sub = `redirect-unverified-${randomUUID()}`;
  subjects.push(sub);
  verify.mockResolvedValue({ getPayload: () => ({ sub, email: `u@redirect.test`, email_verified: false }) });
  const res = await cb(CSRF, { g_csrf_token: CSRF, credential: 'x'.repeat(30) });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('server');
});

test('callback : Google désactivé (pas de GOOGLE_WEB_CLIENT_ID) → ?error=server', async () => {
  env.GOOGLE_WEB_CLIENT_ID = '';
  const res = await cb(CSRF, { g_csrf_token: CSRF, credential: 'x'.repeat(30) });
  expect(res.status).toBe(302);
  expect(new URL(res.headers.location).searchParams.get('error')).toBe('server');
});

// ============================================================
// POST /auth/google/callback — Utilisateur connu → code session
// ============================================================

test('callback : utilisateur connu → 302 code 64-hex, ORC kind=session, aucune PII dans URL', async () => {
  const sub = `redirect-known-${randomUUID()}`;
  const user = await createTestUser('known');
  await prisma.user.update({ where: { id: user.id }, data: { googleSubject: sub } });
  subjects.push(sub);
  verify.mockResolvedValue({ getPayload: () => ({ sub, email: user.email, email_verified: true, name: 'Known' }) });

  const res = await cb(CSRF, { g_csrf_token: CSRF, credential: 'x'.repeat(30) });

  expect(res.status).toBe(302);
  const loc = new URL(res.headers.location);
  expect(loc.pathname).toBe('/google-return');
  const code = loc.searchParams.get('code');
  expect(code).toMatch(/^[a-f0-9]{64}$/);
  // Aucune PII dans l'URL : uniquement le code, aucun token, email, refreshToken
  expect([...loc.searchParams.keys()]).toEqual(['code']);

  const orc = await prisma.googleReturnCode.findUnique({ where: { codeHash: digest(code) } });
  orcHashes.push(digest(code));
  expect(orc).not.toBeNull();
  expect(orc.kind).toBe('session');
  expect(orc.userId).toBe(user.id);
  expect(orc.consumedAt).toBeNull();
  expect(orc.challengeToken).toBeNull();
  expect(orc.expiresAt.getTime()).toBeGreaterThan(Date.now());
});

// ============================================================
// POST /auth/google/callback — Nouvel utilisateur → code challenge
// ============================================================

test('callback : nouvel utilisateur → code challenge status=profile_required', async () => {
  const sub = `redirect-new-${randomUUID()}`;
  const email = `new-${randomUUID()}@redirect.test`;
  mockVerify(email, sub);

  const res = await cb(CSRF, { g_csrf_token: CSRF, credential: 'x'.repeat(30) });

  expect(res.status).toBe(302);
  const code = new URL(res.headers.location).searchParams.get('code');
  expect(code).toMatch(/^[a-f0-9]{64}$/);

  const orc = await prisma.googleReturnCode.findUnique({ where: { codeHash: digest(code) } });
  orcHashes.push(digest(code));
  expect(orc.kind).toBe('challenge');
  expect(orc.challengeStatus).toBe('profile_required');
  expect(orc.challengeEmail).toBe(email);
  expect(orc.challengeToken).toBeTruthy();
  expect(orc.challengeFullName).toBe('Test User');
  expect(orc.userId).toBeNull();
  // Vérifier que le GoogleAuthChallenge correspondant existe avec le hash du token
  const ch = await prisma.googleAuthChallenge.findUnique({ where: { tokenHash: digest(orc.challengeToken) } });
  expect(ch).not.toBeNull();
  expect(ch.googleSubject).toBe(sub);
});

test('callback : email connu non lié → code challenge status=link_required', async () => {
  const sub = `redirect-link-${randomUUID()}`;
  const user = await createTestUser('link');
  // L'utilisateur existe avec cet email mais sans googleSubject
  mockVerify(user.email, sub);

  const res = await cb(CSRF, { g_csrf_token: CSRF, credential: 'x'.repeat(30) });

  expect(res.status).toBe(302);
  const code = new URL(res.headers.location).searchParams.get('code');
  const orc = await prisma.googleReturnCode.findUnique({ where: { codeHash: digest(code) } });
  orcHashes.push(digest(code));
  expect(orc.kind).toBe('challenge');
  expect(orc.challengeStatus).toBe('link_required');
  expect(orc.challengeEmail).toBe(user.email);
});

// ============================================================
// POST /auth/google/redeem — Code valide session
// ============================================================

test('redeem : code session valide → authentification complète + refresh token créé une fois', async () => {
  const user = await createTestUser('session-redeem');
  const code = await createOrc('session', { userId: user.id });
  // registerUser crée déjà 1 token : compter l'écart avant/après
  const tokensBefore = await prisma.refreshToken.count({ where: { userId: user.id } });

  const res = await redeem(code);

  expect(res.status).toBe(200);
  expect(res.body.status).toBe('authenticated');
  expect(res.body.accessToken).toBeTruthy();
  expect(res.body.refreshToken).toBeTruthy();
  expect(res.body.user.id).toBe(user.id);
  // Exactement un refresh token créé par le redeem
  const tokensAfter = await prisma.refreshToken.count({ where: { userId: user.id } });
  expect(tokensAfter - tokensBefore).toBe(1);
  // ORC marqué consommé
  const orc = await prisma.googleReturnCode.findUnique({ where: { codeHash: digest(code) } });
  expect(orc.consumedAt).not.toBeNull();
});

// ============================================================
// POST /auth/google/redeem — Code valide challenge
// ============================================================

test('redeem : code challenge valide → données challenge transmises sans tokens', async () => {
  const sub = `redirect-ch-redeem-${randomUUID()}`;
  subjects.push(sub);
  const email = `ch-redeem-${randomUUID()}@redirect.test`;
  const challengeToken = randomBytes(32).toString('hex');
  const challengeExpiresAt = new Date(Date.now() + 600000);
  await prisma.googleAuthChallenge.create({
    data: { tokenHash: digest(challengeToken), googleSubject: sub, email, fullName: 'CH Redeem', expiresAt: challengeExpiresAt }
  });
  const code = await createOrc('challenge', {
    challengeToken, challengeStatus: 'profile_required',
    challengeEmail: email, challengeFullName: 'CH Redeem', challengeExpiresAt
  });

  const res = await redeem(code);

  expect(res.status).toBe(200);
  expect(res.body.status).toBe('profile_required');
  expect(res.body.challengeToken).toBe(challengeToken);
  expect(res.body.email).toBe(email);
  expect(res.body.fullName).toBe('CH Redeem');
  // Aucun accessToken ni refreshToken dans la réponse challenge
  expect(res.body.accessToken).toBeUndefined();
  expect(res.body.refreshToken).toBeUndefined();
  // ORC consommé
  const orc = await prisma.googleReturnCode.findUnique({ where: { codeHash: digest(code) } });
  expect(orc.consumedAt).not.toBeNull();
});

// ============================================================
// POST /auth/google/redeem — Codes invalides
// ============================================================

test('redeem : code inexistant → 401 GOOGLE_RETURN_EXPIRED', async () => {
  const code = randomBytes(32).toString('hex');
  const res = await redeem(code);
  expect(res.status).toBe(401);
  expect(res.body.error.code).toBe('GOOGLE_RETURN_EXPIRED');
});

test('redeem : code malformé (non-hex) → 422 (validation Zod)', async () => {
  const res = await redeem('pas-un-code-hexadecimal-valide-xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx');
  expect(res.status).toBe(422);
});

test('redeem : code trop court → 422 (validation Zod)', async () => {
  const res = await redeem('abcdef');
  expect(res.status).toBe(422);
});

test('redeem : code expiré → 401 GOOGLE_RETURN_EXPIRED', async () => {
  const user = await createTestUser('expired-redeem');
  const code = randomBytes(32).toString('hex');
  const codeHash = digest(code);
  orcHashes.push(codeHash);
  await prisma.googleReturnCode.create({
    data: { codeHash, kind: 'session', userId: user.id, expiresAt: new Date(Date.now() - 1000) }
  });

  const res = await redeem(code);
  expect(res.status).toBe(401);
  expect(res.body.error.code).toBe('GOOGLE_RETURN_EXPIRED');
});

test('redeem : code déjà consommé → 401 GOOGLE_RETURN_EXPIRED au second appel', async () => {
  const user = await createTestUser('consumed-redeem');
  const code = await createOrc('session', { userId: user.id });
  const tokensBefore = await prisma.refreshToken.count({ where: { userId: user.id } });

  const first = await redeem(code);
  const second = await redeem(code);

  expect(first.status).toBe(200);
  expect(second.status).toBe(401);
  expect(second.body.error.code).toBe('GOOGLE_RETURN_EXPIRED');
  // Un seul refresh token créé malgré deux appels
  const tokensAfter = await prisma.refreshToken.count({ where: { userId: user.id } });
  expect(tokensAfter - tokensBefore).toBe(1);
});

// ============================================================
// POST /auth/google/redeem — Concurrence
// ============================================================

test('redeem : deux requêtes simultanées → une seule réussit, un seul refresh token', async () => {
  const user = await createTestUser('concurrent-redeem');
  const code = await createOrc('session', { userId: user.id });
  const tokensBefore = await prisma.refreshToken.count({ where: { userId: user.id } });

  const [r1, r2] = await Promise.all([redeem(code), redeem(code)]);

  const statuses = [r1.status, r2.status].sort();
  expect(statuses).toEqual([200, 401]);
  // Un seul refresh token créé par le redeem gagnant
  const tokensAfter = await prisma.refreshToken.count({ where: { userId: user.id } });
  expect(tokensAfter - tokensBefore).toBe(1);
  // ORC consommé une seule fois
  const orc = await prisma.googleReturnCode.findUnique({ where: { codeHash: digest(code) } });
  expect(orc.consumedAt).not.toBeNull();
}, 15000);

// ============================================================
// POST /auth/google/redeem — Rollback si session impossible
// ============================================================

test('redeem : compte désactivé → 401 + rollback transaction (ORC non consommé)', async () => {
  const user = await createTestUser('disabled-redeem');
  await prisma.user.update({ where: { id: user.id }, data: { status: 'suspended' } });
  const code = await createOrc('session', { userId: user.id });

  const res = await redeem(code);

  expect(res.status).toBe(401);
  // La transaction a été rollbackée : l'ORC reste disponible
  const orc = await prisma.googleReturnCode.findUnique({ where: { codeHash: digest(code) } });
  expect(orc.consumedAt).toBeNull();
});

// ============================================================
// Sécurité — Rate limiting
// ============================================================

test('callback : headers de rate limit présents dans la réponse 302', async () => {
  const res = await cb(CSRF, { g_csrf_token: CSRF });
  expect(res.status).toBe(302);
  // authRateLimit appliqué avant le handler : headers standardHeaders présents
  expect(res.headers).toHaveProperty('ratelimit-limit');
  expect(res.headers).toHaveProperty('ratelimit-remaining');
});

test('redeem : headers de rate limit présents dans la réponse JSON', async () => {
  const res = await redeem('a'.repeat(64));
  // Zod rejette avant le service, mais le rate limit middleware est passé
  expect(res.headers).toHaveProperty('ratelimit-limit');
});
