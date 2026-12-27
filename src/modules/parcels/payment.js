import { z } from 'zod';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { calculateCommission } from '../../utils/commission.js';

export const legacyOnline = ['paydunya', 'card', 'wave', 'orange_money', 'freemMoney', 'mobile_money'];
export const closedStatuses = ['completed', 'paid', 'processing', 'refunded'];

export function parcelAmount(parcel) {
  return [parcel.totalAmount, parcel.negotiatedPrice, parcel.price, parcel.proposedPrice]
    .map(Number).find(value => Number.isFinite(value) && value > 0) ?? 0;
}

export function channelOf(parcel) {
  return parcel.paymentChannel ?? (legacyOnline.includes(parcel.paymentMethod) ? 'platform' : 'cash');
}

// Un seul couple canal/méthode par mode. Les anciens clients transmettent
// parfois le nom de l'opérateur, mais le choix se fait désormais chez PayDunya.
export function paymentFields(input, previous) {
  const method = input.paymentMethod;
  const inferred = method === 'cash' ? 'cash' : legacyOnline.includes(method) ? 'platform' : null;
  const channel = input.paymentChannel ?? inferred ?? (previous ? channelOf(previous) : 'cash');
  if (!['cash', 'platform'].includes(channel) || (method && inferred !== channel)) {
    throw new ValidationError([], 'Choisissez PayDunya ou les espèces.');
  }
  const accepted = previous?.acceptedPaymentChannels ?? input.acceptedPaymentChannels;
  if (Array.isArray(accepted) && accepted.length && !accepted.includes(channel)) {
    throw new ConflictError('Ce mode n’est pas accepté pour cette course.');
  }
  const point = input.cashCollectionPoint ?? previous?.cashCollectionPoint ?? 'receiver_delivery';
  if (channel === 'cash' && !['sender_pickup', 'receiver_delivery'].includes(point)) {
    throw new ValidationError([], 'Point d’encaissement invalide.');
  }
  if (channel === 'cash' && point === 'sender_pickup' && previous &&
      (previous.pickupDate || ['picked_up', 'in_transit', 'arrived', 'out_for_delivery', 'delivered'].includes(previous.status)) &&
      !(channelOf(previous) === 'cash' && previous.cashCollectionPoint === point)) {
    throw new ConflictError('Le ramassage est passé. Choisissez les espèces à la livraison.');
  }
  return {
    paymentChannel: channel,
    paymentMethod: channel === 'cash' ? 'cash' : 'paydunya',
    cashCollectionPoint: channel === 'cash' ? point : null,
    paymentPhoneNumber: null
  };
}

// Le choix, la déclaration du chauffeur, la décision du support et les retours
// PayDunya prennent le même verrou avant de relire le statut. Aucun appel
// réseau au prestataire ne doit retenir ce verrou.
export async function lockParcel(tx, id) {
  if (!z.string().uuid().safeParse(id).success) throw new ValidationError([], 'Identifiant de colis invalide.');
  await tx.$queryRaw`SELECT id FROM parcels WHERE id = ${id}::uuid FOR UPDATE`;
  const parcel = await tx.parcel.findUnique({ where: { id } });
  if (!parcel || parcel.deletedAt) throw new NotFoundError('Colis introuvable.');
  return parcel;
}

export function requirePayer(parcel, user) {
  if (parcel.senderId !== user.id) throw new ForbiddenError('Seul l’expéditeur peut choisir le règlement.');
}

export async function engagedPayment(tx, parcel) {
  return tx.payment.findFirst({
    where: { parcelId: parcel.id, status: { in: ['processing', 'completed', 'refunded'] } },
    orderBy: { createdAt: 'desc' }
  });
}

export async function requireOpen(tx, parcel) {
  if (['cancelled', 'returned'].includes(parcel.status)) throw new ConflictError('Ce colis est clôturé.');
  if (closedStatuses.includes(parcel.paymentStatus) || parcel.cashCollectedAt || await engagedPayment(tx, parcel)) {
    throw new ConflictError('Un règlement est déjà enregistré ou en cours de validation. Actualisez le colis.');
  }
}

// En espèces le chauffeur a déjà reçu le prix de la course. Une fois la
// déclaration validée et la course livrée, seule la commission reste due.
// Le journal par colis rend les deux ordres (livraison/validation) équivalents.
export async function recordCashCommission(tx, parcel) {
  const driverId = parcel.assignedDriverId;
  if (!driverId || parcel.status !== 'delivered' || parcel.paymentStatus !== 'completed' || channelOf(parcel) !== 'cash') return;
  const parcelId = parcel.id;
  const previous = await tx.scoreTransaction.findFirst({
    where: { parcelId, type: { in: ['commission_debt', 'commission_deduction'] } }
  }) || await tx.walletTransaction.findFirst({ where: { parcelId, type: 'commission', status: 'completed' } });
  if (previous) return;
  const commission = await calculateCommission(parcelAmount(parcel));
  if (!(commission > 0)) return;
  await tx.wallet.upsert({
    where: { userId: driverId }, create: { userId: driverId, commissionDebt: commission },
    update: { commissionDebt: { increment: commission }, lastActivityAt: new Date() }
  });
  await tx.scoreTransaction.create({ data: {
    userId: driverId, parcelId, type: 'commission_debt', amount: 0, source: 'system',
    description: 'Commission espèces à régler par PayDunya', metadata: { commission, debt: commission }
  } });
  await tx.notification.create({ data: {
    userId: driverId, parcelId, type: 'commission_debt', title: 'Commission à régler',
    body: 'Colis ' + parcel.trackingNumber + ' · ' + commission + ' FCFA à régler par PayDunya.',
    data: { parcelId, commission }
  } });
}
