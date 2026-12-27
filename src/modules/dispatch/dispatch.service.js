import { env } from '../../config/env.js';
import { logger } from '../../config/logger.js';
import { prisma } from '../../config/prisma.js';
import { assertCanAcceptNewDelivery, getCommissionDebt, getDebtLimit, isCommissionDebtLimitReached } from '../../utils/commission.js';
import { ConflictError, ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { readEtaConfig } from '../../utils/eta-config.js';
import { readLimitsConfig } from '../../utils/limits-config.js';
import { TIMINGS_DEFAULTS, readTimingsConfig } from '../../utils/timings-config.js';
import { normalizeVehicleType } from '../../utils/vehicle-types.js';
import { discoverDriverMap } from '../drivers/discovery.service.js';

/**
 * « Trouver un tiak-tiak » : le colis déjà créé est proposé à plusieurs
 * chauffeurs proches en même temps, le premier qui accepte l'obtient. Sans
 * réponse dans le délai, la recherche s'élargit d'elle-même.
 *
 * Délai, nombre de chauffeurs, rayon et nombre de vagues se règlent dans
 * SystemConfig (`timings.dispatch*`, `limits.dispatch*`).
 *
 * Aucune réponse de ce module ne contient de numéro, d'email ni de nom complet
 * avant l'accord : le contact passe par la messagerie une fois la course prise.
 */

const MAX_RADIUS_KM = 100; // borne de la découverte
const clamp = (value, min, max) => Math.min(max, Math.max(min, value));

export async function dispatchSettings() {
  const [timings, limits] = await Promise.all([readTimingsConfig(), readLimitsConfig()]);
  // Une valeur aberrante en base ne doit ni bloquer la recherche ni noyer l'API.
  return {
    responseMs: clamp(timings.dispatchResponseSec, 10, 600) * 1000,
    pollMs: clamp(timings.dispatchPollMs, 1_000, 30_000),
    batchSize: clamp(Math.trunc(limits.dispatchBatchSize), 1, 50),
    maxRounds: clamp(Math.trunc(limits.dispatchMaxRounds), 1, 10),
    radiusKm: clamp(limits.dispatchRadiusKm, 1, MAX_RADIUS_KM)
  };
}

const offerDriver = { select: { id: true, fullName: true, profilePhoto: true, isVerified: true, rating: true } };
const parcelSummary = {
  select: {
    id: true, senderId: true, status: true, deletedAt: true, assignedDriverId: true, weight: true, type: true,
    proposedPrice: true, totalAmount: true, isUrgent: true,
    departureZone: { select: { name: true, city: true, latitude: true, longitude: true } },
    departureGarage: { select: { name: true, city: true, latitude: true, longitude: true } },
    arrivalZone: { select: { name: true, city: true } },
    arrivalGarage: { select: { name: true, city: true } }
  }
};
const dispatchInclude = {
  parcel: parcelSummary,
  offers: { include: { driver: offerDriver }, orderBy: [{ round: 'asc' }, { distanceKm: 'asc' }] }
};

/** « Modou Diop » → « Modou D. » : de quoi reconnaître, pas de quoi rechercher. */
export function shortName(fullName) {
  const [first = 'Chauffeur', ...rest] = String(fullName ?? '').trim().split(/\s+/).filter(Boolean);
  return rest.length ? `${first} ${rest[rest.length - 1][0].toUpperCase()}.` : first;
}

const priceOf = parcel => Number(parcel.proposedPrice ?? parcel.totalAmount ?? 0);
const placeOf = (zone, garage) => {
  const place = zone ?? garage;
  return place ? { name: place.name, city: place.city ?? null } : null;
};

function parsePrice(value, required = false) {
  if (value === undefined || value === null || value === '') {
    if (!required) return null;
  } else {
    const price = Number(value);
    if (Number.isFinite(price) && price > 0 && price <= 100_000_000) return price;
  }
  throw new ValidationError([{ path: 'price', message: 'Un prix valide est requis' }]);
}

async function etaMinutes(distanceKm) {
  const eta = await readEtaConfig();
  return Math.max(1, Math.ceil((Number(distanceKm) * eta.routeFactor / Math.max(1, eta.defaultSpeedKmh)) * 60));
}

/** Toutes les décisions prennent ce verrou : deux « Accepter » ne passent jamais ensemble. */
async function lockDispatch(tx, where) {
  const found = await tx.parcelDispatch.findUnique({ where, select: { id: true } });
  if (!found) throw new NotFoundError('Demande introuvable');
  await tx.$queryRaw`SELECT id FROM parcel_dispatches WHERE id = ${found.id}::uuid FOR UPDATE`;
  return tx.parcelDispatch.findUnique({ where: { id: found.id }, include: dispatchInclude });
}

const stillWaiting = parcel => parcel.status === 'pending' && !parcel.assignedDriverId && !parcel.deletedAt;

async function findDrivers(dispatch, radiusKm, wanted) {
  const { drivers } = await discoverDriverMap({
    latitude: Number(dispatch.latitude), longitude: Number(dispatch.longitude), radiusKm, limit: 200,
    ...(dispatch.vehicleType ? { vehicleType: dispatch.vehicleType } : {}),
    ...(env.REQUIRE_DRIVER_VERIFICATION ? { verifiedOnly: 'true' } : {})
  }, { role: 'client' });
  const asked = new Set(dispatch.offers.map(offer => offer.driverId));
  const weight = Number(dispatch.parcel.weight);
  // Une capacité non renseignée n'écarte pas le chauffeur, comme pour une demande directe.
  const fitting = drivers.filter(d => !asked.has(d.id) && (!(d.vehicleCapacity > 0) || d.vehicleCapacity >= weight));
  // Un chauffeur ne répond qu'à une demande à la fois : le client suivant n'attend pas pour rien.
  const busy = new Set((await prisma.parcelDispatchOffer.findMany({
    where: { driverId: { in: fitting.map(d => d.id) }, status: 'pending', expiresAt: { gt: new Date() }, dispatch: { status: 'searching' } },
    select: { driverId: true }
  })).map(offer => offer.driverId));
  const debtLimit = await getDebtLimit(prisma);
  const chosen = [];
  for (const driver of fitting) {
    if (chosen.length >= wanted) break;
    if (busy.has(driver.id)) continue;
    // Bloqué par sa dette de commission, il ne pourrait pas accepter.
    if (isCommissionDebtLimitReached(await getCommissionDebt(prisma, driver.id), debtLimit)) continue;
    chosen.push(driver);
  }
  return chosen;
}

/**
 * Passe à la vague suivante si l'actuelle est terminée. Sans effet sinon : peut
 * être appelée par la lecture du client comme par la tâche de fond.
 */
export async function advance(dispatchId) {
  const settings = await dispatchSettings();
  return prisma.$transaction(async tx => {
    const dispatch = await lockDispatch(tx, { id: dispatchId });
    if (dispatch.status !== 'searching') return dispatch;
    if (!stillWaiting(dispatch.parcel)) return close(tx, dispatch, 'cancelled');

    const now = new Date();
    const current = dispatch.offers.filter(offer => offer.round === dispatch.round);
    const waiting = current.some(offer => offer.status === 'pending' && offer.expiresAt > now);
    // Un prix proposé laisse au client le temps du délai pour décider.
    const undecided = current.some(offer => offer.status === 'countered' && offer.expiresAt > now);
    if (dispatch.round > 0 && (waiting || undecided)) return dispatch;

    await tx.parcelDispatchOffer.updateMany({ where: { dispatchId: dispatch.id, status: 'pending' }, data: { status: 'expired' } });
    for (let round = dispatch.round + 1; round <= settings.maxRounds; round += 1) {
      const radiusKm = Math.min(MAX_RADIUS_KM, settings.radiusKm * 2 ** (round - 1));
      const drivers = await findDrivers(dispatch, radiusKm, settings.batchSize);
      if (!drivers.length) continue;
      const expiresAt = new Date(Date.now() + settings.responseMs);
      await tx.parcelDispatchOffer.createMany({
        data: drivers.map(d => ({ dispatchId: dispatch.id, driverId: d.id, round, distanceKm: d.distanceKm, expiresAt }))
      });
      const from = placeOf(dispatch.parcel.departureZone, dispatch.parcel.departureGarage)?.name;
      const to = placeOf(dispatch.parcel.arrivalZone, dispatch.parcel.arrivalGarage)?.name;
      for (const driver of drivers) {
        // Création directe, sans `parcelId` : pas de SMS à toute une vague, et le
        // chauffeur n'a pas encore accès à la fiche du colis.
        await tx.notification.create({ data: {
          userId: driver.id, senderName: 'PRO COLIS', type: 'dispatch_offer', priority: 'high',
          title: `Colis à ${driver.distanceKm} km`,
          body: `${[from, to].filter(Boolean).join(' → ')} · ${priceOf(dispatch.parcel)} FCFA. Le premier qui accepte prend la course.`,
          data: { url: '/dashboard' }
        } });
      }
      return tx.parcelDispatch.update({ where: { id: dispatch.id }, data: { round, expiresAt }, include: dispatchInclude });
    }
    return close(tx, dispatch, 'expired');
  }, { timeout: 15_000 });
}

/** Les prix déjà proposés restent acceptables après l'expiration, pas après une annulation. */
async function close(tx, dispatch, status) {
  await tx.parcelDispatchOffer.updateMany({
    where: { dispatchId: dispatch.id, status: { in: status === 'expired' ? ['pending'] : ['pending', 'countered'] } },
    data: { status: status === 'expired' ? 'expired' : 'closed' }
  });
  return tx.parcelDispatch.update({ where: { id: dispatch.id }, data: { status }, include: dispatchInclude });
}

async function ownParcel(tx, user, parcelId) {
  const parcel = await tx.parcel.findFirst({ where: { id: parcelId, senderId: user.id, deletedAt: null }, ...parcelSummary });
  if (!parcel) throw new NotFoundError('Colis introuvable');
  return parcel;
}

/**
 * Lance la recherche, augmente le prix pendant qu'elle tourne, ou la relance
 * après un échec. Répéter la même demande ne crée rien en double.
 */
export async function start(user, parcelId, body = {}) {
  const price = parsePrice(body.price);
  const vehicleType = body.vehicleType ? normalizeVehicleType(body.vehicleType, 'vehicleType') : null;
  const id = await prisma.$transaction(async tx => {
    const { id: ownId } = await ownParcel(tx, user, parcelId);
    // Même ordre que l'attribution (demande puis colis) : pas de blocage croisé.
    const existing = await tx.parcelDispatch.findUnique({ where: { parcelId: ownId }, select: { id: true } });
    if (existing) await tx.$queryRaw`SELECT id FROM parcel_dispatches WHERE id = ${existing.id}::uuid FOR UPDATE`;
    await tx.$queryRaw`SELECT id FROM parcels WHERE id = ${ownId}::uuid FOR UPDATE`;
    const fresh = await ownParcel(tx, user, parcelId);
    if (!stillWaiting(fresh)) throw new ConflictError('Ce colis a déjà un chauffeur ou ne cherche plus de chauffeur');

    const before = priceOf(fresh);
    if (!(price ?? before)) throw new ValidationError([{ path: 'price', message: 'Indiquez le prix proposé' }]);
    const state = await tx.parcelDispatch.findUnique({ where: { parcelId } });
    if (state && !existing) return state.id; // double appui : la première demande suffit
    if (state?.status === 'searching' && price !== null && price < before) {
      throw new ConflictError('Pendant la recherche, le prix ne peut qu’augmenter');
    }
    if (price !== null && price !== before) {
      await tx.parcel.update({ where: { id: parcelId }, data: { price, proposedPrice: price, totalAmount: price } });
    }
    if (state?.status === 'searching') return state.id;

    const place = fresh.departureZone ?? fresh.departureGarage;
    const latitude = Number(place?.latitude ?? NaN), longitude = Number(place?.longitude ?? NaN);
    if (!Number.isFinite(latitude) || !Number.isFinite(longitude)) {
      throw new ValidationError([{ path: 'departureZoneId', message: 'Placez le point de retrait sur la carte' }]);
    }
    const data = { status: 'searching', round: 0, latitude, longitude, vehicleType, expiresAt: null };
    if (!state) return (await tx.parcelDispatch.create({ data: { ...data, parcelId } })).id;
    // Un refus reste un refus tant que le prix n'a pas monté.
    await tx.parcelDispatchOffer.deleteMany({
      where: { dispatchId: state.id, ...((price ?? before) > before ? {} : { status: { not: 'declined' } }) }
    });
    await tx.parcelDispatchOffer.updateMany({ where: { dispatchId: state.id }, data: { round: 0 } });
    return (await tx.parcelDispatch.update({ where: { id: state.id }, data })).id;
  });
  return forClient(await advance(id));
}

export async function read(user, parcelId, { optional = false } = {}) {
  await ownParcel(prisma, user, parcelId);
  const dispatch = await prisma.parcelDispatch.findUnique({ where: { parcelId }, include: dispatchInclude });
  // La fiche consulte la recherche avant même son lancement. Un résultat
  // vide n'est permis qu'après vérification du propriétaire du colis.
  if (optional && !dispatch) return { dispatch: null };
  if (!dispatch) throw new NotFoundError('Demande introuvable');
  return forClient(dispatch.status === 'searching' ? await advance(dispatch.id) : dispatch);
}

/** Recherche à reprendre depuis l'accueil : en cours, ou restée sans chauffeur. */
export async function active(user) {
  const dispatch = await prisma.parcelDispatch.findFirst({
    where: { status: { in: ['searching', 'expired'] }, parcel: { senderId: user.id, status: 'pending', assignedDriverId: null, deletedAt: null } },
    orderBy: { updatedAt: 'desc' }, select: { parcelId: true, status: true }
  });
  return { active: dispatch };
}

export async function stop(user, parcelId) {
  await ownParcel(prisma, user, parcelId);
  return forClient(await prisma.$transaction(async tx => {
    const dispatch = await lockDispatch(tx, { parcelId });
    if (dispatch.status === 'accepted') throw new ConflictError('Un chauffeur a déjà accepté cette course');
    return dispatch.status === 'cancelled' ? dispatch : close(tx, dispatch, 'cancelled');
  }));
}

/** Personne n'a répondu : le même colis devient une annonce libre. */
export async function publish(user, parcelId) {
  await ownParcel(prisma, user, parcelId);
  await prisma.$transaction(async tx => {
    const dispatch = await lockDispatch(tx, { parcelId });
    if (dispatch.status === 'accepted') throw new ConflictError('Un chauffeur a déjà accepté cette course');
    const { count } = await tx.parcel.updateMany({
      where: { id: parcelId, status: 'pending', assignedDriverId: null, deletedAt: null },
      data: { status: 'free', isFreeForBidding: true }
    });
    if (!count) throw new ConflictError('Ce colis ne peut plus être publié');
    await close(tx, dispatch, 'cancelled');
    await tx.parcelEvent.create({ data: { parcelId, status: 'free', description: 'Colis ouvert aux offres chauffeurs',
      userId: user.id, userName: user.fullName, userRole: user.role } });
  });
}

async function assign(tx, dispatch, offer, price, actor) {
  await assertCanAcceptNewDelivery(tx, offer.driverId);
  const { count } = await tx.parcel.updateMany({
    where: { id: dispatch.parcelId, status: 'pending', assignedDriverId: null, deletedAt: null },
    data: { status: 'confirmed', assignedDriverId: offer.driverId, price, proposedPrice: price, totalAmount: price, negotiatedPrice: price }
  });
  if (!count) throw new ConflictError('Cette course n’est plus disponible');
  const now = new Date();
  await tx.parcelDispatchOffer.updateMany({
    where: { dispatchId: dispatch.id, id: { not: offer.id }, status: { in: ['pending', 'countered'] } }, data: { status: 'closed' }
  });
  await tx.parcelDispatchOffer.update({ where: { id: offer.id }, data: { status: 'accepted', respondedAt: now } });
  await tx.parcelEvent.create({ data: { parcelId: dispatch.parcelId, status: 'confirmed', description: 'Course acceptée',
    userId: actor.id, userName: actor.fullName, userRole: actor.role } });
  await tx.auditLog.create({ data: { actorId: actor.id, actorRole: actor.role, action: 'dispatch.accept', entityType: 'parcel',
    entityId: dispatch.parcelId, afterData: { driverId: offer.driverId, price, round: offer.round } } });
  const byDriver = actor.id === offer.driverId;
  await tx.notification.create({ data: {
    userId: byDriver ? dispatch.parcel.senderId : offer.driverId, parcelId: dispatch.parcelId, senderId: actor.id,
    senderName: actor.fullName, type: 'dispatch_accepted', priority: 'high',
    title: byDriver ? 'Chauffeur trouvé' : 'Votre prix est accepté',
    body: byDriver ? `${shortName(offer.driver.fullName)} vient récupérer votre colis pour ${price} FCFA.`
      : `Le client accepte ${price} FCFA. Vous pouvez aller récupérer le colis.`,
    // L'application native s'appuie sur le type. Une PWA fermée a aussi
    // besoin du chemin autorisé pour le rôle qui reçoit la notification.
    data: { parcelId: dispatch.parcelId, url: byDriver ? '/client/colis/' + dispatch.parcelId : '/driver/missions' }
  } });
  return tx.parcelDispatch.update({ where: { id: dispatch.id }, data: { status: 'accepted' }, include: dispatchInclude });
}

export async function acceptCounter(user, parcelId, offerId) {
  await ownParcel(prisma, user, parcelId);
  return forClient(await prisma.$transaction(async tx => {
    const dispatch = await lockDispatch(tx, { parcelId });
    const offer = dispatch.offers.find(item => item.id === offerId);
    if (!offer) throw new NotFoundError('Proposition introuvable');
    if (!['searching', 'expired'].includes(dispatch.status) || offer.status !== 'countered') {
      throw new ConflictError('Cette proposition n’est plus disponible');
    }
    const driver = await tx.user.findFirst({ where: { id: offer.driverId, status: 'active', driverStatus: 'available' }, select: { id: true } });
    if (!driver) throw new ConflictError('Ce chauffeur n’est plus disponible');
    return assign(tx, dispatch, offer, Number(offer.counterPrice), user);
  }));
}

export async function driverOffers(user) {
  const now = new Date();
  const where = { driverId: user.id, status: 'pending', expiresAt: { gt: now }, dispatch: { status: 'searching', parcel: { status: 'pending', deletedAt: null } } };
  const offers = await prisma.parcelDispatchOffer.findMany({
    where, include: { dispatch: { include: { parcel: { select: { ...parcelSummary.select,
      media: { where: { mediaType: 'photo' }, select: { url: true }, orderBy: { createdAt: 'asc' } } } } } } }, orderBy: { expiresAt: 'asc' }
  });
  const unseen = offers.filter(offer => !offer.seenAt).map(offer => offer.id);
  if (unseen.length) await prisma.parcelDispatchOffer.updateMany({ where: { id: { in: unseen } }, data: { seenAt: now } });
  const settings = await dispatchSettings();
  return { pollMs: settings.pollMs, offers: offers.map(offer => forDriver(offer, offer.dispatch.parcel, settings)) };
}

export async function respond(user, offerId, body = {}) {
  if (!['accept', 'decline', 'counter'].includes(body.action)) {
    throw new ValidationError([{ path: 'action', message: 'Action invalide (accept, decline, counter)' }]);
  }
  const counterPrice = body.action === 'counter' ? parsePrice(body.price, true) : null;
  if (body.action !== 'decline' && env.REQUIRE_DRIVER_VERIFICATION &&
      !(await prisma.user.findUnique({ where: { id: user.id }, select: { isVerified: true } }))?.isVerified) {
    throw new ForbiddenError('Votre identité doit être vérifiée pour cette action. Envoyez vos documents d’identité depuis votre profil.');
  }
  const target = await prisma.parcelDispatchOffer.findFirst({ where: { id: offerId, driverId: user.id }, select: { dispatchId: true } });
  if (!target) throw new NotFoundError('Demande introuvable');

  const dispatch = await prisma.$transaction(async tx => {
    const current = await lockDispatch(tx, { id: target.dispatchId });
    const offer = current.offers.find(item => item.id === offerId);
    // Réponse rejouée après une coupure réseau : même résultat, pas d'erreur.
    if (body.action === 'accept' && offer?.status === 'accepted') return current;
    if (current.status === 'accepted') throw new ConflictError('Un autre chauffeur a déjà pris cette course');
    if (current.status !== 'searching' || offer?.status !== 'pending' || offer.expiresAt <= new Date()) {
      throw new ConflictError('Cette demande n’est plus disponible');
    }
    if (body.action === 'accept') {
      const price = priceOf(current.parcel);
      // Le client a pu augmenter le prix : jamais moins que ce qui est affiché.
      if (body.price !== undefined && parsePrice(body.price) > price) throw new ConflictError('Le prix a changé. Vérifiez la demande.');
      return assign(tx, current, offer, price, user);
    }
    await tx.parcelDispatchOffer.update({ where: { id: offer.id }, data: {
      status: body.action === 'decline' ? 'declined' : 'countered', counterPrice, respondedAt: new Date()
    } });
    if (counterPrice) {
      await tx.notification.create({ data: {
        userId: current.parcel.senderId, parcelId: current.parcelId, senderName: 'PRO COLIS', type: 'dispatch_countered', priority: 'high',
        title: 'Un chauffeur propose son prix', body: `${shortName(user.fullName)} propose ${counterPrice} FCFA.`,
        data: { parcelId: current.parcelId, url: '/client/colis/' + current.parcelId }
      } });
    }
    return current;
  });
  // Tous ont refusé : inutile d'attendre la fin du délai.
  if (body.action === 'decline') await advance(dispatch.id);
  return { parcelId: body.action === 'accept' ? dispatch.parcelId : null };
}

function forDriver(offer, parcel, settings) {
  return {
    id: offer.id, price: priceOf(parcel), distanceKm: Number(offer.distanceKm),
    remainingMs: Math.max(0, offer.expiresAt.getTime() - Date.now()), responseMs: settings.responseMs,
    weight: Number(parcel.weight), type: parcel.type, isUrgent: parcel.isUrgent,
    // Ni texte, ni voix, ni vidéo : ils peuvent contenir un numéro.
    photos: (parcel.media ?? []).map(item => item.url),
    from: placeOf(parcel.departureZone, parcel.departureGarage), to: placeOf(parcel.arrivalZone, parcel.arrivalGarage)
  };
}

async function forClient(dispatch) {
  const settings = await dispatchSettings();
  const accepted = dispatch.status === 'accepted' ? dispatch.offers.find(offer => offer.status === 'accepted') : null;
  const person = ({ driver }, full) => ({
    name: full ? driver.fullName : shortName(driver.fullName), photo: driver.profilePhoto,
    isVerified: driver.isVerified, rating: driver.rating === null ? null : Number(driver.rating)
  });
  return { dispatch: {
    parcelId: dispatch.parcelId, status: dispatch.status, round: dispatch.round, vehicleType: dispatch.vehicleType,
    pickup: { latitude: Number(dispatch.latitude), longitude: Number(dispatch.longitude) },
    price: priceOf(dispatch.parcel), pollMs: settings.pollMs, responseMs: settings.responseMs,
    remainingMs: dispatch.expiresAt ? Math.max(0, dispatch.expiresAt.getTime() - Date.now()) : 0,
    offers: dispatch.offers.filter(offer => offer.round > 0).map(offer => ({
      id: offer.id, round: offer.round, status: offer.status, seen: Boolean(offer.seenAt), distanceKm: Number(offer.distanceKm),
      counterPrice: offer.counterPrice === null ? null : Number(offer.counterPrice), ...person(offer, false)
    })),
    driver: accepted ? { id: accepted.driverId, ...person(accepted, true), distanceKm: Number(accepted.distanceKm),
      etaMinutes: await etaMinutes(accepted.distanceKm) } : null
  } };
}

/** Élargit la recherche même si le client a fermé l'app. */
export async function tickDispatch() {
  const due = await prisma.parcelDispatch.findMany({
    where: { status: 'searching', OR: [{ expiresAt: { lte: new Date() } }, { expiresAt: null }] },
    select: { id: true }, orderBy: { updatedAt: 'asc' }, take: 50
  });
  for (const { id } of due) {
    try { await advance(id); } catch (error) { logger.error({ err: error, action: 'dispatch.advance', dispatchId: id }, 'Recherche de chauffeur interrompue'); }
  }
  return due.length;
}

export function startDispatchWorker() {
  let stopped = false, timer;
  const schedule = async () => {
    let wait = TIMINGS_DEFAULTS.dispatchPollMs;
    try { await tickDispatch(); wait = (await dispatchSettings()).pollMs; }
    catch (error) { logger.error({ err: error, action: 'dispatch.tick' }, 'Recherche de chauffeurs indisponible'); }
    if (!stopped) { timer = setTimeout(schedule, wait); timer.unref(); }
  };
  timer = setTimeout(schedule, TIMINGS_DEFAULTS.dispatchPollMs);
  timer.unref();
  return () => { stopped = true; clearTimeout(timer); };
}
