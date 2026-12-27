import { membership, requireMembership } from '../memberships/service.js';
import { handle, parse } from '../../utils/checked-endpoint.js';
import { z } from 'zod';
import { prisma } from '../../config/prisma.js';
import { ok } from '../../utils/api-response.js';
import { parseApiKey, validateApiKey } from '../../utils/api-key-auth.js';
import { ForbiddenError, UnauthorizedError, ConflictError, ValidationError, NotFoundError } from '../../utils/errors.js';

const setting = 'business.requireApproval';
const uuid = z.string().uuid();
const label = (min, max) => z.string().trim().min(min).max(max);
const application = z.object({
  companyName: label(2, 140), address: label(4, 300),
  contactEmail: z.string().trim().email().max(254),
  registrationNumber: label(0, 80).optional()
}).strict();

const requireApproval = async db => (await db.systemConfig.findUnique({ where: { key: setting } }))?.value !== false;
const audit = (db, req, action, entityId, afterData) => db.auditLog.create({ data: {
  actorId: req.user.id, actorRole: req.user.role, action, entityType: 'business_profile',
  entityId, afterData, requestId: req.requestId
} });

export const requireBusiness = handle('business.access', async (req, res, next) => {
  const profile = req.user.role === 'client' && await prisma.businessProfile.findUnique({
    where: { userId: req.user.id }, select: { status: true, companyName: true }
  });
  if (profile?.status !== 'approved') throw new ForbiddenError('Un compte professionnel validé est nécessaire.');
  await requireMembership(req.user.id, 'business');
  req.business = profile;
  return next();
});
export const batchAccess = (req, res, next) => req.user.role === 'super_admin' ? next() : requireBusiness(req, res, next);

export const getProfile = handle('business.profile', async (req, res) => {
  const profile = await prisma.businessProfile.findUnique({ where: { userId: req.user.id } });
  return ok(res, { data: { profile, requireApproval: await requireApproval(prisma),
    membership: await membership(req.user.id, 'business') } });
});

export const submitProfile = handle('business.submit', async (req, res) => {
  const fields = parse(application, req.body);
  const userId = req.user.id;
  const profile = await prisma.$transaction(async tx => {
    // Le verrou couvre aussi la première demande, quand le profil n'existe pas encore.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR UPDATE`;
    const previous = await tx.businessProfile.findUnique({ where: { userId } });
    if (previous && previous.status !== 'rejected') throw new ConflictError('Vous avez déjà un dossier actif.');
    // Un refus explicite impose toujours un nouvel examen, même en mode automatique.
    const status = previous || await requireApproval(tx) ? 'pending' : 'approved';
    const data = { ...fields, registrationNumber: fields.registrationNumber || null, status,
      reviewNote: null, reviewedById: null, submittedAt: new Date(), reviewedAt: status === 'approved' ? new Date() : null };
    const saved = await tx.businessProfile.upsert({ where: { userId }, create: { userId, ...data }, update: data });
    await audit(tx, req, 'business.submit', userId, { status });
    if (status === 'pending') {
      const admins = await tx.user.findMany({ where: { role: 'super_admin', status: 'active', deletedAt: null }, select: { id: true } });
      // Le pont Web Push écoute les créations individuelles après validation de la transaction.
      for (const admin of admins) await tx.notification.create({ data: {
        userId: admin.id, type: 'business_requested', title: 'Demande de compte professionnel',
        body: fields.companyName + ' attend votre validation.', data: { userId }
      } });
    }
    return saved;
  });
  return ok(res, { status: 201, data: { profile, requireApproval: await requireApproval(prisma),
    membership: await membership(req.user.id, 'business') } });
});

export const listProfiles = handle('business.list', async (req, res) => {
  const profiles = await prisma.businessProfile.findMany({
    where: { owner: { deletedAt: null, role: 'client' } },
    include: { owner: { select: { fullName: true, phone: true } } },
    orderBy: { submittedAt: 'desc' }
  });
  return ok(res, { data: { profiles, requireApproval: await requireApproval(prisma) } });
});

export const changeSettings = handle('business.settings', async (req, res) => {
  const data = parse(z.object({ requireApproval: z.boolean() }).strict(), req.body);
  const update = { value: data.requireApproval, updatedBy: req.user.id };
  await prisma.$transaction(async tx => {
    await tx.systemConfig.upsert({ where: { key: setting }, create: { key: setting, ...update }, update });
    await audit(tx, req, 'business.settings', null, data);
  });
  return ok(res, { data });
});

export const reviewProfile = handle('business.review', async (req, res) => {
  const userId = parse(uuid, req.params.id);
  const { status, note, submittedAt } = parse(z.object({
    status: z.enum(['approved', 'rejected']), note: label(0, 400).optional(), submittedAt: z.string().datetime()
  }).strict(), req.body);
  if (status === 'rejected' && !note) throw new ValidationError([], 'Indiquez le motif de la décision.');
  await prisma.$transaction(async tx => {
    // La date empêche un ancien onglet de valider une demande qui a été corrigée depuis.
    const result = await tx.businessProfile.updateMany({
      where: { userId, submittedAt: new Date(submittedAt), status: status === 'approved' ? 'pending' : { in: ['pending', 'approved'] } },
      data: { status, reviewNote: note || null, reviewedAt: new Date(), reviewedById: req.user.id }
    });
    if (!result.count) throw new ConflictError('Le dossier a changé. Actualisez la liste.');
    if (status === 'rejected') await tx.apiKey.updateMany({ where: { createdById: userId }, data: { active: false } });
    await audit(tx, req, 'business.review', userId, { status });
    await tx.notification.create({ data: {
      userId, type: 'business_' + status, title: 'Compte professionnel',
      body: status === 'approved' ? 'Dossier validé. Consultez les conditions d’accès dans votre espace professionnel.' : 'Consultez le motif de la décision dans votre profil.',
      data: { status }
    } });
  });
  return ok(res, { data: { status } });
});

export const availableParcels = handle('business.available', async (req, res) => {
  const parcels = await prisma.parcel.findMany({
    where: { senderId: req.user.id, batchId: null, deletedAt: null },
    select: { id: true, trackingNumber: true, receiverName: true, status: true }, orderBy: { createdAt: 'desc' }
  });
  return ok(res, { data: { parcels } });
});

// L'identité provient exclusivement du propriétaire de la clé, sans session Web.
// Les autorisations sont relues à chaque appel pour appliquer immédiatement une révocation.
export const partner = scope => handle('business.partner', async (req, res, next) => {
  const token = parseApiKey(req.get('X-Api-Key'));
  const key = token && await prisma.apiKey.findUnique({
    where: { keyId: token.keyId },
    include: { createdBy: { select: {
      id: true, fullName: true, phone: true, email: true, role: true, status: true, deletedAt: true,
      businessProfile: { select: { status: true } }
    } } }
  });
  const owner = key?.createdBy;
  if (!key?.active || !validateApiKey(key, token.secret) || owner?.role !== 'client' ||
      owner.deletedAt || owner.status !== 'active' || owner.businessProfile?.status !== 'approved') {
    throw new UnauthorizedError('Clé API invalide ou inactive.');
  }
  await requireMembership(owner.id, 'business');
  if (!key.scopes.includes(scope)) throw new ForbiddenError('Autorisation manquante pour cette clé.');
  await prisma.apiKey.update({ where: { id: key.id }, data: { lastUsedAt: new Date() } });
  req.user = owner;
  req.partner = true;
  return next();
});

const tracking = { id: true, trackingNumber: true, status: true, createdAt: true, updatedAt: true,
  estimatedDeliveryDate: true, deliveryDate: true };
export const partnerParcels = handle('business.parcels', async (req, res) => {
  const where = { senderId: req.user.id, deletedAt: null };
  if (req.params.parcelId) {
    const parcel = await prisma.parcel.findFirst({ where: { ...where, id: parse(uuid, req.params.parcelId) }, select: tracking });
    if (!parcel) throw new NotFoundError('Colis introuvable.');
    return ok(res, { data: { parcel } });
  }
  const page = parse(z.coerce.number().int().min(1).max(100000).default(1), req.query.page);
  const parcels = await prisma.parcel.findMany({ where, select: tracking, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: 50, skip: (page - 1) * 50 });
  return ok(res, { data: { parcels, page } });
});

export const zones = handle('business.zones', async (req, res) => ok(res, { data: {
  zones: await prisma.zone.findMany({ where: { isActive: true }, select: { id: true, name: true, city: true }, orderBy: { name: 'asc' } })
} }));

export const prepareParcel = handle('business.prepare', async (req, res, next) => {
  const fields = parse(z.object({
    requestId: uuid, departureZoneId: uuid, arrivalZoneId: uuid,
    receiverName: label(2, 140), receiverPhone: z.string().trim().regex(/^\+?\d{8,15}$/),
    receiverAddress: label(2, 300).optional(), description: label(2, 500),
    weight: z.number().positive().max(100000), price: z.number().int().positive().max(999999999)
  }).strict(), req.body);
  const count = await prisma.zone.count({ where: { id: { in: [fields.departureZoneId, fields.arrivalZoneId] }, isActive: true } });
  if (count !== 2) throw new ValidationError([], 'Deux zones actives distinctes sont requises.');
  // Réutiliser la transaction du parcours client (dette, idempotence, historique, notifications).
  req.body = { ...fields, isFreeForBidding: true };
  return next();
});
