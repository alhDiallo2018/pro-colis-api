import { z } from 'zod';
import { ConflictError, ValidationError } from '../../utils/errors.js';

// Un arrêt déclaré est volontaire et temporaire. Pas de déduction à partir
// d'une position GPS approximative, ni de partage GPS imposé au chauffeur.
const WINDOW_MS = 10 * 60_000;
export function supportsPickup(ad) {
  return ['trip', 'shuttle'].includes(ad.metadata?.itinerary?.serviceType)
    && ad.metadata?.transport?.type !== 'motorcycle';
}

export function nextPickupWindow(ad, body, now = Date.now()) {
  if (!supportsPickup(ad) || ad.status !== 'open') throw new ConflictError('Ce trajet ne permet pas la collecte directe.');
  const stops = ad.metadata.itinerary.stops;
  const index = stops.findIndex(s => s.zoneId === body.zoneId);
  if (index < 0 || index === stops.length - 1 || !['open', 'close'].includes(body.action)) {
    throw new ValidationError([], 'Choisissez un arrêt de collecte avant le terminus.');
  }
  const previous = ad.metadata.pickupWindow;
  const last = stops.findIndex(s => s.zoneId === previous?.zoneId);
  if (body.action === 'close') {
    if (index !== last) throw new ConflictError('Le véhicule a changé d’arrêt. Actualisez le voyage.');
    return { ...previous, closed: true };
  }
  if (index < last || (index === last && previous.closed)) throw new ConflictError('Cet arrêt est déjà passé.');
  if (Date.parse(stops[0].scheduledAt) > now + 30 * 60_000) throw new ConflictError('Ouvrez la collecte au plus tôt 30 min avant le départ.');
  // Ne pas rouvrir par erreur une rotation ancienne, même si son annonce est restée ouverte.
  if (now > Date.parse(stops.at(-1).scheduledAt) + 24 * 3600_000) throw new ConflictError('Ce voyage est terminé. Publiez un nouveau départ.');
  return { zoneId: body.zoneId, openUntil: new Date(now + WINDOW_MS).toISOString(),
    closed: false, delayMs: Math.max(0, now - Date.parse(stops[index].scheduledAt)) };
}

// Même échéance pour la recherche, la proposition et l’acceptation.
// Une avance ferme les arrêts dépassés. Un retard décale les suivants.
export function pickupDeadline(ad, index) {
  const stops = ad.metadata.itinerary.stops;
  const progress = ad.metadata.pickupWindow;
  const current = progress ? stops.findIndex(s => s.zoneId === progress.zoneId) : -1;
  if (index < current || index === stops.length - 1) return 0;
  if (current === index) return progress.closed ? 0 : Date.parse(progress.openUntil);
  return Date.parse(stops[index].scheduledAt) + (progress?.delayMs ?? 0);
}

// Les tronçons sont semi-ouverts [retrait, remise[. Calcul en centièmes de kg,
// comme la colonne Decimal, pour éviter le rejet de 0,1 + 0,2 sur 0,3 kg.
export function legCapacity(ad, reservations, excludeId) {
  const stops = ad.metadata.itinerary.stops;
  const remaining = Array(stops.length - 1).fill(Math.round(Number(ad.availableWeight) * 100));
  const indices = new Map(stops.map((s, i) => [s.zoneId, i]));
  for (const { parcel } of reservations) {
    if (!parcel || (excludeId && parcel.id === excludeId) || ['cancelled', 'delivered'].includes(parcel.status)) continue;
    const from = indices.get(parcel.departureZoneId), to = indices.get(parcel.arrivalZoneId);
    if (from == null || to == null || from >= to || !(Number(parcel.weight) > 0)) return remaining.fill(0);
    for (let leg = from; leg < to; leg++) remaining[leg] -= Math.round(Number(parcel.weight) * 100);
  }
  return remaining.map(value => Math.max(value, 0) / 100);
}

export function pickupPlan(ad) {
  if (!supportsPickup(ad) || !ad.metadata.itinerary.stops?.length) return null;
  const stops = ad.metadata.itinerary.stops;
  const accepted = ad.offers?.filter(o => o.status === 'accepted');
  const capacity = accepted && accepted.every(o => o.parcel !== undefined) ? legCapacity(ad, accepted) : null;
  return {
    window: ad.metadata.pickupWindow ?? null,
    legs: stops.slice(0, -1).map((s, i) => ({
      zoneId: s.zoneId, until: pickupDeadline(ad, i) || 0, remainingKg: capacity?.[i] ?? null
    }))
  };
}

// La saisie express reste celle du client connecté. Aucun identifiant de
// chauffeur, garage, statut, prix payé ou expéditeur n'est accepté du terminal.
const expressParcel = z.object({
  departureZoneId: z.string().uuid(), arrivalZoneId: z.string().uuid(),
  receiverName: z.string().trim().min(2).max(100),
  receiverPhone: z.string().trim().regex(/^\+?[0-9]{8,15}$/),
  description: z.string().trim().min(3).max(500),
  weight: z.number().positive().max(100000).multipleOf(0.01),
  paymentChannel: z.enum(['platform', 'cash']),
}).strict();

export function parseExpressParcel(input) {
  const parsed = expressParcel.safeParse(input);
  if (!parsed.success) throw new ValidationError(parsed.error.issues, 'Vérifiez les arrêts, le poids, le contenu et le destinataire.');
  return parsed.data;
}
