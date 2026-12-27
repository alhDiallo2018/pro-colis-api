import { generatePickupPin, hashProof, proofMatches } from '../../utils/handover-proofs.js';
import { ConflictError, ForbiddenError, NotFoundError } from '../../utils/errors.js';
import { lockParcel } from '../parcels/payment.js';
import { supportsPickup } from './pickup.js';

// Cette preuve concerne le premier échange expéditeur → chauffeur. Elle est
// indépendante des codes de livraison et de transfert entre deux chauffeurs.
const typeFor = id => `trip-pickup:${id}`;
export async function issuePickupPin(tx, actorId, advertisementId, offerId) {
  const offer = await tx.advertisementOffer.findFirst({
    where: { id: offerId, advertisementId, status: 'accepted', clientId: actorId },
    include: { advertisement: true }
  });
  if (!offer?.parcelId || !supportsPickup(offer.advertisement)) throw new NotFoundError('Réservation introuvable.');
  const parcel = await lockParcel(tx, offer.parcelId);
  if (parcel.senderId !== actorId || parcel.assignedDriverId !== offer.advertisement.driverId) {
    throw new ForbiddenError('Réservation non autorisée.');
  }
  if (parcel.status !== 'confirmed' || parcel.pickupDate) throw new ConflictError('La remise n’est plus en attente.');
  const type = typeFor(offer.id);
  const pin = generatePickupPin();
  const expiresAt = new Date(Date.now() + 10 * 60_000);
  await tx.otpCode.updateMany({ where: { type, isUsed: false }, data: { isUsed: true } });
  await tx.otpCode.create({ data: { type, userId: actorId, codeHash: hashProof(pin), expiresAt } });
  return { pin, expiresAt };
}

export async function directReservation(db, parcel, driverId) {
  const reservation = await db.advertisementOffer.findFirst({
    where: { parcelId: parcel.id, status: 'accepted', advertisement: { driverId } },
    select: { id: true, advertisement: { select: { metadata: true } } }
  });
  return reservation && supportsPickup(reservation.advertisement) ? reservation : null;
}

// Sous le verrou du colis, consommer le code avec la transition picked_up.
// Un refus renvoie un message au contrôleur pour valider le compteur d'essais
// en base avant de retourner l'erreur HTTP, sans enregistrer de ramassage.
export async function verifyPickup(tx, parcel, actorId, status, pin) {
  const reservation = await directReservation(tx, parcel, actorId);
  if (!reservation) return null;
  const fresh = await lockParcel(tx, parcel.id);
  if (fresh.assignedDriverId !== actorId || fresh.status !== parcel.status) throw new ConflictError('Mission modifiée. Actualisez la liste.');
  if (fresh.pickupDate) {
    if (['picked_up', 'confirmed'].includes(status)) throw new ConflictError('Ce colis est déjà à bord.');
    return null;
  }
  if (status !== 'picked_up' || fresh.status !== 'confirmed' || !pin) {
    return 'Ouvrez Mes annonces et saisissez le PIN fourni par l’expéditeur pour confirmer la collecte.';
  }
  const code = await tx.otpCode.findFirst({ where: {
    type: typeFor(reservation.id), userId: fresh.senderId, isUsed: false, expiresAt: { gt: new Date() }
  } });
  if (!code || code.attempts >= 5) return 'Demandez un nouveau PIN de collecte à l’expéditeur.';
  if (!proofMatches(pin, code.codeHash)) {
    await tx.otpCode.update({ where: { id: code.id }, data: { attempts: { increment: 1 } } });
    return 'PIN de collecte incorrect.';
  }
  await tx.otpCode.update({ where: { id: code.id }, data: { isUsed: true } });
  return null;
}
