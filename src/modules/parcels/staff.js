import { z } from 'zod';
import { ParcelStatus } from '@prisma/client';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { assertCanAcceptNewDelivery } from '../../utils/commission.js';
import { assertClientCanCreateParcel } from '../../utils/client-debt.js';

export const staffRoles = ['admin', 'super_admin', 'support', 'support_technique', 'support_commercial'];

// Un garage est un périmètre d'exploitation. Les zones cartographiques et
// les favoris du compte ne confèrent aucun droit administratif.
export function garageOf(user) {
  if (!user.garageId || user.garage?.deletedAt || user.garage?.isActive === false) {
    throw new ForbiddenError('Aucun garage actif affecté à ce compte.');
  }
  return user.garageId;
}

export function staffScope(user) {
  if (!staffRoles.includes(user.role)) throw new ForbiddenError();
  if (user.role !== 'admin') return {};
  const garageId = garageOf(user);
  return { OR: [{ departureGarageId: garageId }, { arrivalGarageId: garageId }] };
}

export function requireWriter(user) {
  if (!['admin', 'super_admin', 'support'].includes(user.role)) throw new ForbiddenError();
  if (user.role === 'admin') garageOf(user);
}

export function checkVersion(parcel, version) {
  if (version !== undefined && Date.parse(version) !== parcel.updatedAt.getTime()) {
    throw new ConflictError('La fiche a changé. Actualisez-la avant de recommencer.');
  }
}

const id = z.string().uuid();
const filters = z.object({
  page: z.coerce.number().int().min(1).max(100000).default(1),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  garageId: id.optional(),
  status: z.nativeEnum(ParcelStatus).optional(),
  q: z.string().trim().max(160).default(''),
  paymentChannel: z.enum(['platform', 'cash']).optional(),
  queue: z.enum(['unassigned', 'moving', 'unpaid', 'review']).optional()
});

export const assignable = {
  status: { in: ['pending', 'free'] }, assignedDriverId: null, proposedDriverId: null,
  selectedBidId: null, negotiatedPrice: null,
  // Le OR du garage reste indépendant de celui du règlement.
  AND: [{ OR: [{ paymentStatus: null }, { paymentStatus: { not: 'processing' } }] }],
  bids: { none: { status: { in: ['accepted', 'pending', 'countered'] } } }
};

const queues = {
  unassigned: assignable,
  moving: { status: { in: ['confirmed', 'picked_up', 'in_transit', 'arrived', 'out_for_delivery'] } },
  unpaid: { status: 'delivered', cashCollectedAt: null,
    OR: [{ paymentStatus: null }, { paymentStatus: { in: ['pending', 'failed'] } }] },
  review: { paymentStatus: 'processing' }
};

export function staffQuery(user, query) {
  const parsed = filters.safeParse(query);
  if (!parsed.success) throw new ValidationError([], 'Filtres de colis invalides.');
  const { page, limit, status, q, garageId, paymentChannel, queue } = parsed.data;
  const and = [staffScope(user), { deletedAt: null }];
  // Le OR de recherche ne doit jamais remplacer celui du périmètre.
  if (q) and.push({ OR: ['trackingNumber', 'senderName', 'senderPhone', 'receiverName', 'receiverPhone']
    .map(field => ({ [field]: { contains: q, mode: 'insensitive' } }))
    .concat([{ assignedDriver: { fullName: { contains: q, mode: 'insensitive' } } }]) });
  if (garageId) and.push({ OR: [{ departureGarageId: garageId }, { arrivalGarageId: garageId }] });
  if (status) and.push({ status });
  if (paymentChannel) {
    const legacy = paymentChannel === 'cash'
      ? { OR: [{ paymentMethod: 'cash' }, { paymentMethod: null }] }
      : { paymentMethod: { not: 'cash' } };
    and.push({ OR: [{ paymentChannel }, { paymentChannel: null, ...legacy }] });
  }
  const base = { AND: and };
  const forQueue = key => key ? { AND: [base, queues[key]] } : base;
  return { page, limit, skip: (page - 1) * limit, where: forQueue(queue), forQueue };
}

// Chaque compteur est calculé avant la pagination avec les mêmes critères.
// Les onglets restent comparables quand l'agent ouvre une file de travail.
export function queueCounts(db, forQueue) {
  return Promise.all(['all', ...Object.keys(queues)].map(async name => [
    name, await db.parcel.count({ where: forQueue(name === 'all' ? undefined : name) })
  ])).then(Object.fromEntries);
}

export async function prepareStaffParcel(tx, user, body) {
  requireWriter(user);
  const garageId = user.role === 'admin' ? garageOf(user) : undefined;
  if (garageId && body.departureGarageId && body.departureGarageId !== garageId) throw new ForbiddenError();
  const departureGarageId = garageId ?? body.departureGarageId;
  const arrivalGarageId = body.arrivalGarageId;
  const price = Number(body.price);
  if (!id.safeParse(body.senderId).success || !id.safeParse(departureGarageId).success ||
      !id.safeParse(arrivalGarageId).success || !Number.isSafeInteger(price) || price <= 0 ||
      !Number.isFinite(Number(body.weight)) || Number(body.weight) <= 0 ||
      ![body.receiverName, body.receiverPhone, body.description].every(value => typeof value === 'string' && value.trim())) {
    throw new ValidationError([], 'Vérifiez le client, les garages, le destinataire, le poids et le prix.');
  }
  const garages = [...new Set([departureGarageId, arrivalGarageId])];
  const count = await tx.garage.count({ where: { id: { in: garages }, deletedAt: null, isActive: true } });
  if (count !== garages.length) throw new ValidationError([], 'Garage inconnu ou inactif.');
  const sender = await tx.user.findFirst({
    where: { id: body.senderId, role: 'client', status: 'active', deletedAt: null, garageId },
    select: { id: true, fullName: true, phone: true, email: true }
  });
  if (!sender) throw new NotFoundError('Client actif introuvable dans ce périmètre.');
  await assertClientCanCreateParcel(tx, sender.id);
  // Le payeur est le client sélectionné, jamais le membre du personnel.
  // Exclure les champs de statut, d'affectation et de tarification dérivée.
  return {
    senderId: sender.id, senderName: sender.fullName, senderPhone: sender.phone, senderEmail: sender.email,
    departureGarageId, arrivalGarageId, receiverName: body.receiverName.trim(), receiverPhone: body.receiverPhone.trim(),
    receiverAddress: body.receiverAddress, description: body.description.trim(), weight: body.weight,
    price, type: body.type, notes: body.notes, paymentChannel: body.paymentChannel,
    cashCollectionPoint: body.cashCollectionPoint
  };
}

export async function checkAssignment(tx, user, parcel, driverId) {
  requireWriter(user);
  if (!id.safeParse(driverId).success) throw new ValidationError([], 'Chauffeur requis.');
  const available = await tx.parcel.findFirst({
    where: { id: parcel.id, deletedAt: null, ...staffScope(user), ...assignable }, select: { id: true }
  });
  if (!available) throw new ConflictError('Ce colis ne peut plus être affecté directement.');
  const driver = await tx.user.findFirst({
    where: { id: driverId, role: 'driver', status: 'active', deletedAt: null,
      garageId: user.role === 'admin' ? garageOf(user) : undefined },
    select: { id: true }
  });
  if (!driver) throw new NotFoundError('Chauffeur actif introuvable dans ce périmètre.');
  await assertCanAcceptNewDelivery(tx, driver.id);
}

// Les dates métier suivent Dakar, même si PostgreSQL est configuré ailleurs.
// Les deux agrégats sont indépendants : joindre directement les paiements aux
// colis compterait deux fois une expédition ayant plusieurs tentatives.
export async function monthlyActivity(db, now) {
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() - 11, 1));
  const [volumes, amounts] = await Promise.all([
    db.$queryRaw`
      SELECT to_char(created_at AT TIME ZONE 'Africa/Dakar', 'YYYY-MM') AS month, count(*)::int AS parcels
      FROM parcels WHERE deleted_at IS NULL AND created_at BETWEEN ${since} AND ${now}
      GROUP BY 1`,
    db.$queryRaw`
      SELECT to_char(coalesce(completed_at, validated_at, created_at) AT TIME ZONE 'Africa/Dakar', 'YYYY-MM') AS month,
             sum(amount) AS amount
      FROM payments
      WHERE status = 'completed' AND coalesce(completed_at, validated_at, created_at) BETWEEN ${since} AND ${now}
      GROUP BY 1`
  ]);
  return Array.from({ length: 12 }, (_, index) => {
    const month = new Date(Date.UTC(since.getUTCFullYear(), since.getUTCMonth() + index, 1)).toISOString().slice(0, 7);
    return {
      month, parcels: volumes.find(v => v.month === month)?.parcels ?? 0,
      amount: Number(amounts.find(a => a.month === month)?.amount ?? 0)
    };
  });
}

export async function validateGarageLink(db, garageId) {
  if (garageId == null) return;
  if (!id.safeParse(garageId).success || !await db.garage.findFirst({
    where: { id: garageId, isActive: true, deletedAt: null }, select: { id: true }
  })) throw new ValidationError([{ path: 'body.garageId', message: 'Garage invalide ou inactif.' }]);
}
