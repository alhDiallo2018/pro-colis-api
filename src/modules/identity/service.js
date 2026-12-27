import { z } from 'zod';
import { prisma } from '../../config/prisma.js';
import { parse } from '../../utils/checked-endpoint.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';

export const photo = 'vehicle_photo';
export const version = z.string().datetime({ offset: true });
export const identifier = z.string().uuid();
export const sides = z.enum(['front', 'back']);
export const ownerSelect = { id: true, role: true, phone: true, fullName: true, isVerified: true };
export const order = [{ createdAt: 'desc' }, { id: 'desc' }];

export function driverScope(actor) {
  const where = { role: 'driver', deletedAt: null };
  if (actor.role === 'admin') {
    if (!actor.garageId) throw new ForbiddenError('Aucune zone affectée.');
    return { ...where, garageId: actor.garageId };
  }
  if (actor.role === 'driver') return { ...where, id: actor.id };
  if (!['super_admin', 'support', 'support_technique', 'support_commercial'].includes(actor.role)) {
    throw new ForbiddenError();
  }
  return where;
}

export function catalogue(tx) {
  return tx.documentType.findMany({
    where: { isActive: true, appliesTo: { in: ['driver', 'vehicle'] }, code: { not: photo } },
    select: { code: true, label: true, isRequired: true, appliesTo: true },
    orderBy: [{ sortOrder: 'asc' }, { code: 'asc' }]
  });
}

export function requireVersion(row, expected) {
  if (!row) throw new NotFoundError('Document introuvable.');
  if (row.updatedAt.getTime() !== Date.parse(expected)) {
    throw new ConflictError('Cette pièce a changé. Rechargez le dossier avant de continuer.');
  }
}

// Ne pas transmettre les chemins de stockage. La version lie les deux aperçus
// et la décision à la même soumission, même si le chauffeur la remplace.
export function present(row, types) {
  const type = types.find(item => item.code === row.documentType);
  const single = row.documentType === photo;
  const complete = Boolean(row.documentFrontUrl?.trim() && (single || row.documentBackUrl?.trim()));
  const needsInfo = row.status === 'pending' && Boolean(row.rejectionReason);
  const file = side => '/identity/documents/' + row.id + '/' + side + '?updatedAt=' + row.updatedAt.toISOString();
  return {
    ...row, documentFrontUrl: row.documentFrontUrl ? file('front') : null,
    documentBackUrl: row.documentBackUrl ? file('back') : null,
    label: single ? 'Photo du véhicule' : type?.label ?? row.documentType ?? 'Ancienne pièce',
    isRequired: type?.isRequired ?? false, complete, needsInfo,
    canApprove: Boolean((type || single) && complete && !needsInfo && row.status === 'pending')
  };
}

export async function findDocument(tx, req) {
  const id = parse(identifier, req.params.verificationId);
  const row = await tx.identityVerification.findFirst({ where: { id, user: driverScope(req.user) } });
  if (!row) throw new NotFoundError('Document introuvable.');
  return row;
}

// Verrouiller le chauffeur plutôt qu'une seule pièce sérialise deux décisions
// concurrentes, y compris la création initiale où aucune pièce n'existe encore.
export function mutate(req, action, change) {
  return prisma.$transaction(async tx => {
    await tx.$executeRaw`SELECT pg_advisory_xact_lock_shared(18704, 1)`;
    const owner = req.user.role === 'driver' ? req.user.id : (await findDocument(tx, req)).userId;
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${owner}::uuid FOR UPDATE`;
    const user = await tx.user.findFirst({ where: { ...driverScope(req.user), id: owner }, select: ownerSelect });
    if (!user) throw new NotFoundError('Chauffeur introuvable.');
    const types = await catalogue(tx);
    const previous = req.params.verificationId ? await findDocument(tx, req) : null;
    if (previous) requireVersion(previous, parse(version, req.body?.updatedAt ?? req.query.updatedAt));
    const { row, removed = [], notify } = await change(tx, previous, types);
    await tx.$executeRaw`SELECT refresh_driver_verifications(${owner}::uuid)`;
    const { isVerified } = await tx.user.findUniqueOrThrow({ where: { id: owner }, select: { isVerified: true } });
    const item = present(row, types);
    if (notify) {
      const payload = notify(item, isVerified && !user.isVerified);
      await tx.notification.create({ data: {
        userId: owner, ...payload, priority: 'high',
        data: { verificationId: row.id, documentType: row.documentType, isVerified }
      } });
    }
    // Ne pas copier les images, les chemins ni les motifs libres dans l'audit.
    await tx.auditLog.create({ data: {
      actorId: req.user.id, actorRole: req.user.role, requestId: req.requestId,
      entityType: 'identity_verification', entityId: row.id, action: 'identity.' + action,
      afterData: { userId: owner, documentType: row.documentType, status: row.status, isVerified }
    } });
    return { item: { ...item, user: { ...user, isVerified } }, removed, isVerified };
  });
}

export async function saveSide(tx, types, owner, body, key) {
  const { documentType, side, identityId, updatedAt } = parse(z.object({
    documentType: z.string().trim().min(1).max(64), side: sides,
    identityId: identifier.optional(), updatedAt: version.optional()
  }).strict(), body);
  const single = documentType === photo;
  if (single ? side !== 'front' : !types.some(t => t.code === documentType)) {
    throw new ValidationError([], 'Type de pièce ou face non autorisé.');
  }
  const existing = single && !identityId ? null : await tx.identityVerification.findFirst({
    where: { userId: owner, documentType, ...(single ? { id: identityId } : {}) }, orderBy: order
  });
  if (identityId && existing?.id !== identityId) throw new NotFoundError('Document introuvable.');
  if (existing || updatedAt) requireVersion(existing, updatedAt);
  const field = side === 'front' ? 'documentFrontUrl' : 'documentBackUrl';
  // Un nouveau fichier annule la décision antérieure, sans effacer l'autre face.
  const row = existing
    ? await tx.identityVerification.update({ where: { id: existing.id }, data: {
        [field]: key, status: 'pending', reviewedAt: null, reviewedBy: null, rejectionReason: null,
        updatedAt: new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1))
      } })
    : await tx.identityVerification.create({ data: { userId: owner, documentType, [field]: key } });
  return { row, removed: [existing?.[field]] };
}
