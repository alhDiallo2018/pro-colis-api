import { ConflictError, ForbiddenError, ValidationError } from '../../utils/errors.js';
import { assignable, garageOf, requireWriter, staffScope } from './staff.js';

// Un trajet entre deux garages ne signifie pas que ces garages ont la garde.
// Seul le premier reçu, écrit par le serveur, ouvre ce circuit sans chauffeur.
export function managedByPoint(parcel) {
  return parcel.events?.some(e => e.status === 'picked_up' && e.metadata?.managementMode === 'point') ?? false;
}

const steps = [
  ['deposit', 'pending', 'picked_up', 'departureGarageId', 'Dépôt au guichet'],
  ['dispatch', 'picked_up', 'in_transit', 'departureGarageId', 'Expédition par le garage'],
  ['receive', 'in_transit', 'arrived', 'arrivalGarageId', 'Disponible au point de retrait'],
  ['deliver', 'arrived', 'delivered', 'arrivalGarageId', 'Retrait confirmé par code']
];

// Indication pour les clients légers. L'autorisation définitive se fait
// sous verrou dans checkPointStep, sans faire confiance à cette indication.
export function availablePointAction(user, parcel) {
  if (!['support', 'super_admin', 'admin'].includes(user?.role) ||
      !parcel.departureGarageId || !parcel.arrivalGarageId || parcel.assignedDriverId || parcel.proposedDriverId) return null;
  const step = steps.find(([, from]) => from === parcel.status);
  if (!step || (user.role === 'admin' && user.garageId !== parcel[step[3]])) return null;
  if (step[0] === 'deposit') {
    if (parcel.pickupDate || parcel.isFreeForBidding || parcel.selectedBidId || parcel.negotiatedPrice != null ||
        parcel.paymentStatus === 'processing' || parcel.bids?.some(b => ['accepted', 'countered', 'pending'].includes(b.status))) return null;
  } else if (!managedByPoint(parcel)) return null;
  return step[0];
}

export function pointStep(action) {
  const step = steps.find(([key]) => key === action);
  if (!step) throw new ValidationError([], 'Opération de guichet inconnue.');
  const [, from, status, side, description] = step;
  return { action, from, status, side, description };
}

// Appelé sous le verrou du colis. L'accès en lecture aux deux extrémités
// n'autorise jamais un agent de départ à certifier la remise à destination.
export async function checkPointStep(tx, user, parcel, step, otp) {
  requireWriter(user);
  const garageId = parcel[step.side];
  if (!garageId || !parcel.departureGarageId || !parcel.arrivalGarageId ||
      parcel.status !== step.from || parcel.assignedDriverId || parcel.proposedDriverId) {
    throw new ConflictError('Cette étape est indisponible pour ce colis.');
  }
  if (user.role === 'admin' && garageOf(user) !== garageId) throw new ForbiddenError('Cette opération relève de l’autre point.');
  const ids = [...new Set([parcel.departureGarageId, parcel.arrivalGarageId])];
  if (await tx.garage.count({ where: { id: { in: ids }, isActive: true, deletedAt: null } }) !== ids.length) {
    throw new ConflictError('Un des points est inactif.');
  }

  if (step.action === 'deposit') {
    // Une proposition active, une mise aux enchères ou une réservation de
    // navette ne doit pas être absorbée par le circuit de guichet.
    const open = await tx.parcel.findFirst({
      where: { id: parcel.id, ...staffScope(user), ...assignable, isFreeForBidding: false,
        advertisementOffers: { none: { status: { in: ['pending', 'countered', 'accepted'] } } } },
      select: { id: true }
    });
    if (!open || parcel.pickupDate) throw new ConflictError('Ce colis ne peut plus être déposé au guichet.');
  } else {
    const receipt = await tx.parcelEvent.findFirst({
      where: { parcelId: parcel.id, status: 'picked_up', metadata: { path: ['managementMode'], equals: 'point' } },
      select: { id: true }
    });
    if (!receipt) throw new ConflictError('Reçu de dépôt introuvable.');
  }
  if (step.action !== 'deliver') return null;

  // Le compteur des erreurs doit être validé même en cas de refus. Le
  // contrôleur lèvera l'erreur seulement à la sortie de la transaction.
  const row = await tx.otpCode.findFirst({
    where: { type: 'delivery:' + parcel.id, isUsed: false, expiresAt: { gt: new Date() } },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
  });
  if (!row || row.attempts >= 5) return 'Demandez un nouveau code à l’expéditeur.';
  if (String(otp ?? '').trim() !== row.codeHash) {
    await tx.otpCode.update({ where: { id: row.id }, data: { attempts: { increment: 1 } } });
    return 'Code de retrait incorrect.';
  }
  const claimed = await tx.otpCode.updateMany({
    where: { type: 'delivery:' + parcel.id, isUsed: false }, data: { isUsed: true }
  });
  if (!claimed.count) throw new ConflictError('Ce code a déjà servi.');
  return null;
}
