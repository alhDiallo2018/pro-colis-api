import { requireMembership } from '../memberships/service.js';
import { randomInt } from 'node:crypto';
import { PROTECTED_WRITE_KEYS } from '../admin-system-config.controller.js';
import { checkPointStep, managedByPoint, pointStep } from '../parcels/point.js';
import { delegatedDriver, departureDrivers } from '../trips/staff.js';
import { directReservation, issuePickupPin, verifyPickup } from '../trips/pickup-proof.js';
import { checkAssignment, checkVersion, garageOf, prepareStaffParcel, queueCounts,
  monthlyActivity, requireWriter, staffQuery, staffRoles, staffScope, validateGarageLink } from '../parcels/staff.js';
import { channelOf, legacyOnline, lockParcel, parcelAmount, paymentFields,
  recordCashCommission, requireOpen, requirePayer } from '../parcels/payment.js';
import { checkedUrl } from '../../utils/business-webhooks.js';
import { SITE_KEYS, publicSiteConfig } from '../../utils/site-config.js';
import { once, validateRequestId } from '../reliability/idempotency.js';
import { saveMedia } from '../reliability/media.js';
import { notifyRouteAlerts } from '../experience/alerts.service.js';
import { rememberRoute, saveExistingRoute, scheduleRoute } from '../trips/templates.service.js';
import { registeredTransport, startJourneyLive, updateJourneyLive, stopJourneyLive, liveJourneys } from '../trips/live.service.js';
import { normalizeItinerary, assertSegmentCapacity } from '../trips/itinerary.js';
import { VEHICLE_TYPES, normalizeVehicleType, vehicleTypeFilter } from '../../utils/vehicle-types.js';
import { coordinate, discoverDrivers, discoverDriverMap, distanceKm } from '../drivers/discovery.service.js';
import { resolveZoneRef } from '../zones/zone.controller.js';
import bcrypt from 'bcryptjs';
import { env } from '../../config/env.js';
import { publicAndroidUpdatePolicy } from '../../config/app-update.js';
import { userSearchWhere } from '../../utils/user-search.js';
import * as supportChat from '../support/chat.service.js';
import { prisma } from '../../config/prisma.js';
import { logger } from '../../config/logger.js';
import { fail, ok } from '../../utils/api-response.js';
import { computeEta } from '../../utils/eta-calculator.js';
import { readEtaConfig } from '../../utils/eta-config.js';
import { readTimingsConfig, TIMINGS_DEFAULTS } from '../../utils/timings-config.js';
import { readLimitsConfig } from '../../utils/limits-config.js';
import { readBrandingConfig } from '../../utils/branding-config.js';
import { detectAnomalies } from '../../utils/anomaly-detector.js';
import { readAnomalyConfig } from '../../utils/anomaly-config.js';
import {
  countAnomaliesSince,
  journalizeAnomalies
} from '../../utils/anomaly-journal.js';
import {
  applyWhatsAppCallback,
  countWhatsAppStatuses
} from '../../utils/whatsapp-journal.js';
import { askAssistant, isAiAssistantConfigured } from '../../utils/ai-assistant.js';
import { readAiAssistantConfig, invalidateAiAssistantConfigCache } from '../../utils/ai-assistant-config.js';
import { invalidateConsolidationConfigCache } from '../../utils/consolidation-config.js';
import { invalidateFraudConfigCache } from '../../utils/fraud-config.js';
import { scoreBids } from '../../utils/driver-scoring.js';
import { readDriverScoringConfig } from '../../utils/driver-scoring-config.js';
import { computePromiseSlots } from '../../utils/promise-time.js';
import {
  quoteInternationalShipment,
  loadInternationalPricingConfig,
  SUPPORTED_CURRENCIES
} from '../../utils/international-pricing.js';
import { loadPaydunyaConfig } from '../../utils/paydunya-config.js';
import { quoteInsurance } from '../../utils/insurance-quote.js';
import { generateReferralCode } from '../../utils/referral-rewards.js';
import { planReferralClaim } from '../../utils/referral-claim-service.js';
import { planInsuranceSubscription } from '../../utils/insurance-subscription-service.js';
import { planReferralTrigger } from '../../utils/referral-trigger-service.js';
import { sendParcelStatusWhatsApp } from '../../utils/whatsapp.js';
import { dispatchShipmentEvent } from '../../utils/shipment-webhook-service.js';
import { aggregateShipperStats } from '../../utils/business-shipper-stats.js';
import { matchesTransport } from '../../utils/transport-search.js';
import { nextPickupWindow, pickupDeadline, supportsPickup, parseExpressParcel } from '../trips/pickup.js';
import { assignSegmentStops } from '../../utils/transit-offer-stops.js';
import { optimizeTour } from '../../utils/tour-optimizer.js';
import { estimateShipping as estimateInternationalShipping } from '../../utils/international-carriers.js';
import { buildTextPdf, suggestTruncate } from '../../utils/invoice-pdf.js';
import {
  initiateHandover as svcInitiateHandover,
  confirmHandover as svcConfirmHandover,
  cancelHandover as svcCancelHandover,
  listParcelHandovers as svcListHandovers,
  serializeHandover
} from '../parcels/handover.service.js';
import {
  createBatch as svcCreateBatch,
  attachParcels as svcAttachBatchParcels,
  detachParcel as svcDetachBatchParcel,
  closeBatch as svcCloseBatch,
  getBatch as svcGetBatch,
  listBatches as svcListBatches,
  serializeBatch
} from '../parcels/shipment-batch.service.js';
import {
  createParcelCustoms as svcCreateCustoms,
  updateParcelCustoms as svcUpdateCustoms,
  getParcelCustoms as svcGetCustoms,
  signParcelCustoms as svcSignCustoms,
  serializeCustoms
} from '../parcels/customs.service.js';
import { generateApiKey } from '../../utils/api-key-generator.js';
import { hashApiSecret } from '../../utils/api-key-auth.js';
import { invalidatePartnersCache } from '../../utils/shipment-webhook-service.js';
import { buildPilotMetrics } from '../../utils/pilot-metrics.js';
import { isBrevoConfigured, sendNotificationEmail, sendNotificationSms, sendOtpSms } from '../../utils/brevo.js';
import { assertCanAcceptNewDelivery, calculateCommission, calculateCommissionSync, canAcceptNewDeliveries, deductCashCommission, getCfaPerPoint, getCommitmentFee, getDebtLimit, getDeliveryPoints, settleCommissionDebtFromWallet } from '../../utils/commission.js';
import { assertClientCanCreateParcel, getClientDebtLimit, getClientPenaltyDebtTotal, isClientDebtLimitReached } from '../../utils/client-debt.js';
import { ConflictError, ForbiddenError, NotFoundError, ParcelAlreadyCancelledError, ValidationError, normalizeError } from '../../utils/errors.js';
import {
  applyCancellation,
  computeCancellation,
  executeCancellationRefund,
  selectableCancellationReasons,
  serializeCancellationMobile,
  serializeCancellationWeb,
  validateCancellationConfigCoherence,
  validateCancellationConfigValue
} from '../../utils/cancellation.js';
import {
  serializeAdvertisement,
  serializeAdvertisementOffer,
  serializeAuditLog,
  serializeBid,
  serializeDriverLocation,
  serializeDriverWalletTransaction,
  serializeGarage,
  serializeParcel,
  serializeParcelEvent,
  serializePayment,
  serializePublicBid,
  serializePublicParcelEvent,
  isStaff,
  serializePublicDriver,
  serializePublicFreeParcel,
  serializePublicTrackingParcel,
  serializeScoreTransaction,
  serializeUser
} from '../../utils/mobile-serializers.js';
import { getPagination, paginationMeta } from '../../utils/pagination.js';
import { cleanPhone, phoneSearchVariants } from '../../utils/phone-normalizer.js';
import { generateTrackingNumber } from '../../utils/tracking-number.js';
import { attemptDisbursement, createWithdrawalTransaction, setWithdrawalTransactionStatus, toClientWithdrawalStatus } from '../../utils/withdrawal-flow.js';
import { createPaydunyaPayment } from '../paydunya.controller.js';

// Relations a charger des qu'un chauffeur est renvoye au client : le vehicule
// vit dans sa propre table, il est absent de la reponse sans cet include et
// les ecrans affichent « plaque non renseignee » alors qu'elle existe.
const driverInclude = {
  garage: true,
  vehicles: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'desc' },
    take: 1
  }
};

// Whitelist Prisma pour les endpoints publics de chauffeurs : meme en cas
// d'erreur de serialisation, la requete ne remonte jamais les colonnes
// sensibles (email, phone, address, gender, lastLogin, lastActiveAt, ...).
const publicDriverSelect = {
  id: true,
  fullName: true,
  profilePhoto: true,
  city: true,
  region: true,
  driverStatus: true,
  isVerified: true,
  rating: true,
  completedDeliveries: true
};

const publicDriverDetailSelect = {
  ...publicDriverSelect,
  totalDeliveries: true,
  vehicles: {
    where: { deletedAt: null },
    orderBy: { createdAt: 'desc' },
    take: 1,
    select: { model: true, type: true, capacity: true }
  }
};

// Le vehicule etant une table a part, les formulaires admin qui envoient
// `vehiclePlate` / `vehicleModel` doivent ecrire ici : sans cela ces champs
// etaient silencieusement ignores et l'admin croyait avoir enregistre.
async function syncDriverVehicle(client, user, body) {
  const plateNumber = (body.vehiclePlate || '').trim();
  const model = (body.vehicleModel || '').trim();
  const type = body.vehicleType ? normalizeVehicleType(body.vehicleType, 'body.vehicleType') : '';
  const hasCapacity = body.vehicleCapacity !== undefined && body.vehicleCapacity !== null;

  if (!plateNumber && !model && !type && !hasCapacity) return;

  const existing = await client.vehicle.findFirst({
    where: { driverId: user.id, deletedAt: null },
    orderBy: { createdAt: 'desc' }
  });

  if (plateNumber) {
    const clash = await client.vehicle.findFirst({
      where: { plateNumber, deletedAt: null, NOT: { driverId: user.id } }
    });
    if (clash) {
      throw new ConflictError('Cette plaque est deja attribuee a un autre vehicule');
    }
  }

  if (existing) {
    await client.vehicle.update({
      where: { id: existing.id },
      data: cleanUndefined({
        plateNumber: plateNumber || undefined,
        model: model || undefined,
        type: type || undefined,
        capacity: hasCapacity ? Number(body.vehicleCapacity) || 0 : undefined
      })
    });
    return;
  }

  if (plateNumber && model) {
    await client.vehicle.create({
      data: {
        plateNumber,
        model,
        type: type || 'van',
        capacity: hasCapacity ? Number(body.vehicleCapacity) || 0 : 0,
        garageId: user.garageId || null,
        driverId: user.id
      }
    });
  }
}

// Qui a pose le dernier prix. Le bouton "Accepter" n'appartient qu'au camp
// d'en face : on ne valide jamais son propre montant.
function lastOfferSide(bid) {
  if (bid?.lastOfferBy) return bid.lastOfferBy;
  const history = Array.isArray(bid?.negotiationMessages) ? bid.negotiationMessages : [];
  const last = history.length ? history[history.length - 1] : null;
  return last?.fromUserRole === 'client' ? 'client' : 'driver';
}

// Une offre n'engage que si le colis attend encore un chauffeur. Le verrou
// empêche deux acceptations simultanées ; une offre ancienne ne peut pas
// ranimer un colis annulé, en route ou déjà livré.
async function lockOpenBid(tx, parcelId, bidId) {
  const parcel = await lockParcel(tx, parcelId);
  if (parcel.assignedDriverId || !['pending', 'free', 'negotiating'].includes(parcel.status)) {
    throw new ConflictError('Ce colis n’est plus disponible.');
  }
  const bid = await tx.bid.findFirst({
    where: { id: bidId, parcelId },
    include: { parcel: true, driver: true, negotiationMessages: { orderBy: { createdAt: 'asc' } } }
  });
  if (!bid) throw new NotFoundError('Offre introuvable');
  if (!['pending', 'countered'].includes(bid.status)) throw new ConflictError('Cette offre n’est plus en cours.');
  return bid;
}

const parcelInclude = {
  departureGarage: true,
  arrivalGarage: true,
  departureZone: true,
  arrivalZone: true,
  // ✅ CORRECTION : driver remplacé par assignedDriver
  assignedDriver: { 
    include: { 
      garage: true,
      vehicles: {
        where: { deletedAt: null },
        orderBy: { createdAt: 'desc' },
        take: 1,
        select: { type: true }
      }
    } 
  },
  bids: { 
    include: { 
      driver: { include: { vehicles: { where: { deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 1, select: { type: true } } } },
      negotiationMessages: {
        orderBy: { createdAt: 'asc' }
      }
    },
    orderBy: { createdAt: 'desc' } 
  },
  events: { orderBy: { createdAt: 'asc' } },
  media: { orderBy: { createdAt: 'asc' } },
  // ✅ NOUVEAU : Inclure les relations de proposition
  proposedDriver: { select: { id: true, fullName: true, phone: true, profilePhoto: true } },
  // Fil de la proposition directe : le dernier prix et son commentaire sont
  // affiches dans les listes des deux camps.
  negotiationMessages: { orderBy: { createdAt: 'asc' } },
  // assignedDriver déjà inclus ci-dessus avec garage
};

// Les files cash affichent aussi le trajet du colis. Charger uniquement les
// deux garages évite le graphe complet (offres, événements, médias) de
// parcelInclude sur chaque ligne de paiement.
const cashPaymentInclude = {
  user: true,
  parcel: {
    include: {
      departureGarage: true,
      arrivalGarage: true
    }
  }
};

const ACTIVE_PARCEL_STATUSES = ['pending', 'free', 'confirmed', 'picked_up', 'in_transit', 'arrived', 'out_for_delivery'];
const CASH_PAYMENT_STATUSES = ['processing', 'completed', 'failed'];

// Le GPS du chauffeur n'a de sens que pendant le transport reel du colis :
// avant la prise en charge rien n'a encore bouge, et apres la livraison la
// position cesse d'etre « live ». L'historique reste en base mais n'est plus
// expose comme position active.
const GPS_LIVE_PARCEL_STATUSES = ['picked_up', 'in_transit', 'arrived', 'out_for_delivery'];

function decimal(value, fallback = null) {
  if (value === undefined || value === null || value === '') return fallback;
  return String(value);
}

function number(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback;
  return Number(value);
}

function cleanUndefined(data) {
  return Object.fromEntries(Object.entries(data).filter(([, value]) => value !== undefined));
}

async function getConfigValue(key, fallback) {
  const row = await prisma.systemConfig.findUnique({ where: { key } });
  return row?.value != null ? row.value : fallback;
}

async function notifyAdmins(tx, type, title, body, data = {}) {
  const admins = await tx.user.findMany({
    where: {
      role: { 
        in: [
          'super_admin', 
          'admin', 
          'support_technique', 
          'support_commercial',
          'support'
        ] 
      },
      status: 'active'
    },
    select: { id: true, email: true, phone: true }
  });
  
  if (admins.length === 0) return;

  const notifs = admins.map((a) =>
    tx.notification.create({ 
      data: { 
        userId: a.id, 
        type, 
        title, 
        body, 
        data 
      } 
    })
  );
  await Promise.all(notifs);

  if (isBrevoConfigured()) {
    for (const admin of admins) {
      if (admin.email) {
        sendNotificationEmail({ 
          email: admin.email, 
          subject: title, 
          message: body 
        }).catch(() => {});
      }
      if (admin.phone) {
        const smsContent = body.length > 300 
          ? `[Admin] ${title}: ${body.substring(0, 300)}...` 
          : `[Admin] ${title}: ${body}`;
        sendNotificationSms({ 
          phone: admin.phone, 
          message: smsContent, 
          tag: type 
        }).catch(() => {});
      }
    }
  }
}

async function notifySupportTeam(tx, title, body, data = {}, senderId, senderName) {
  const supportUsers = await tx.user.findMany({
    where: {
      role: { 
        in: ['support_technique', 'support_commercial', 'super_admin', 'admin', 'support'] 
      },
      status: 'active'
    },
    select: { id: true, email: true, phone: true }
  });

  if (supportUsers.length === 0) return;

  const notifs = supportUsers.map((user) =>
    tx.notification.create({
      data: {
        userId: user.id,
        senderId: senderId || null,
        senderName: senderName || 'PRO COLIS',
        type: 'support_message',
        title,
        body,
        data,
        priority: 'high'
      }
    })
  );
  await Promise.all(notifs);

  if (isBrevoConfigured()) {
    for (const user of supportUsers) {
      if (user.email) {
        sendNotificationEmail({ 
          email: user.email, 
          subject: title, 
          message: body 
        }).catch(() => {});
      }
      if (user.phone) {
        sendNotificationSms({ 
          phone: user.phone, 
          message: body, 
          tag: 'support' 
        }).catch(() => {});
      }
    }
  }
}

function handle(action, fn) {
  return async (req, res) => {
    try {
      return await fn(req, res);
    } catch (error) {
      const normalized = normalizeError(error);
      const log = !normalized || (normalized.statusCode || 500) >= 500
        ? req.log.error.bind(req.log)
        : req.log.warn.bind(req.log);
      log(
        {
          error,
          action,
          userId: req.user?.id,
          role: req.user?.role,
          requestId: req.requestId
        },
        `Mobile endpoint failed: ${action}`
      );

      return fail(res, {
        status: normalized?.statusCode || 500,
        message:
          normalized?.publicMessage ||
          (env.NODE_ENV === 'production' ? 'Operation impossible' : error.message),
        code: normalized?.code || 'INTERNAL_ERROR',
        details: normalized?.details || []
      });
    }
  };
}

function parcelAccessWhere(user, parcelId) {
  if (staffRoles.includes(user.role)) return { id: parcelId, ...staffScope(user) };
  if (user.role === 'client') return { id: parcelId, senderId: user.id };
  if (user.role === 'driver') {
    return {
      id: parcelId,
      OR: [
        { assignedDriverId: user.id },
        { proposedDriverId: user.id }
      ]
    };
  }
  return { id: parcelId, senderId: '__none__' };
}

function parcelReadAccessWhere(user, parcelId) {
  if (user.role !== 'client') return parcelAccessWhere(user, parcelId);

  const ownership = [{ senderId: user.id }];
  if (user.phone) ownership.push({ receiverPhone: user.phone });

  return {
    id: parcelId,
    OR: ownership
  };
}

async function findAccessibleParcel(user, parcelId) {
  const parcel = await prisma.parcel.findFirst({
    where: { ...parcelAccessWhere(user, parcelId), deletedAt: null },
    include: parcelInclude
  });
  if (!parcel) throw new NotFoundError('Colis introuvable');
  return parcel;
}

async function findReadableParcel(user, parcelId) {
  const parcel = await prisma.parcel.findFirst({
    where: { ...parcelReadAccessWhere(user, parcelId), deletedAt: null },
    include: parcelInclude
  });
  if (!parcel) throw new NotFoundError('Colis introuvable');
  return parcel;
}

async function findAccessibleParcelForDriver(user, parcelId) {
  const parcel = await prisma.parcel.findFirst({
    where: {
      id: parcelId,
      deletedAt: null
    },
    include: parcelInclude
  });

  if (!parcel) throw new NotFoundError('Colis introuvable');

  const isAssigned = parcel.assignedDriverId === user.id;
  const isProposed = parcel.proposedDriverId === user.id && ['pending', 'countered'].includes(parcel.proposalStatus);
  const hasBid = parcel.bids?.some(bid => bid.driverId === user.id);
  const isFree = parcel.status === 'free';

  if (isAssigned || isProposed || hasBid || isFree) {
    return parcel;
  }

  throw new NotFoundError('Colis introuvable');
}

async function audit(tx, req, { action, entityType, entityId, beforeData, afterData }) {
  await tx.auditLog.create({
    data: {
      actorId: req.user?.id,
      actorRole: req.user?.role,
      action,
      entityType,
      entityId,
      beforeData,
      afterData,
      ipAddress: req.ip,
      userAgent: req.headers['user-agent'],
      requestId: req.requestId
    }
  });
}

async function notify(tx, { userId, parcelId, bidId, senderId, senderName = 'PRO COLIS', type, title, body, data = {}, priority = 'normal' }) {
  if (!userId) return null;

  const user = await tx.user.findUnique({
    where: { id: userId },
    select: { email: true, phone: true }
  });

  const notification = await tx.notification.create({
    data: { userId, parcelId, bidId, senderId, senderName, type, title, body, data, priority }
  });

  if (isBrevoConfigured() && user) {
    if (user.email) {
      sendNotificationEmail({ email: user.email, subject: title, message: body }).catch(() => { });
    }
    if (user.phone) {
      const smsContent = body.length > 300 ? `${title}: ${body.substring(0, 300)}...` : `${title}: ${body}`;
      sendNotificationSms({ phone: user.phone, message: smsContent, tag: type }).catch(() => { });
    }
  }

  return notification;
}

async function assertDriverVerified(req) {
  if (!env.REQUIRE_DRIVER_VERIFICATION) return;
  const me = await prisma.user.findUnique({ where: { id: req.user.id }, select: { isVerified: true } });
  if (!me?.isVerified) {
    throw new ForbiddenError(
      "Votre identité doit être vérifiée pour cette action. Envoyez vos documents d'identité depuis votre profil."
    );
  }
}

function statusDescription(status) {
  return {
    pending: 'Colis cree',
    free: 'Colis ouvert aux offres chauffeurs',
    proposal_sent: 'Proposition envoyée au chauffeur',
    negotiating: 'Négociation en cours',
    confirmed: 'Colis confirme',
    picked_up: 'Colis ramasse',
    in_transit: 'Colis en transit',
    arrived: 'Colis arrive a la zone destination',
    out_for_delivery: 'Colis en livraison finale',
    delivered: 'Livraison confirmee',
    cancelled: 'Colis annule'
  }[status] || 'Statut mis a jour';
}

// Les propositions, offres et annulations ont leurs propres transactions.
// Après commit, signaler aussi ces changements au seul expéditeur abonné,
// sans rejouer les autres effets métier du parcours chauffeur.
async function notifyBusinessStatus(parcelOrId) {
  try {
    const parcel = typeof parcelOrId === 'string'
      ? await prisma.parcel.findUnique({ where: { id: parcelOrId }, include: parcelInclude })
      : parcelOrId;
    if (!parcel?.senderId) return;
    await dispatchShipmentEvent({
      type: parcel.status === 'cancelled' ? 'shipment.cancelled' : 'shipment.updated',
      parcel, ownerOnly: true
    });
  } catch (error) {
    logger.error({ err: error, component: 'business-status' }, 'Notification de suivi non enregistrée');
  }
}

// Le circuit de guichet n'est activé que par cette route authentifiée.
// Le paramètre séparé empêche un corps de requête chauffeur de l'activer.
export const pointParcelStep = handle('parcel.point', async (req, res) => {
  requireWriter(req.user);
  const step = pointStep(req.body.action);
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  const result = await changeParcelStatus(req, parcel, step.status, { description: step.description }, step);
  return ok(res, { message: step.description, data: { parcel: serializeParcel(result.parcel, { viewer: req.user }) } });
});

async function changeParcelStatus(req, parcel, status, extra = {}, point = null) {
  // Garde défensive : le passage au statut « annulé » est réservé au moteur
  // central d'annulation (`runParcelCancellation`). Aucun appelant ne doit
  // contourner pénalité/remboursement/snapshot par un simple changement de statut.
  if (status === 'cancelled') {
    throw new ConflictError('L’annulation doit passer par le moteur d’annulation.');
  }

  const previousStatus = parcel.status;
  const result = await prisma.$transaction(async (tx) => {
    if (req.user.role === 'driver' && (!parcel.pickupDate || ['confirmed', 'picked_up'].includes(status))) {
      const pickupError = await verifyPickup(tx, parcel, req.user.id, status, req.body.pickupPin);
      if (pickupError) return { pickupError };
    }
    if (staffRoles.includes(req.user.role)) {
      // Deux agents peuvent ouvrir la même mission. Relire sous verrou avant
      // toute affectation et ne jamais court-circuiter la preuve de livraison.
      const fresh = await lockParcel(tx, parcel.id);
      checkVersion(fresh, req.body.updatedAt ?? parcel.updatedAt.toISOString());
      if (point) {
        const pickupError = await checkPointStep(tx, req.user, fresh, point, req.body.otp);
        if (pickupError) return { pickupError };
      } else {
        await checkAssignment(tx, req.user, fresh, extra.driverId);
      }
    }
    const updated = await tx.parcel.update({
      where: { id: parcel.id },
      data: cleanUndefined({
        status,
        pickupDate: status === 'picked_up' ? new Date() : undefined,
        deliveryDate: status === 'delivered' ? new Date() : undefined,
        signatureUrl: extra.signatureUrl,
        assignedDriverId: extra.driverId || undefined
      }),
      include: parcelInclude
    });

    if (status === 'delivered') await recordCashCommission(tx, updated);
    const driverId = updated.assignedDriverId;
    if (driverId && parcel.status !== status) {
      if (status === 'delivered') {
        await tx.user.update({
          where: { id: driverId },
          data: {
            completedDeliveries: { increment: 1 },
            totalDeliveries: { increment: 1 }
          }
        });
      }
    }

    const event = await tx.parcelEvent.create({
      data: {
        parcelId: parcel.id,
        status,
        description: extra.description || statusDescription(status),
        location: extra.location,
        locationLat: decimal(extra.locationLat),
        locationLng: decimal(extra.locationLng),
        photoUrl: extra.photoUrl,
        userId: req.user.id,
        userName: req.user.fullName,
        userRole: req.user.role,
        metadata: point
          ? { managementMode: 'point', action: point.action, garageId: parcel[point.side] }
          : { notes: extra.notes, reason: extra.reason }
      }
    });

    await audit(tx, req, {
      action: point ? 'parcel.point.' + point.action : 'parcel.status_update',
      entityType: 'parcel',
      entityId: parcel.id,
      beforeData: { status: parcel.status },
      afterData: { status }
    });

    await notify(tx, {
      userId: updated.senderId,
      parcelId: updated.id,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: status === 'delivered' ? 'delivery_confirmed' : 'parcel_status',
      title: point?.description ?? statusDescription(status),
      body: `Votre colis ${updated.trackingNumber} : ${point?.description ?? statusDescription(status)}.`,
      data: { trackingNumber: updated.trackingNumber, status }
    });

    if (extra.driverId) {
      await notify(tx, {
        userId: extra.driverId,
        parcelId: updated.id,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'driver_assigned',
        title: 'Nouveau colis assigné',
        body: `Le colis ${updated.trackingNumber} vous a été assigné${updated.arrivalGarage?.name ? ` (destination ${updated.arrivalGarage.name})` : ''}.`,
        data: { trackingNumber: updated.trackingNumber, parcelId: updated.id },
        priority: 'high'
      });
    }

    // L'inclusion Prisma précède l'écriture du reçu. Le renvoyer dès le dépôt.
    if (point) updated.events.push(event);
    return { parcel: updated, event };
  });

  if (result.pickupError) throw new ConflictError(result.pickupError);
  if (point?.action === 'receive') {
    try {
      await deliverPinAutoSend(result.parcel, true);
    } catch (error) {
      (req.log ?? logger).warn({ error, parcelId: parcel.id }, 'Envoi du code de retrait indisponible');
    }
  }
  // Post-commit hooks — fire-and-forget. On ne bloque JAMAIS la réponse
  // métier sur ces side-effects : WhatsApp indisponible, partenaire down ou
  // parrain introuvable ne doivent pas faire échouer la livraison.
  runPostStatusHooks({ parcel: result.parcel, previousStatus, newStatus: status }).catch((error) => {
    (req.log ?? logger).warn(
      { error, component: 'post-status-hooks', parcelId: result.parcel.id, status },
      'Post-status hook failed'
    );
  });

  return result;
}

/**
 * Side-effects déclenchés APRÈS un changement de statut colis :
 *  - notification WhatsApp au destinataire,
 *  - webhook signé vers les partenaires e-commerce,
 *  - trigger du bonus parrainage si l'expéditeur est un filleul et qu'il
 *    vient de boucler sa première livraison.
 *
 * Non bloquant, isolé par Promise.allSettled : un échec d'un hook ne
 * fait pas tomber les autres.
 */
async function runPostStatusHooks({ parcel, previousStatus, newStatus }) {
  if (previousStatus === newStatus) return;

  await Promise.allSettled([
    // 1. WhatsApp au destinataire (si template routé).
    sendParcelStatusWhatsApp({
      phone: parcel.receiverPhone,
      trackingNumber: parcel.trackingNumber,
      status: newStatus,
      recipientName: parcel.receiverName
    }),
    // 2. Webhook partenaires e-commerce. Le type d'événement est dérivé.
    dispatchShipmentEvent({
      type:
        newStatus === 'delivered'
          ? 'shipment.delivered'
          : newStatus === 'cancelled'
            ? 'shipment.cancelled'
            : 'shipment.updated',
      parcel
    }),
    // 3. Bonus parrainage à la première livraison de l'expéditeur.
    newStatus === 'delivered' && parcel.senderId
      ? maybeTriggerReferralBonus(parcel.senderId)
      : Promise.resolve(null),
    // 4. POLISH-5 — Envoi automatique du code PIN de livraison au destinataire
    //    au passage `out_for_delivery`. Le driver scannera/saisira ce code dans
    //    confirm_delivery_screen ; le code est immuable pour toute la vie du colis
    //    (getOrCreateDeliveryCode) : déjà envoyé n'est pas re-généré.
    newStatus === 'out_for_delivery'
      ? deliverPinAutoSend(parcel).catch(() => null)
      : Promise.resolve(null)
  ]);
}

async function deliverPinAutoSend(parcel, atPoint = false) {
  if (!parcel?.id || !parcel?.receiverPhone) return;
  const { code, phone } = await getOrCreateDeliveryCode(parcel.id, parcel.receiverPhone, atPoint);
  if (!code || !phone) return;
  const message = `PRO COLIS — code de remise de votre colis ${parcel.trackingNumber ?? ''} : ${code}. Communiquez-le ${atPoint ? 'au guichet lors du retrait' : 'au chauffeur à la livraison'}.`;
  if (isBrevoConfigured()) {
    sendNotificationSms({ phone, message, tag: 'delivery_pin' }).catch(() => { });
  }
  // WhatsApp template `out_for_delivery` est déjà envoyé plus haut : on évite
  // le doublon. Le SMS reste indispensable pour les destinataires non WhatsApp.
}

/**
 * Vérifie si l'expéditeur a été parrainé (ligne Referral pending) et si
 * c'est sa première livraison réussie → bascule le Referral en
 * `triggered` et persiste les bonus.
 *
 * Le crédit effectif au wallet est délégué à un job administratif
 * (V1.5) — les montants sont déjà persistés dans la ligne Referral pour
 * auditabilité.
 */
async function maybeTriggerReferralBonus(referreeUserId) {
  try {
    const referral = await prisma.referral.findUnique({ where: { referreeId: referreeUserId } });
    if (!referral || referral.status !== 'pending') return null;

    const referreeSuccessfulDeliveries = await prisma.parcel.count({
      where: { senderId: referreeUserId, status: 'delivered' }
    });

    const plan = planReferralTrigger({ referral, referreeSuccessfulDeliveries });
    if (!plan.shouldTrigger) return null;

    return prisma.referral.update({ where: { id: referral.id }, data: plan.payload });
  } catch (error) {
    logger.warn(
      { error, component: 'referral-trigger', referreeUserId },
      "Trigger parrainage impossible"
    );
    return null;
  }
}

async function scoreSnapshot(userId) {
  const score = await prisma.score.upsert({
    where: { userId },
    update: {},
    create: { userId }
  });
  const transactions = await prisma.scoreTransaction.findMany({
    where: { userId },
    orderBy: { createdAt: 'desc' },
    take: 20
  });
  return { score, transactions };
}

// ============================================================
// PROFIL
// ============================================================

export const updateProfile = handle('profile.update', async (req, res) => {
  const allowed = ['fullName', 'email', 'phone', 'address', 'city', 'region', 'gender', 'driverStatus', 'garageId', 'profilePhoto'];
  const data = cleanUndefined(Object.fromEntries(allowed.map((key) => [key, req.body[key]])));

  // La zone fixe le périmètre de consultation des justificatifs et des colis :
  // personne ne modifie sa propre affectation depuis son profil.
  if (req.user.role !== 'super_admin' && data.garageId !== undefined && data.garageId !== req.user.garageId) {
    throw new ForbiddenError('Seul un gestionnaire autorisé peut modifier votre affectation.');
  }

  const user = await prisma.user.update({
    where: { id: req.user.id },
    data,
    include: { garage: true }
  });

  return ok(res, { message: 'Profil mis a jour', data: { user: serializeUser(user) } });
});

export const deleteAccount = handle('users.deleteAccount', async (req, res) => {
  const timestamp = new Date();

  await prisma.$transaction([
    prisma.user.update({
      where: { id: req.user.id },
      data: {
        status: 'deleted',
        deletedAt: timestamp
      }
    }),
    prisma.refreshToken.updateMany({
      where: { userId: req.user.id, revokedAt: null },
      data: { revokedAt: timestamp }
    }),
    prisma.auditLog.create({
      data: {
        actorId: req.user.id,
        actorRole: req.user.role,
        action: 'user.deleteAccount',
        entityType: 'user',
        entityId: req.user.id,
        ipAddress: req.ip,
        userAgent: req.get('user-agent'),
        requestId: req.requestId
      }
    })
  ]);

  return ok(res, { message: 'Compte supprime' });
});

export const updateProfilePhoto = handle('users.updateProfilePhoto', async (req, res) => {
  const { profilePhoto } = req.body;

  if (!profilePhoto) {
    throw new ValidationError([{ path: 'body.profilePhoto', message: 'La photo de profil est requise' }]);
  }

  const user = await prisma.user.update({
    where: { id: req.user.id },
    data: { profilePhoto },
    include: { garage: true }
  });

  return ok(res, { message: 'Photo de profil mise a jour', data: { user: serializeUser(user) } });
});

export const updatePin = handle('users.updatePin', async (req, res) => {
  const { currentPin, newPin } = req.body;
  if (!/^\d{6}$/.test(newPin || '')) {
    throw new ValidationError([{ path: 'body.newPin', message: 'Le code PIN doit contenir exactement 6 chiffres' }]);
  }
  if (!req.user.pinHash || !(await bcrypt.compare(currentPin || '', req.user.pinHash))) {
    throw new ForbiddenError('Code PIN actuel incorrect');
  }
  await prisma.user.update({ where: { id: req.user.id }, data: { pinHash: await bcrypt.hash(newPin, 12) } });
  return ok(res, { message: 'Code PIN mis a jour' });
});

export const userStats = handle('users.stats', async (req, res) => {
  const parcelWhere =
    req.user.role === 'driver'
      ? { assignedDriverId: req.user.id, deletedAt: null }
      : req.user.role === 'admin'
        ? { ...staffScope(req.user), deletedAt: null }
        : { senderId: req.user.id, deletedAt: null };

  const [totalParcels, activeParcels, deliveredParcels, pendingBids, unreadNotifications, score] = await Promise.all([
    prisma.parcel.count({ where: parcelWhere }),
    prisma.parcel.count({ where: { ...parcelWhere, status: { in: ACTIVE_PARCEL_STATUSES } } }),
    prisma.parcel.count({ where: { ...parcelWhere, status: 'delivered' } }),
    req.user.role === 'driver'
      ? prisma.bid.count({ where: { driverId: req.user.id, status: 'pending' } })
      : prisma.bid.count({ where: { parcel: { senderId: req.user.id }, status: 'pending' } }),
    prisma.notification.count({ where: { userId: req.user.id, isRead: false } }),
    prisma.score.findUnique({ where: { userId: req.user.id } })
  ]);

  return ok(res, {
    message: 'Stats personnelles',
    data: {
      stats: {
        totalParcels,
        activeParcels,
        deliveredParcels,
        pendingBids,
        unreadNotifications,
        scoreBalance: score?.points || 0
      }
    }
  });
});

// Le filtrage propriétaire est imposé côté serveur ; un userId fourni par le
// mobile ne doit jamais permettre de consulter les dettes d'un autre compte.
// `handle` enveloppe aussi cet accès BD dans le try/catch avec journalisation.
export const clientDebts = handle('client.debts', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const status = req.query.status;
  if (status && !['pending', 'partially_paid', 'paid'].includes(status)) {
    throw new ValidationError([{ path: 'query.status', message: 'Statut de dette invalide' }]);
  }
  const where = cleanUndefined({ userId: req.user.id, status });
  // Le total dû reste global, indépendamment du filtre et de la page affichés.
  const snapshot = await prisma.$transaction(async (tx) => {
    const [total, debts, totalDebt, debtLimit] = await Promise.all([
      tx.clientPenaltyDebt.count({ where }),
      tx.clientPenaltyDebt.findMany({
        where, skip, take: limit,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        include: { parcel: { select: { trackingNumber: true } } }
      }),
      getClientPenaltyDebtTotal(tx, req.user.id),
      getClientDebtLimit(tx)
    ]);
    return { total, debts, totalDebt, debtLimit };
  }, { isolationLevel: 'RepeatableRead' });
  return ok(res, {
    message: 'Mes dettes',
    data: {
      debts: snapshot.debts.map((debt) => ({
        id: debt.id, parcelId: debt.parcelId,
        trackingNumber: debt.parcel.trackingNumber,
        reference: debt.reference, reason: debt.reason,
        amount: Number(debt.amount), remaining: Number(debt.remaining),
        status: debt.status, createdAt: debt.createdAt,
        settledAt: debt.settledAt, updatedAt: debt.updatedAt
      })),
      summary: {
        totalDebt: snapshot.totalDebt, currency: 'XOF',
        debtLimit: snapshot.debtLimit,
        canCreateParcel: !isClientDebtLimitReached(snapshot.totalDebt, snapshot.debtLimit)
      }
    },
    meta: paginationMeta({ page, limit, total: snapshot.total })
  });
});

// ============================================================
// PARCELS
// ============================================================

const PARCEL_TYPES = ['document', 'package', 'fragile', 'perishable', 'valuable'];
const PAYMENT_METHODS = [...legacyOnline, 'cash'];
const PAYMENT_CHANNELS = ['cash', 'platform'];
const CASH_COLLECTION_POINTS = ['sender_pickup', 'receiver_delivery'];
const WITHDRAWAL_METHODS = ['wave', 'orange_money', 'freeMoney', 'freemMoney', 'bank', 'paydunya'];

const PARCEL_EDITABLE_TEXT_FIELDS = [
  'senderName',
  'senderPhone',
  'senderEmail',
  'receiverName',
  'receiverPhone',
  'receiverEmail',
  'receiverAddress',
  'description',
  'notes',
  'paymentPhoneNumber'
];
const PARCEL_EDITABLE_DECIMAL_FIELDS = ['weight', 'length', 'width', 'height', 'price', 'proposedPrice'];
const PARCEL_EDITABLE_BOOLEAN_FIELDS = ['isInsured', 'isUrgent'];
const PARCEL_EDITABLE_ID_FIELDS = [
  'departureZoneId',
  'arrivalZoneId',
  'departureGarageId',
  'arrivalGarageId'
];
const PARCEL_EDITABLE_ENUM_FIELDS = {
  type: PARCEL_TYPES,
  paymentMethod: PAYMENT_METHODS,
  paymentChannel: PAYMENT_CHANNELS,
  cashCollectionPoint: CASH_COLLECTION_POINTS
};

const PARCEL_REQUIRED_FIELDS = ['receiverName', 'receiverPhone', 'description', 'weight'];

const PARCEL_BID_SENSITIVE_FIELDS = [
  'weight',
  'length',
  'width',
  'height',
  'description',
  'type',
  'price',
  'proposedPrice',
  'isUrgent',
  'departureZoneId',
  'arrivalZoneId',
  'departureGarageId',
  'arrivalGarageId'
];

const PARCEL_EDITABLE_STATUSES = ['pending', 'free', 'proposal_sent', 'negotiating'];

function pickAuditFields(source, fields) {
  return Object.fromEntries(
    fields.map((field) => {
      const value = source[field];
      if (value === null || value === undefined) return [field, null];
      if (typeof value === 'boolean') return [field, value];
      if (Array.isArray(value)) return [field, value.map(String)];
      return [field, String(value)];
    })
  );
}

function buildParcelUpdateData(body) {
  const data = {};

  for (const field of PARCEL_EDITABLE_TEXT_FIELDS) {
    if (body[field] === undefined) continue;
    const value = body[field] === null ? null : String(body[field]).trim();
    data[field] = value === '' ? null : value;
  }

  for (const field of PARCEL_EDITABLE_DECIMAL_FIELDS) {
    if (body[field] === undefined) continue;
    const value = decimal(body[field]);
    if (value !== null && !Number.isFinite(Number(value))) {
      throw new ValidationError([{ path: field, message: 'Valeur numerique attendue' }]);
    }
    if (value !== null && Number(value) < 0) {
      throw new ValidationError([{ path: field, message: 'Valeur negative refusee' }]);
    }
    data[field] = value;
  }

  for (const field of PARCEL_EDITABLE_BOOLEAN_FIELDS) {
    if (body[field] === undefined) continue;
    data[field] = Boolean(body[field]);
  }

  for (const field of PARCEL_EDITABLE_ID_FIELDS) {
    if (body[field] === undefined) continue;
    data[field] = body[field] || null;
  }

  for (const [field, allowed] of Object.entries(PARCEL_EDITABLE_ENUM_FIELDS)) {
    if (body[field] === undefined) continue;
    if (body[field] === null || body[field] === '') {
      data[field] = null;
      continue;
    }
    if (!allowed.includes(body[field])) {
      throw new ValidationError([
        { path: field, message: `Valeur attendue parmi : ${allowed.join(', ')}` }
      ]);
    }
    data[field] = body[field];
  }

  if (body.acceptedPaymentChannels !== undefined) {
    if (!Array.isArray(body.acceptedPaymentChannels)) {
      throw new ValidationError([
        { path: 'acceptedPaymentChannels', message: 'Liste de canaux attendue' }
      ]);
    }
    const invalid = body.acceptedPaymentChannels.filter((channel) => !PAYMENT_CHANNELS.includes(channel));
    if (invalid.length) {
      throw new ValidationError([
        { path: 'acceptedPaymentChannels', message: `Canaux inconnus : ${invalid.join(', ')}` }
      ]);
    }
    data.acceptedPaymentChannels = body.acceptedPaymentChannels;
  }

  const emptied = PARCEL_REQUIRED_FIELDS.filter((field) => field in data && data[field] === null);
  if (emptied.length) {
    throw new ValidationError(
      emptied.map((field) => ({ path: field, message: 'Ce champ ne peut pas etre vide' }))
    );
  }
  if (data.weight !== undefined && Number(data.weight) <= 0) {
    throw new ValidationError([{ path: 'weight', message: 'Poids superieur a zero requis' }]);
  }

  return data;
}

function buildParcelData(user, body) {
  const isDriver = user.role === 'driver';
  const isFree = Boolean(body.isFreeForBidding);
  const baseAmount = body.totalAmount ?? body.proposedPrice ?? body.price ?? 0;
  
  const isDirectProposal = Boolean(body.driverId) && user.role === 'client';
  const isDriverCreating = isDriver && body.senderId;

  return cleanUndefined({
    trackingNumber: generateTrackingNumber(),
    senderId: isDriver ? body.senderId || null : user.role === 'client' ? user.id : body.senderId || user.id,
    senderName: body.senderName || user.fullName,
    senderPhone: body.senderPhone || user.phone,
    senderEmail: staffRoles.includes(user.role) ? body.senderEmail : body.senderEmail || user.email,
    receiverName: body.receiverName,
    receiverPhone: body.receiverPhone,
    receiverEmail: body.receiverEmail,
    receiverAddress: body.receiverAddress,
    description: body.description,
    weight: decimal(body.weight, '0'),
    length: decimal(body.length),
    width: decimal(body.width),
    height: decimal(body.height),
    type: body.type || 'package',
    
    status: isDirectProposal ? 'proposal_sent' : (isDriver ? 'confirmed' : isFree ? 'free' : 'pending'),
    
    departureGarageId: body.departureGarageId || user.garageId || null,
    arrivalGarageId: body.arrivalGarageId || null,
    departureZoneId: body.departureZoneId || null,
    arrivalZoneId: body.arrivalZoneId || null,
    
    proposedDriverId: isDirectProposal ? body.driverId : null,
    assignedDriverId: isDriverCreating ? user.id : null,
    
    proposalStatus: isDirectProposal ? 'pending' : null,
    lastOfferBy: isDirectProposal ? 'client' : null,
    proposalPrice: isDirectProposal ? decimal(baseAmount) : null,
    
    price: decimal(body.price),
    proposedPrice: decimal(body.proposedPrice),
    totalAmount: decimal(baseAmount, '0'),
    isInsured: Boolean(body.isInsured),
    isUrgent: Boolean(body.isUrgent),
    isFreeForBidding: isFree,
    ...paymentFields(body),
    acceptedPaymentChannels: Array.isArray(body.acceptedPaymentChannels)
      ? body.acceptedPaymentChannels
      : undefined,

    notes: body.notes,
    createdBy: user.id
  });
}

export const createParcel = handle('parcel.create', async (req, res) => {
  if (!req.body.receiverName || !req.body.receiverPhone || !req.body.description || !req.body.weight) {
    throw new ValidationError([{ path: 'body', message: 'Champs colis obligatoires manquants' }]);
  }

  if (!req.body.departureZoneId && !req.body.departureGarageId && !req.user.garageId) {
    throw new ValidationError([
      { path: 'departureZoneId', message: 'Zone de départ requise' }
    ]);
  }

  const requestId = validateRequestId(req.body.requestId);
  const { requestId: _requestId, ...payload } = req.body;
  const saved = await prisma.$transaction(async (tx) => once(tx, req.user.id, 'parcel.create', requestId, payload, async () => {
    if (req.body.sourceDraftId) {
      validateRequestId(req.body.sourceDraftId);
      const draft = await tx.shipmentDraft.findFirst({ where: { id: req.body.sourceDraftId, userId: req.user.id } });
      if (!draft) throw new NotFoundError('Brouillon introuvable');
      // Le verrou du brouillon protège aussi deux clés de publication différentes.
      await tx.$queryRaw`SELECT id FROM shipment_drafts WHERE id = ${draft.id}::uuid FOR UPDATE`;
      const current = await tx.shipmentDraft.findUnique({ where: { id: draft.id } });
      if (current.completedParcelId) throw new ConflictError('Ce brouillon a déjà été publié. Ouvrez le colis depuis vos outils.');
    }
    // Un chauffeur qui crée un colis pour un client et s'y assigne lui-même
    // prend en charge une nouvelle mission : bloqué en cas de dette.
    if (req.user.role === 'driver' && req.body.senderId) {
      await assertCanAcceptNewDelivery(tx, req.user.id);
    }

    // Un client ayant atteint le seuil configuré de pénalités d'annulation
    // impayées (`cancellation.clientDebtLimit`) ne peut pas créer de nouveau
    // colis. Aucun blocage par défaut (seuil = 0).
    if (req.user.role === 'client') {
      await assertClientCanCreateParcel(tx, req.user.id);
    }

    if (req.user.role === 'client' && req.body.driverId) {
      const selected = await tx.user.findFirst({
        where: { id: req.body.driverId, role: 'driver', status: 'active', driverStatus: 'available' },
        include: { vehicles: { where: { deletedAt: null, isAvailable: true,
          ...(req.body.vehicleType ? vehicleTypeFilter(req.body.vehicleType) : {}) },
          orderBy: { createdAt: 'desc' }, take: 1 } }
      });
      if (!selected) throw new ConflictError('Ce chauffeur n’est plus disponible. Choisissez un autre chauffeur.');
      const vehicle = selected.vehicles[0];
      if ((req.body.vehicleType && !vehicle) || (vehicle?.capacity > 0 && Number(req.body.weight) > vehicle.capacity)) {
        throw new ConflictError('Ce véhicule ne correspond plus au type ou au poids du colis. Choisissez un autre chauffeur.');
      }
      await assertCanAcceptNewDelivery(tx, selected.id);
    }

    const input = staffRoles.includes(req.user.role)
      ? await prepareStaffParcel(tx, req.user, req.body) : req.body;
    const parcel = await tx.parcel.create({
      data: buildParcelData(req.user, input),
      include: parcelInclude
    });

    await tx.parcelEvent.create({
      data: {
        parcelId: parcel.id,
        status: parcel.status,
        description: statusDescription(parcel.status),
        userId: req.user.id,
        userName: req.user.fullName,
        userRole: req.user.role,
        metadata: parcel.proposedDriverId 
          ? { proposedDriverId: parcel.proposedDriverId, proposalStatus: 'pending' }
          : {}
      }
    });

    await audit(tx, req, {
      action: 'parcel.create',
      entityType: 'parcel',
      entityId: parcel.id,
      afterData: { 
        status: parcel.status, 
        trackingNumber: parcel.trackingNumber,
        proposedDriverId: parcel.proposedDriverId
      }
    });

    if (parcel.proposedDriverId) {
      const driver = await tx.user.findUnique({
        where: { id: parcel.proposedDriverId },
        select: { id: true, fullName: true, phone: true, email: true }
      });
      
      if (driver) {
        await notify(tx, {
          userId: driver.id,
          parcelId: parcel.id,
          senderId: req.user.id,
          senderName: req.user.fullName,
          type: 'driver_proposal',
          title: 'Nouvelle proposition de colis',
          body: `${req.user.fullName} vous propose un colis de ${parcel.proposalPrice || parcel.totalAmount || 0} FCFA.`,
          data: { 
            parcelId: parcel.id, 
            trackingNumber: parcel.trackingNumber,
            price: Number(parcel.proposalPrice || parcel.totalAmount || 0),
            proposalId: parcel.id
          },
          priority: 'high'
        });

        await notifyAdmins(tx, 'driver_proposal_created',
          `Proposition directe : ${parcel.trackingNumber}`,
          `${req.user.fullName} a proposé un colis à ${driver.fullName}`,
          { parcelId: parcel.id, driverId: driver.id }
        );
      }
    }

    if (req.body.sourceDraftId) await tx.shipmentDraft.update({ where: { id: req.body.sourceDraftId }, data: { completedParcelId: parcel.id, completedAt: new Date() } });
    return { parcelId: parcel.id };
  }));
  const result = await prisma.parcel.findFirst({ where: {
    id: saved.parcelId, createdBy: req.user.id, deletedAt: null,
    ...(staffRoles.includes(req.user.role) ? staffScope(req.user) : {})
  }, include: parcelInclude });
  if (!result) throw new NotFoundError('Ce colis a été supprimé ; aucune nouvelle publication n’a été effectuée');

  return ok(res, { 
    status: 201, 
    message: result.proposedDriverId ? 'Proposition envoyée au chauffeur' : 'Colis créé', 
    data: { parcel: req.partner ? { id: result.id, trackingNumber: result.trackingNumber, status: result.status } : serializeParcel(result) }
  });
});

/**
 * Création groupée de colis. Processe chaque ligne via `createParcel` en
 * récupérant le succès/échec individuellement : une erreur sur une ligne
 * ne bloque pas les autres. Retourne `{results: [{success, parcel?, message?}]}`.
 *
 * Volontairement non-atomique entre lignes : le front CSV affiche le détail
 * par ligne, et un rollback global serait pire UX (tout ou rien sur 200
 * colis). Chaque appel interne garde son propre `$transaction` pour les
 * garanties de cohérence intra-colis (idempotence, debt gating…).
 */
export const bulkCreateParcels = handle('parcel.bulkCreate', async (req, res) => {
  const parcels = Array.isArray(req.body?.parcels) ? req.body.parcels : null;
  if (!parcels || parcels.length === 0) {
    throw new ValidationError([{ path: 'body.parcels', message: 'Liste de colis requise' }]);
  }
  if (parcels.length > 200) {
    throw new ValidationError([{ path: 'body.parcels', message: 'Maximum 200 colis par appel' }]);
  }

  // Résoudre les zones en une seule lecture. Chaque ligne a ensuite sa propre
  // transaction afin qu’une ligne invalide ne fasse pas perdre les lignes valides.
  const zoneIds = [...new Set(parcels.flatMap(row => [row?.departureZoneId, row?.arrivalZoneId])
    .filter(id => typeof id === 'string' && /^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)))];
  const zones = await prisma.zone.findMany({ where: { id: { in: zoneIds }, isActive: true }, select: { id: true } });
  const active = new Set(zones.map(zone => zone.id));
  const results = [];
  for (const row of parcels) {
    try {
      // Simule un sous-req minimal pour réutiliser `createParcel`. On n'appelle
      // pas directement le handler (il écrit dans `res`) ; on inline la partie
      // création en respectant les mêmes garde-fous que l'endpoint unitaire.
      if (!row?.receiverName || !row?.receiverPhone || !row?.description || !row?.weight) {
        results.push({ success: false, message: 'Champs colis obligatoires manquants' });
        continue;
      }
      if (!active.has(row.departureZoneId) || !active.has(row.arrivalZoneId) || row.departureZoneId === row.arrivalZoneId) {
        results.push({ success: false, message: 'Vérifiez les zones de départ et d’arrivée.' });
        continue;
      }
      if (!(Number(row.weight) > 0 && Number(row.weight) <= 100000) || row.driverId || row.senderId) {
        results.push({ success: false, message: 'Vérifiez le poids et les paramètres de l’envoi.' });
        continue;
      }
      const requestId = validateRequestId(row.requestId);
      const { requestId: _rid, ...payload } = row;
      const saved = await prisma.$transaction(async (tx) => once(tx, req.user.id, 'parcel.create', requestId, payload, async () => {
        if (req.user.role === 'client') {
          await assertClientCanCreateParcel(tx, req.user.id);
        }
        const parcel = await tx.parcel.create({
          data: buildParcelData(req.user, row),
          include: parcelInclude
        });
        await tx.parcelEvent.create({
          data: {
            parcelId: parcel.id,
            status: parcel.status,
            description: statusDescription(parcel.status),
            userId: req.user.id,
            userName: req.user.fullName,
            userRole: req.user.role,
            metadata: {}
          }
        });
        return { parcelId: parcel.id };
      }));
      const created = await prisma.parcel.findFirst({
        where: { id: saved.parcelId, createdBy: req.user.id, deletedAt: null },
        include: parcelInclude
      });
      if (!created) {
        results.push({ success: false, message: 'Colis créé puis supprimé' });
        continue;
      }
      results.push({ success: true, parcelId: created.id, trackingNumber: created.trackingNumber, parcel: serializeParcel(created) });
    } catch (err) {
      const normalized = normalizeError(err);
      if (!normalized || normalized.statusCode >= 500) {
        req.log.error({ action: 'parcel.bulkCreate', requestId: req.requestId, userId: req.user.id, line: results.length + 1, err }, 'Import de colis impossible');
      }
      results.push({
        success: false,
        message: normalized?.publicMessage || 'Création impossible'
      });
    }
  }

  const createdCount = results.filter(r => r.success).length;
  return ok(res, {
    status: createdCount > 0 ? 201 : 200,
    message: `${createdCount}/${results.length} colis créés`,
    data: { results }
  });
});

export const updateParcel = handle('parcel.update', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);

  if (!PARCEL_EDITABLE_STATUSES.includes(parcel.status)) {
    throw new ConflictError('Ce colis est deja engage : son contenu n\'est plus modifiable');
  }
  if (parcel.assignedDriverId) {
    throw new ConflictError('Un chauffeur est deja assigne a ce colis');
  }
  const hasAcceptedBid = (parcel.bids || []).some((bid) => bid.status === 'accepted');
  if (hasAcceptedBid || parcel.selectedBidId || parcel.negotiatedPrice) {
    throw new ConflictError('Une offre a deja ete acceptee pour ce colis');
  }
  const settledPayment = await prisma.payment.findFirst({
    where: { parcelId: parcel.id, status: { in: ['processing', 'completed'] } },
    select: { id: true }
  });
  if (settledPayment) {
    throw new ConflictError('Un paiement est deja engage sur ce colis');
  }

  const staff = staffRoles.includes(req.user.role);
  if (staff) {
    requireWriter(req.user);
    checkVersion(parcel, req.body.updatedAt);
    // Le personnel corrige les données pratiques du colis. Le prix convenu,
    // l'expéditeur, les garages et le règlement ne sont pas transférables.
    const allowed = ['updatedAt', 'receiverName', 'receiverPhone', 'receiverAddress', 'description', 'weight', 'notes'];
    if (Object.keys(req.body).some(key => !allowed.includes(key))) {
      throw new ValidationError([], 'Champ non modifiable par le personnel.');
    }
    if (req.body.weight !== undefined && !(Number(req.body.weight) > 0)) throw new ValidationError([], 'Poids invalide.');
  }
  const data = buildParcelUpdateData(req.body);
  const editsPayment = ['paymentMethod', 'paymentChannel', 'cashCollectionPoint'].some(key => key in data);
  if (editsPayment) {
    requirePayer(parcel, req.user);
    Object.assign(data, paymentFields(data, parcel));
  }
  if (Object.keys(data).length === 0) {
    throw new ValidationError([{ path: 'body', message: 'Aucun champ modifiable fourni' }]);
  }

  const departureZoneId = 'departureZoneId' in data ? data.departureZoneId : parcel.departureZoneId;
  const departureGarageId = 'departureGarageId' in data ? data.departureGarageId : parcel.departureGarageId;
  if (!departureZoneId && !departureGarageId) {
    throw new ValidationError([{ path: 'departureZoneId', message: 'Zone de depart requise' }]);
  }

  if (data.price !== undefined || data.proposedPrice !== undefined) {
    const proposed = 'proposedPrice' in data ? data.proposedPrice : parcel.proposedPrice;
    const price = 'price' in data ? data.price : parcel.price;
    data.totalAmount = decimal(proposed ?? price, '0');
  }

  const changedFields = Object.keys(data).filter(
    (field) => String(parcel[field] ?? '') !== String(data[field] ?? '')
  );
  if (changedFields.length === 0) {
    return ok(res, { message: 'Colis inchange', data: { parcel: serializeParcel(parcel) } });
  }

  const result = await prisma.$transaction(async (tx) => {
    // Empêcher une édition ouverte avant l'affectation d'écraser une
    // décision prise ensuite dans la fiche de paiement.
    const fresh = await lockParcel(tx, parcel.id);
    if (!PARCEL_EDITABLE_STATUSES.includes(fresh.status) || fresh.assignedDriverId ||
        fresh.updatedAt.getTime() !== parcel.updatedAt.getTime()) {
      throw new ConflictError('Le colis a changé. Actualisez la fiche.');
    }
    if (staff || editsPayment) await requireOpen(tx, fresh);
    const updated = await tx.parcel.update({
      where: { id: parcel.id },
      data,
      include: parcelInclude
    });

    const event = await tx.parcelEvent.create({
      data: {
        parcelId: parcel.id,
        status: updated.status,
        description: staff ? 'Fiche corrigée par le personnel' : 'Colis modifié par l’expéditeur',
        userId: req.user.id,
        userName: req.user.fullName,
        userRole: req.user.role,
        metadata: { changedFields }
      }
    });

    await audit(tx, req, {
      action: 'parcel.update',
      entityType: 'parcel',
      entityId: parcel.id,
      beforeData: pickAuditFields(parcel, changedFields),
      afterData: pickAuditFields(updated, changedFields)
    });

    const materialChanges = changedFields.filter((field) => PARCEL_BID_SENSITIVE_FIELDS.includes(field));
    if (materialChanges.length) {
      const pendingBids = (parcel.bids || []).filter((bid) =>
        ['pending', 'countered'].includes(bid.status)
      );
      for (const bid of pendingBids) {
        await notify(tx, {
          userId: bid.driverId,
          parcelId: parcel.id,
          bidId: bid.id,
          senderId: req.user.id,
          senderName: req.user.fullName,
          type: 'parcel_updated',
          title: 'Colis modifie',
          body: `Le colis ${updated.trackingNumber} a ete modifie par l'expediteur. Verifiez votre offre.`,
          data: { parcelId: parcel.id, bidId: bid.id, changedFields: materialChanges },
          priority: 'high'
        });
      }
    }

    return { parcel: updated, event };
  });

  return ok(res, {
    message: 'Colis mis a jour',
    data: {
      parcel: serializeParcel(result.parcel),
      event: serializeParcelEvent(result.event)
    }
  });
});

// ============================================================
// CLIENT PARCELS
// ============================================================

export const clientParcels = handle('client.parcels', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);

  let ownership;

  if (req.query.filter === 'received') {
    const phoneVariants = req.user.phone ? phoneSearchVariants(req.user.phone) : [];
    const emailVariants = req.user.email 
      ? [req.user.email.toLowerCase(), req.user.email.toUpperCase()]
      : [];

    ownership = {
      OR: [
        ...(phoneVariants.length > 0 ? [{ receiverPhone: { in: phoneVariants } }] : []),
        ...(emailVariants.length > 0 ? [{ receiverEmail: { in: emailVariants } }] : [])
      ]
    };
  } else if (req.query.filter === 'sent') {
    ownership = { senderId: req.user.id };
  } else {
    const phoneVariants = req.user.phone ? phoneSearchVariants(req.user.phone) : [];
    const emailVariants = req.user.email 
      ? [req.user.email.toLowerCase(), req.user.email.toUpperCase()]
      : [];

    ownership = {
      OR: [
        { senderId: req.user.id },
        ...(phoneVariants.length > 0 ? [{ receiverPhone: { in: phoneVariants } }] : []),
        ...(emailVariants.length > 0 ? [{ receiverEmail: { in: emailVariants } }] : [])
      ]
    };
  }

  const where = cleanUndefined({
    ...ownership,
    status: req.query.status,
    deletedAt: null
  });

  const [total, parcels] = await Promise.all([
    prisma.parcel.count({ where }),
    prisma.parcel.findMany({ 
      where, 
      include: parcelInclude, 
      orderBy: { createdAt: 'desc' },
      skip, 
      take: limit 
    })
  ]);

  return ok(res, { 
    message: 'Colis client', 
    data: { parcels: parcels.map(p => serializeParcel(p, { viewer: req.user })) },
    meta: paginationMeta({ page, limit, total }) 
  });
});

export const driverParcels = handle('driver.parcels', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  
  const where = cleanUndefined({ 
    assignedDriverId: req.user.id,
    status: req.query.status,
    deletedAt: null 
  });
  
  const [total, parcels] = await Promise.all([
    prisma.parcel.count({ where }),
    prisma.parcel.findMany({ 
      where, 
      include: parcelInclude, 
      orderBy: { createdAt: 'desc' },
      skip, 
      take: limit 
    })
  ]);
  
  return ok(res, { 
    message: 'Colis chauffeur', 
    data: { parcels: parcels.map((p) => serializeParcel(p, { redactPayment: true, viewer: req.user })) },
    meta: paginationMeta({ page, limit, total }) 
  });
});

// Le catalogue de destinations ne contient ni coordonnées ni données
// d'exploitation des autres garages.
export const garageDestinations = handle('garage.destinations', async (req, res) => {
  garageOf(req.user);
  const garages = await prisma.garage.findMany({
    where: { deletedAt: null, isActive: true }, select: { id: true, name: true, city: true },
    orderBy: [{ city: 'asc' }, { name: 'asc' }]
  });
  return ok(res, { data: { garages } });
});

async function listStaffParcels(req, res) {
  const { page, limit, skip, where, forQueue } = staffQuery(req.user, req.query);
  const [total, parcels, counts] = await Promise.all([
    prisma.parcel.count({ where }),
    prisma.parcel.findMany({ where, include: parcelInclude, orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], skip, take: limit }),
    req.query.summary === '1' ? queueCounts(prisma, forQueue) : undefined
  ]);
  return ok(res, {
    data: { parcels: parcels.map(p => serializeParcel(p, { viewer: req.user })), counts },
    meta: paginationMeta({ page, limit, total })
  });
}

export const garageParcels = handle('garage.parcels', listStaffParcels);
export const superAdminParcels = handle('super.parcels', listStaffParcels);

export const getParcelDetail = handle('parcel.detail', async (req, res) => {
  const parcel = await findReadableParcel(req.user, req.params.parcelId);
  const [eta, anomalies] = await Promise.all([
    buildPublicEta(parcel),
    buildPublicAnomalies(parcel)
  ]);
  return ok(res, { message: 'Detail colis', data: { parcel: serializeParcel(parcel, { viewer: req.user, eta, anomalies }) } });
});

export const getDriverParcelDetail = handle('driver.parcel.detail', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  const [eta, anomalies] = await Promise.all([
    buildPublicEta(parcel),
    buildPublicAnomalies(parcel)
  ]);
  return ok(res, { message: 'Detail colis', data: { parcel: serializeParcel(parcel, { viewer: req.user, redactPayment: true, eta, anomalies }) } });
});

// Redaction selon le rôle : un client ne voit pas les soldes privés du
// chauffeur ; un chauffeur ne voit pas les montants privés du client
// (payé / remboursé / part client). Les rôles staff ont la vue complète.
function cancellationRedaction(user) {
  return {
    redactDriverFinancials: user?.role === 'client',
    redactClientFinancials: user?.role === 'driver'
  };
}

// Message de conséquence unique, calculé côté serveur (jamais par le front).
function cancellationMessage(outcome) {
  if (outcome.exempt) return 'Colis annulé sans pénalité.';
  const shares = [];
  if (outcome.clientShare > 0) shares.push(`pénalité client ${outcome.clientShare} FCFA`);
  if (outcome.driverShare > 0) shares.push(`pénalité chauffeur ${outcome.driverShare} FCFA`);
  const base = `Colis annulé (${shares.length ? shares.join(', ') : 'aucune pénalité'}).`;
  if (outcome.refundAmount > 0) {
    if (outcome.refundStatus === 'completed') return `${base} Remboursement de ${outcome.refundAmount} FCFA effectué.`;
    if (outcome.refundStatus === 'failed') return `${base} Le remboursement de ${outcome.refundAmount} FCFA a échoué.`;
    return `${base} Remboursement de ${outcome.refundAmount} FCFA en cours.`;
  }
  return base;
}

// Unique moteur d'exécution : client, chauffeur et staff passent tous par ici,
// jamais par une deuxième logique.
async function runParcelCancellation(req, res, parcel, reason) {
  // Le quote n'est jamais utilisé comme source de vérité : tout est recalculé ici.
  const result = await prisma.$transaction(async (tx) => {
    if (staffRoles.includes(req.user.role)) {
      requireWriter(req.user);
      const fresh = await lockParcel(tx, parcel.id);
      checkVersion(fresh, req.body?.updatedAt);
      if (fresh.status === 'delivered' || fresh.paymentStatus === 'processing') {
        throw new ConflictError('Livraison terminée ou règlement en cours de validation.');
      }
    }
    const current = await tx.parcel.findFirst({
      where: { ...parcelAccessWhere(req.user, parcel.id), deletedAt: null },
      include: parcelInclude
    });
    if (!current) throw new NotFoundError('Colis introuvable');
    if (current.status === 'cancelled') throw new ParcelAlreadyCancelledError();

    const outcome = await computeCancellation({ tx, parcel: current, actor: req.user, reason });
    const applied = await applyCancellation({ tx, req, parcel: current, outcome, include: parcelInclude });

    // Remboursement du dépôt d'engagement du chauffeur (points), comportement
    // historique conservé : indépendant de la pénalité, configuré via
    // `score.commitmentFee`.
    const driverId = current.assignedDriverId;
    if (driverId) {
      const commitmentFee = await getCommitmentFee(tx);
      if (commitmentFee > 0) {
        await tx.score.upsert({
          where: { userId: driverId },
          update: { points: { increment: commitmentFee }, lastUpdated: new Date() },
          create: { userId: driverId, points: commitmentFee }
        });
        await tx.scoreTransaction.create({
          data: { userId: driverId, amount: commitmentFee, type: 'commitment_refund', source: 'system', parcelId: current.id, description: 'Remboursement engagement (colis annulé)' }
        });
      }
    }

    await audit(tx, req, {
      action: 'parcel.cancel',
      entityType: 'parcel',
      entityId: current.id,
      beforeData: { status: current.status },
      afterData: { status: 'cancelled', cancellation: applied.snapshot }
    });

    // Notifications (dans la transaction : un rejeu est rejeté par la garde
    // atomique, donc aucune notification dupliquée).
    await notify(tx, {
      userId: current.senderId,
      parcelId: current.id,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'parcel_cancelled',
      title: 'Colis annulé',
      body: `Votre colis ${current.trackingNumber} a été annulé.`,
      data: { trackingNumber: current.trackingNumber, reason: outcome.reason }
    });

    if (outcome.penalized) {
      if (driverId && outcome.driverShare > 0) {
        await notify(tx, {
          userId: driverId,
          parcelId: current.id,
          senderId: req.user.id,
          senderName: req.user.fullName,
          type: 'penalty_applied',
          title: 'Pénalité appliquée',
          body: `Une pénalité de ${outcome.driverShare} FCFA a été appliquée pour l'annulation du colis ${current.trackingNumber}.`,
          data: { parcelId: current.id, penalty: outcome.driverShare, responsibility: outcome.responsibility },
          priority: 'high'
        });
      }
      if (current.senderId && outcome.clientShare > 0) {
        await notify(tx, {
          userId: current.senderId,
          parcelId: current.id,
          senderId: req.user.id,
          senderName: req.user.fullName,
          type: 'penalty_applied',
          title: 'Pénalité appliquée',
          body: `Une pénalité de ${outcome.clientShare} FCFA s'applique à l'annulation du colis ${current.trackingNumber}.`,
          data: { parcelId: current.id, penalty: outcome.clientShare, responsibility: outcome.responsibility },
          priority: 'high'
        });
      }
      if (driverId && outcome.debt.created > 0) {
        await notify(tx, {
          userId: driverId,
          parcelId: current.id,
          senderId: req.user.id,
          senderName: req.user.fullName,
          type: 'debt_created',
          title: 'Dette enregistrée',
          body: `Le solde étant insuffisant, ${outcome.debt.created} FCFA ont été enregistrés en dette pour le colis ${current.trackingNumber}.`,
          data: { parcelId: current.id, debt: outcome.debt.created },
          priority: 'high'
        });
      }
      if (current.senderId && outcome.clientDebt > 0) {
        await notify(tx, {
          userId: current.senderId,
          parcelId: current.id,
          senderId: req.user.id,
          senderName: req.user.fullName,
          type: 'client_penalty_debt',
          title: 'Pénalité à régler',
          body: `Une pénalité de ${outcome.clientDebt} FCFA est à régler pour l'annulation du colis ${current.trackingNumber}.`,
          data: { parcelId: current.id, debt: outcome.clientDebt, reference: outcome.clientDebtReference },
          priority: 'high'
        });
      }
    }

    if (outcome.refundStatus === 'pending') {
      await notify(tx, {
        userId: current.senderId,
        parcelId: current.id,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'refund_initiated',
        title: 'Remboursement en cours',
        body: `Votre remboursement de ${outcome.refundAmount} FCFA est en cours de traitement.`,
        data: { parcelId: current.id, refund: outcome.refundAmount }
      });
    }

    return { outcome, applied };
  });

  const { outcome, applied } = result;
  await notifyBusinessStatus(applied.parcel);

  // Remboursement réel (hors transaction, appel réseau PayDunya). Le statut
  // retourné reflète l'état réellement constaté, jamais une simulation.
  const refundSnapshot = await executeCancellationRefund({ parcelId: parcel.id, log: req.log });
  if (refundSnapshot) {
    outcome.refundStatus = refundSnapshot.refundStatus ?? outcome.refundStatus;
    applied.parcel.cancellationData = refundSnapshot;
    if (outcome.refundStatus === 'completed') {
      await prisma.notification.create({
        data: {
          userId: parcel.senderId,
          parcelId: parcel.id,
          type: 'refund_completed',
          title: 'Remboursement effectué',
          body: `Votre remboursement de ${outcome.refundAmount} FCFA a été effectué.`,
          data: { parcelId: parcel.id, refund: outcome.refundAmount }
        }
      }).catch(() => {});
    } else if (outcome.refundStatus === 'failed') {
      await prisma.notification.create({
        data: {
          userId: parcel.senderId,
          parcelId: parcel.id,
          type: 'refund_failed',
          title: 'Remboursement échoué',
          body: `Votre remboursement de ${outcome.refundAmount} FCFA a échoué. Contactez le support.`,
          data: { parcelId: parcel.id, refund: outcome.refundAmount }
        }
      }).catch(() => {});
    }
  }

  const redaction = cancellationRedaction(req.user);

  return ok(res, {
    message: cancellationMessage(outcome),
    data: {
      parcel: serializeParcel(applied.parcel, { ...redaction, viewer: req.user }),
      event: serializeParcelEvent(applied.event),
      cancellation: serializeCancellationMobile(outcome, redaction),
      reasons: selectableCancellationReasons(outcome.config, req.user.role),
      ...serializeCancellationWeb(outcome, redaction)
    }
  });
}

export const cancelParcel = handle('parcel.cancel', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
  return runParcelCancellation(req, res, parcel, reason);
});

export const driverCancelParcel = handle('parcel.driverCancel', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  if (parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError("Vous n'êtes pas assigné à ce colis");
  }
  const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
  return runParcelCancellation(req, res, parcel, reason);
});

export const getCancellationQuote = handle('parcel.cancelQuote', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  const reason = typeof req.query?.reason === 'string' ? req.query.reason : undefined;

  // Devis uniquement : aucun prélèvement, aucun remboursement, aucune écriture.
  // Le motif n'est pas exigé ici (`requireReason: false`) afin que l'écran puisse
  // lister les motifs disponibles sans préjuger de la pénalité ; il sera exigé
  // par le backend au moment de confirmer l'annulation.
  const outcome = await computeCancellation({ tx: prisma, parcel, actor: req.user, reason, requireReason: false });

  return ok(res, {
    message: cancellationMessage(outcome),
    data: {
      cancellation: serializeCancellationMobile(outcome, cancellationRedaction(req.user)),
      reasons: selectableCancellationReasons(outcome.config, req.user.role),
      ...serializeCancellationWeb(outcome, cancellationRedaction(req.user))
    }
  });
});

export const updateParcelStatus = handle('parcel.updateStatus', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  // L'annulation d'un colis n'est jamais un simple changement de statut : elle
  // doit passer par le moteur central (pénalité, remboursement, snapshot). Le
  // staff (admin garage / super admin) est donc redirigé vers `cancelParcel`.
  if (req.body?.status === 'cancelled') {
    const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
    return runParcelCancellation(req, res, parcel, reason);
  }
  if (req.body?.status !== 'confirmed') {
    throw new ValidationError([], 'Le personnel peut affecter un chauffeur ou annuler la course.');
  }
  const result = await changeParcelStatus(req, parcel, 'confirmed', { driverId: req.body.driverId });
  return ok(res, { message: 'Statut mis a jour', data: { parcel: serializeParcel(result.parcel), event: serializeParcelEvent(result.event) } });
});

// ============================================================
// ✅ PROPOSITIONS DIRECTES (NOUVEAU FLUX B)
// ============================================================

// Meme regle que pour les encheres : le camp qui vient de poser un prix ne peut
// pas l'accepter lui-meme.
function proposalLastOfferSide(parcel) {
  if (parcel?.lastOfferBy) return parcel.lastOfferBy;
  return parcel?.proposalStatus === 'countered' ? 'driver' : 'client';
}

/**
 * Chauffeur répond à une proposition directe
 * POST /driver/proposals/:parcelId/respond
 */
export const respondToProposal = handle('proposal.respond', async (req, res) => {
  const { parcelId } = req.params;
  const { action, price, message } = req.body;

  if (!['accept', 'reject', 'counter'].includes(action)) {
    throw new ValidationError([{ path: 'action', message: 'Action invalide (accept, reject, counter)' }]);
  }

  const result = await prisma.$transaction(async (tx) => {
    const parcel = await tx.parcel.findUnique({
      where: { id: parcelId },
      include: { sender: true }
    });

    if (!parcel) throw new NotFoundError('Colis introuvable');
    if (parcel.proposedDriverId !== req.user.id) {
      throw new ForbiddenError('Cette proposition ne vous est pas destinée');
    }
    if (parcel.proposalStatus !== 'pending') {
      throw new ConflictError('Cette proposition a déjà été traitée');
    }
    // Le dernier prix vient forcement du client ici ; on refuse d'accepter ou
    // de recontrer sa propre contre-offre.
    if (proposalLastOfferSide(parcel) === 'driver') {
      throw new ConflictError('Votre contre-offre est déjà envoyée : attendez la réponse du client');
    }

    let updatedParcel;

    if (action === 'accept') {
      await assertCanAcceptNewDelivery(tx, req.user.id);

      updatedParcel = await tx.parcel.update({
        where: { id: parcelId },
        data: {
          proposalStatus: 'accepted',
          status: 'confirmed',
          lastOfferBy: 'client',
          assignedDriverId: req.user.id,
          price: parcel.proposalPrice || parcel.price,
          totalAmount: parcel.proposalPrice || parcel.totalAmount,
          negotiatedPrice: parcel.proposalPrice || parcel.price
        },
        include: parcelInclude
      });

      await tx.parcelEvent.create({
        data: {
          parcelId: parcel.id,
          status: 'confirmed',
          description: 'Proposition acceptée par le chauffeur',
          userId: req.user.id,
          userName: req.user.fullName,
          userRole: req.user.role
        }
      });

      await notify(tx, {
        userId: parcel.senderId,
        parcelId: parcel.id,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'proposal_accepted',
        title: 'Proposition acceptée',
        body: `${req.user.fullName} a accepté votre proposition de ${parcel.proposalPrice || parcel.price} FCFA.`,
        data: { parcelId, driverId: req.user.id, price: Number(parcel.proposalPrice || parcel.price) },
        priority: 'high'
      });

    } else if (action === 'reject') {
      updatedParcel = await tx.parcel.update({
        where: { id: parcelId },
        data: {
          proposalStatus: 'rejected',
          proposedDriverId: null,
          lastOfferBy: null,
          status: 'pending'
        },
        include: parcelInclude
      });

      await notify(tx, {
        userId: parcel.senderId,
        parcelId: parcel.id,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'proposal_rejected',
        title: 'Proposition refusée',
        body: `${req.user.fullName} a refusé votre proposition.`,
        data: { parcelId, reason: message || 'Refusé par le chauffeur' },
        priority: 'high'
      });

    } else if (action === 'counter') {
      if (!price || Number(price) <= 0) {
        throw new ValidationError([{ path: 'price', message: 'Un prix valide est requis pour la contre-offre' }]);
      }

      // Le message est ecrit avant la relecture du colis : le payload renvoye
      // porte deja le dernier prix et son commentaire.
      await tx.negotiationMessage.create({
        data: {
          parcelId: parcel.id,
          fromUserId: req.user.id,
          fromUserRole: 'driver',
          price: decimal(price, '0'),
          message: message || `Contre-offre à ${price} FCFA`,
          isCounterOffer: true
        }
      });

      updatedParcel = await tx.parcel.update({
        where: { id: parcelId },
        data: {
          proposalStatus: 'countered',
          status: 'negotiating',
          lastOfferBy: 'driver',
          proposalPrice: decimal(price, '0'),
          lastCounterPrice: decimal(price, '0'),
          negotiationCount: { increment: 1 }
        },
        include: parcelInclude
      });

      await notify(tx, {
        userId: parcel.senderId,
        parcelId: parcel.id,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'proposal_countered',
        title: 'Contre-offre reçue',
        body: `${req.user.fullName} propose ${price} FCFA.`,
        data: { parcelId, price: Number(price) },
        priority: 'high'
      });
    }

    await audit(tx, req, {
      action: `proposal.${action}`,
      entityType: 'parcel',
      entityId: parcel.id,
      beforeData: { proposalStatus: parcel.proposalStatus, proposedDriverId: parcel.proposedDriverId },
      afterData: { proposalStatus: updatedParcel.proposalStatus, assignedDriverId: updatedParcel.assignedDriverId }
    });

    return updatedParcel;
  });

  const statusMap = {
    'accept': 'Proposition acceptée',
    'reject': 'Proposition refusée',
    'counter': 'Contre-offre envoyée'
  };

  await notifyBusinessStatus(result);
  return ok(res, {
    message: statusMap[action],
    data: { parcel: serializeParcel(result, { viewer: req.user }) }
  });
});

/**
 * Client répond à une contre-offre
 * POST /client/proposals/:parcelId/respond-counter
 */
export const respondToCounterProposal = handle('proposal.respondCounter', async (req, res) => {
  const { parcelId } = req.params;
  const { action, price, message } = req.body;

  if (!['accept', 'counter'].includes(action)) {
    throw new ValidationError([{ path: 'action', message: 'Action invalide (accept, counter)' }]);
  }

  const result = await prisma.$transaction(async (tx) => {
    const parcel = await tx.parcel.findUnique({
      where: { id: parcelId },
      include: { sender: true }
    });

    if (!parcel) throw new NotFoundError('Colis introuvable');
    if (parcel.senderId !== req.user.id) {
      throw new ForbiddenError('Vous n\'êtes pas le propriétaire de ce colis');
    }
    if (parcel.proposalStatus !== 'countered') {
      throw new ConflictError('Cette proposition n\'est pas en état de contre-offre');
    }
    if (proposalLastOfferSide(parcel) !== 'driver') {
      throw new ConflictError('Votre contre-offre est déjà envoyée : attendez la réponse du chauffeur');
    }

    let updatedParcel;

    if (action === 'accept') {
      // Le client accepte la contre-offre d'un chauffeur : on refuse si ce
      // chauffeur possède une dette de commission (chemin alternatif d'affectation).
      await assertCanAcceptNewDelivery(tx, parcel.proposedDriverId);

      updatedParcel = await tx.parcel.update({
        where: { id: parcelId },
        data: {
          proposalStatus: 'accepted',
          status: 'confirmed',
          lastOfferBy: 'driver',
          assignedDriverId: parcel.proposedDriverId,
          price: parcel.proposalPrice,
          totalAmount: parcel.proposalPrice,
          negotiatedPrice: parcel.proposalPrice
        },
        include: parcelInclude
      });

      await notify(tx, {
        userId: parcel.proposedDriverId,
        parcelId: parcel.id,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'proposal_accepted',
        title: 'Contre-offre acceptée',
        body: `${req.user.fullName} a accepté votre contre-offre de ${parcel.proposalPrice} FCFA.`,
        data: { parcelId, price: Number(parcel.proposalPrice) },
        priority: 'high'
      });

    } else if (action === 'counter') {
      if (!price || Number(price) <= 0) {
        throw new ValidationError([{ path: 'price', message: 'Un prix valide est requis' }]);
      }

      await tx.negotiationMessage.create({
        data: {
          parcelId: parcel.id,
          fromUserId: req.user.id,
          fromUserRole: 'client',
          price: decimal(price, '0'),
          message: message || `Contre-offre à ${price} FCFA`,
          isCounterOffer: true
        }
      });

      updatedParcel = await tx.parcel.update({
        where: { id: parcelId },
        data: {
          proposalStatus: 'pending',
          status: 'negotiating',
          lastOfferBy: 'client',
          proposalPrice: decimal(price, '0'),
          lastCounterPrice: decimal(price, '0'),
          negotiationCount: { increment: 1 }
        },
        include: parcelInclude
      });

      await notify(tx, {
        userId: parcel.proposedDriverId,
        parcelId: parcel.id,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'proposal_countered',
        title: 'Nouvelle contre-offre',
        body: `${req.user.fullName} propose ${price} FCFA.`,
        data: { parcelId, price: Number(price) },
        priority: 'high'
      });
    }

    return updatedParcel;
  });

  await notifyBusinessStatus(result);
  return ok(res, {
    message: action === 'accept' ? 'Contre-offre acceptée' : 'Contre-offre envoyée',
    data: { parcel: serializeParcel(result, { viewer: req.user }) }
  });
});

/**
 * Récupérer les propositions d'un chauffeur
 * GET /driver/proposals
 */
export const getDriverProposals = handle('proposal.list', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);

  const where = {
    proposedDriverId: req.user.id,
    deletedAt: null,
    proposalStatus: { in: ['pending', 'countered'] }
  };

  const [total, parcels] = await Promise.all([
    prisma.parcel.count({ where }),
    prisma.parcel.findMany({
      where,
      include: parcelInclude,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    })
  ]);

  return ok(res, {
    message: 'Propositions reçues',
    data: { parcels: parcels.map(p => serializeParcel(p, { viewer: req.user })) },
    meta: paginationMeta({ page, limit, total })
  });
});

// ============================================================
// DRIVER - Actions sur colis assignés
// ============================================================

function generateDeliveryCode() {
  return String(randomInt(1000, 10000));
}

async function getOrCreateDeliveryCode(parcelId, phone, atPoint = false) {
  const type = `delivery:${parcelId}`;
  // Le SMS automatique et la route de livraison demandent le code au même
  // instant : sans verrou, le destinataire recevait deux codes différents.
  return prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM parcels WHERE id = ${parcelId}::uuid FOR UPDATE`;
    const existing = await tx.otpCode.findFirst({
      where: { type, isUsed: false },
      orderBy: [{ createdAt: 'asc' }, { id: 'asc' }]
    });
    // Les anciens codes déjà envoyés au chauffeur conservent leur validité.
    // Au guichet seul l'expéditeur peut renouveler un code épuisé ou expiré.
    if (atPoint) {
      const current = await tx.parcel.findUnique({ where: { id: parcelId }, select: { status: true } });
      if (!current || ['cancelled', 'delivered'].includes(current.status)) throw new ConflictError('Ce colis est clôturé.');
      if (existing && (existing.attempts >= 5 || existing.expiresAt <= new Date())) {
        await tx.otpCode.updateMany({ where: { type, isUsed: false }, data: { isUsed: true } });
      } else if (existing) return { code: existing.codeHash, phone };
    } else if (existing) return { code: existing.codeHash, phone };
    const code = generateDeliveryCode();
    await tx.otpCode.create({
      data: { type, phone, codeHash: code, isUsed: false, expiresAt: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000) }
    });
    return { code, phone };
  });
}

export const clientDeliveryCode = handle('parcel.deliveryCode', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  if (managedByPoint(parcel) && req.user.id !== parcel.senderId) throw new ForbiddenError();
  const { code, phone } = await getOrCreateDeliveryCode(parcel.id, parcel.receiverPhone, managedByPoint(parcel));
  if (isBrevoConfigured() && phone) {
    sendOtpSms({ phone, code, purpose: 'livraison' }).catch(() => { });
  }
  return ok(res, { message: 'Code de livraison', data: { code } });
});

export const driverConfirm = handle('driver.confirm', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  
  // ✅ Vérifier que le chauffeur est bien assigné
  if (parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas assigné à ce colis');
  }
  
  const result = await changeParcelStatus(req, parcel, 'confirmed', {
    ...req.body,
    description: 'Prise en charge confirmee par le chauffeur'
  });
  return ok(res, { message: 'Colis confirme', data: { parcel: serializeParcel(result.parcel), event: serializeParcelEvent(result.event) } });
});

export const driverPickup = handle('driver.pickup', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  
  if (parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas assigné à ce colis');
  }
  
  // Un code de collecte ne permet jamais de réaffecter la mission.
  const result = await changeParcelStatus(req, parcel, 'picked_up', { ...req.body, driverId: undefined });
  return ok(res, { message: 'Colis ramasse', data: { parcel: serializeParcel(result.parcel), event: serializeParcelEvent(result.event) } });
});

export const driverTransit = handle('driver.transit', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  
  if (parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas assigné à ce colis');
  }
  
  const result = await changeParcelStatus(req, parcel, 'in_transit', req.body);
  return ok(res, { message: 'Colis en transit', data: { parcel: serializeParcel(result.parcel), event: serializeParcelEvent(result.event) } });
});

export const driverArrived = handle('driver.arrived', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  
  if (parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas assigné à ce colis');
  }
  
  const result = await changeParcelStatus(req, parcel, 'arrived', req.body);
  return ok(res, { message: 'Colis arrive a la zone', data: { parcel: serializeParcel(result.parcel), event: serializeParcelEvent(result.event) } });
});

export const driverOutForDelivery = handle('driver.outForDelivery', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  
  if (parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas assigné à ce colis');
  }
  
  const result = await changeParcelStatus(req, parcel, 'out_for_delivery', req.body);
  const { code, phone } = await getOrCreateDeliveryCode(parcel.id, parcel.receiverPhone);
  if (isBrevoConfigured() && phone) {
    sendOtpSms({ phone, code, purpose: 'livraison' }).catch(() => { });
  }
  return ok(res, { message: 'Colis en livraison finale', data: { parcel: serializeParcel(result.parcel), event: serializeParcelEvent(result.event) } });
});

export const driverDeliver = handle('driver.deliver', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);

  if (parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas assigné à ce colis');
  }

  const {
    otp,
    deliveryPoints = null,
    signature = null,
    proofImage = null,
    recipientNote = null,
    location = null,
    locationLat = null,
    locationLng = null
  } = req.body;

  // Ne pas consommer un code de livraison si la collecte reste en attente.
  if (!parcel.pickupDate && await directReservation(prisma, parcel, req.user.id)) {
    throw new ConflictError('Confirmez d’abord la collecte auprès de l’expéditeur.');
  }

  // Des colis en cours portent encore deux codes déjà envoyés : les deux valent.
  const activeCodes = { type: `delivery:${parcel.id}`, isUsed: false };
  const otpRows = await prisma.otpCode.findMany({ where: activeCodes });
  const submitted = String(otp || '').trim();
  if (!submitted || !otpRows.some((row) => row.codeHash === submitted)) {
    await prisma.otpCode.updateMany({
      where: activeCodes,
      data: { attempts: { increment: 1 } }
    });
    // Au-delà de 15 erreurs, le code est remplacé : quatre chiffres ne doivent
    // pas pouvoir être devinés en les essayant tous.
    const retired = await prisma.otpCode.updateMany({
      where: { ...activeCodes, attempts: { gte: 15 } }, data: { isUsed: true }
    });
    if (retired.count) {
      await deliverPinAutoSend(parcel);
      throw new ConflictError('Trop d’essais. Un nouveau code est disponible chez l’expéditeur et le destinataire.');
    }
    throw new ValidationError(
      [{ path: 'otp', message: 'Code de livraison incorrect' }],
      'Code de livraison incorrect'
    );
  }
  // Deux confirmations simultanées ne doivent pas créditer deux gains.
  const claimedOtp = await prisma.otpCode.updateMany({
    where: activeCodes,
    data: { isUsed: true }
  });
  if (!claimedOtp.count) throw new ConflictError('La livraison est déjà en cours de confirmation.');

  // Les champs `signature` et `proofImage` du body sont des URLs
  // (upload préalable). `changeParcelStatus` écrit `signatureUrl` sur Parcel
  // et `photoUrl` sur ParcelEvent — il faut traduire pour que ces preuves
  // soient persistées. Historiquement passés sous leur nom brut, ils étaient
  // silencieusement ignorés.
  const result = await changeParcelStatus(req, parcel, 'delivered', {
    signatureUrl: signature,
    photoUrl: proofImage,
    location,
    locationLat,
    locationLng,
    notes: recipientNote,
    description: recipientNote
      ? `Livraison confirmée (code OTP) — ${recipientNote}`
      : 'Livraison confirmée par code OTP'
  });

  // Le résultat de l'UPDATE tient compte d'un éventuel IPN arrivé pendant
  // la remise. Les espèces ont déjà été remises directement au chauffeur.
  const parcelPrice = parcelAmount(result.parcel);
  const cash = channelOf(result.parcel) === 'cash';
  const settled = result.parcel.paymentStatus === 'completed';
  const isPaid = settled && !cash;
  let commission = 0;
  let driverEarning = 0;

  if (isPaid && parcelPrice > 0) {
    commission = await calculateCommission(parcelPrice);
    driverEarning = Math.max(0, parcelPrice - commission);
  }

  let points = 0;

  await prisma.$transaction(async (tx) => {
    points = await getDeliveryPoints(tx);

    await tx.score.upsert({
      where: { userId: req.user.id },
      update: {
        points: { increment: points },
        totalEarned: { increment: points },
        lastUpdated: new Date()
      },
      create: {
        userId: req.user.id,
        points: points,
        totalEarned: points
      }
    });

    await tx.scoreTransaction.create({
      data: {
        userId: req.user.id,
        amount: points,
        type: 'delivery_completed',
        source: 'system',
        parcelId: parcel.id,
        description: `Points chauffeur pour livraison terminée (${points} pts)`
      }
    });

    if (deliveryPoints) {
      await tx.parcel.update({
        where: { id: parcel.id },
        data: { deliveryPoints: deliveryPoints }
      });
    }

    if (isPaid && driverEarning > 0) {
      const wallet = await tx.wallet.upsert({
        where: { userId: req.user.id },
        update: {
          balance: { increment: driverEarning },
          totalDeposited: { increment: driverEarning },
          lastActivityAt: new Date(),
          lastDepositAt: new Date()
        },
        create: {
          userId: req.user.id,
          balance: driverEarning,
          totalDeposited: driverEarning,
          lastDepositAt: new Date(),
          lastActivityAt: new Date()
        }
      });

      await tx.walletTransaction.create({
        data: {
          walletUserId: req.user.id,
          type: 'deposit',
          amount: driverEarning,
          balanceBefore: Number(wallet.balance) - driverEarning,
          balanceAfter: Number(wallet.balance),
          parcelId: parcel.id,
          description: `Gain colis ${parcel.trackingNumber} (${driverEarning} FCFA, comm. ${commission} FCFA)`,
          origin: 'delivery',
          status: 'completed'
        }
      });
    }

    const notifBody = isPaid
      ? `+${points} pts · +${driverEarning} FCFA (colis ${parcel.trackingNumber}). Commission: ${commission} FCFA.`
      : cash
        ? `+${points} pts (colis ${parcel.trackingNumber}). ` + (settled ? 'Espèces validées.'
          : result.parcel.paymentStatus === 'processing' ? 'Règlement en vérification.' : 'Déclarez les espèces uniquement après encaissement.')
        : `+${points} pts (colis ${parcel.trackingNumber}). Votre gain sera crédité après confirmation PayDunya.`;

    await tx.notification.create({
      data: {
        userId: req.user.id,
        type: 'delivery_completed',
        title: 'Livraison terminée',
        body: notifBody,
        data: {
          parcelId: parcel.id,
          points: points,
          earning: driverEarning,
          commission: commission,
          paid: settled
        }
      }
    });

    if (parcel.senderId) {
      await tx.notification.create({
        data: {
          userId: parcel.senderId,
          type: 'parcel_delivered',
          title: 'Colis livré',
          body: `Votre colis ${parcel.trackingNumber} a été livré avec succès.`,
          data: { parcelId: parcel.id }
        }
      });
    }

    if (isPaid) {
      await notifyAdmins(tx, 'delivery_completed',
        `Livraison + paiement : ${parcel.trackingNumber}`,
        `Chauffeur: ${driverEarning} FCFA crédités. Commission: ${commission} FCFA.`,
        { parcelId: parcel.id, driverEarning, commission }
      );
    } else if (!settled && result.parcel.paymentStatus !== 'processing') {
      await notifyAdmins(tx, 'delivery_unpaid',
        `Livraison en attente de paiement · ${parcel.trackingNumber}`,
        cash ? 'En attente de déclaration des espèces par le chauffeur.' : 'En attente de confirmation PayDunya.',
        { parcelId: parcel.id, amount: parcelPrice }
      );
    }
  });

  return ok(res, {
    message: 'Livraison confirmée',
    data: {
      parcel: serializeParcel(result.parcel, { redactPayment: true }),
      score: { credited: points },
      wallet: isPaid ? { earning: driverEarning, commission } : { pending: !settled },
      deliveryPoints: deliveryPoints
    }
  });
});

/**
 * Ajout d'une preuve de livraison (photo, signature, note) **après** que
 * `driverDeliver` ait validé l'OTP. Historiquement, le mobile proposait cet
 * écran en secondary action du succès de livraison mais le bouton ne faisait
 * qu'un pop silencieux — aucune donnée n'atteignait le serveur. Cet endpoint
 * ferme ce gap sans changer le contrat de `driverDeliver` (qui garde ses
 * champs `signature`/`proofImage` pour les clients qui joignent la preuve
 * en une seule requête).
 *
 * Invariants :
 *  - le colis doit être `delivered` (on ne peut pas ajouter une preuve avant
 *    la validation OTP — sinon ce serait une injection post-coup).
 *  - le colis doit être assigné au driver courant.
 *  - photoUrl/signatureUrl sont des URLs déjà uploadées (`/uploads/*`), pas
 *    des blobs base64 : on reste côté métier, pas côté transport binaire.
 *
 * Effets :
 *  - update `parcel.signatureUrl` si fourni.
 *  - ajout d'un `parcelEvent` traçable (action `delivery_proof_added`).
 *  - création d'un `ParcelMedia` pour la photo si fournie (idempotence par
 *    requestId gérée par `saveMedia`).
 */
export const driverAttachDeliveryProof = handle('driver.proof', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  if (parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas assigné à ce colis');
  }
  if (parcel.status !== 'delivered') {
    throw new ConflictError('La preuve ne peut être ajoutée qu\'après livraison confirmée.');
  }

  const { photoUrl = null, signatureUrl = null, note = null, requestId = null } = req.body ?? {};
  // Au moins l'un des trois doit être présent — sinon l'appel ne fait rien.
  if (!photoUrl && !signatureUrl && !note) {
    throw new ValidationError(
      [{ path: 'body', message: 'Au moins photoUrl, signatureUrl ou note est requis' }],
      'Preuve vide'
    );
  }
  // Validation légère des URLs : on refuse les chaînes manifestement malformées
  // mais on laisse passer les URLs absolues et les chemins `/uploads/...`.
  function isPlausibleMediaUrl(value) {
    if (typeof value !== 'string' || value.length > 2000) return false;
    return /^https?:\/\//.test(value) || value.startsWith('/uploads/');
  }
  if (photoUrl != null && !isPlausibleMediaUrl(photoUrl)) {
    throw new ValidationError([{ path: 'photoUrl', message: 'URL de photo invalide' }]);
  }
  if (signatureUrl != null && !isPlausibleMediaUrl(signatureUrl)) {
    throw new ValidationError([{ path: 'signatureUrl', message: 'URL de signature invalide' }]);
  }
  if (note != null && (typeof note !== 'string' || note.length > 1000)) {
    throw new ValidationError([{ path: 'note', message: 'Note invalide (max 1000 car.)' }]);
  }

  const updated = await prisma.$transaction(async (tx) => {
    const data = {};
    if (signatureUrl) data.signatureUrl = signatureUrl;
    const parcelAfter = Object.keys(data).length
      ? await tx.parcel.update({ where: { id: parcel.id }, data, include: parcelInclude })
      : await tx.parcel.findUnique({ where: { id: parcel.id }, include: parcelInclude });

    await tx.parcelEvent.create({
      data: {
        parcelId: parcel.id,
        status: 'delivered',
        description: note
          ? `Preuve de livraison ajoutée — ${note}`
          : 'Preuve de livraison ajoutée',
        photoUrl: photoUrl || null,
        userId: req.user.id,
        userName: req.user.fullName,
        userRole: req.user.role,
        metadata: {
          signatureUrl: signatureUrl || null,
          note: note || null,
          requestId: requestId || null,
        }
      }
    });

    if (photoUrl) {
      // Idempotent : la media est attachée au colis. Si le client ré-essaie
      // avec le même requestId, `saveMedia` renverra la ligne existante.
      await saveMedia({
        user: req.user,
        requestId,
        parcelId: parcel.id,
        mediaType: 'photo',
        filename: 'delivery-proof.jpg',
        url: photoUrl,
        checksum: null,
      });
    }

    await audit(tx, req, {
      action: 'parcel.delivery_proof_added',
      entityType: 'parcel',
      entityId: parcel.id,
      afterData: {
        hasPhoto: Boolean(photoUrl),
        hasSignature: Boolean(signatureUrl),
        hasNote: Boolean(note),
      },
    });

    return parcelAfter;
  });

  return ok(res, {
    message: 'Preuve enregistrée',
    data: { parcel: serializeParcel(updated) }
  });
});

// ============================================================
// PUBLIC
// ============================================================

export const freeParcels = handle('public.freeParcels', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = { status: 'free', isFreeForBidding: true, deletedAt: null };
  const [total, parcels] = await Promise.all([
    prisma.parcel.count({ where }),
    prisma.parcel.findMany({ where, include: parcelInclude, orderBy: { createdAt: 'desc' }, skip, take: limit })
  ]);
  return ok(res, { message: 'Annonces', data: { parcels: parcels.map(serializePublicFreeParcel) }, meta: paginationMeta({ page, limit, total }) });
});

export const trackParcel = handle('public.trackParcel', async (req, res) => {
  const parcel = await prisma.parcel.findUnique({
    where: { trackingNumber: req.params.trackingNumber },
    include: parcelInclude
  });
  if (!parcel || parcel.deletedAt) throw new NotFoundError('Colis introuvable');
  const [driverLocation, eta, anomalies] = await Promise.all([
    buildPublicDriverLocation(parcel),
    buildPublicEta(parcel),
    buildPublicAnomalies(parcel)
  ]);
  return ok(res, {
    message: 'Suivi colis',
    data: {
      parcel: serializePublicTrackingParcel(parcel),
      events: parcel.events.map(serializePublicParcelEvent),
      driverLocation,
      eta,
      anomalies
    }
  });
});

// Les mises à jour de carte ne chargent ni les médias, ni les offres, ni les
// paiements à chaque passage : uniquement l’état et la dernière mesure GPS.
export const trackParcelLocation = handle('public.trackParcelLocation', async (req, res) => {
  const parcel = await prisma.parcel.findUnique({
    where: { trackingNumber: req.params.trackingNumber },
    select: {
      id: true,
      trackingNumber: true,
      status: true,
      assignedDriverId: true,
      deletedAt: true,
      updatedAt: true,
      arrivalZone: { select: { latitude: true, longitude: true } },
      departureZone: { select: { latitude: true, longitude: true } }
    }
  });
  if (!parcel || parcel.deletedAt) throw new NotFoundError('Colis introuvable');
  res.set('Cache-Control', 'no-store');
  const [driverLocation, eta, anomalies] = await Promise.all([
    buildPublicDriverLocation(parcel),
    buildPublicEta(parcel),
    buildPublicAnomalies(parcel)
  ]);
  return ok(res, {
    data: {
      trackingNumber: parcel.trackingNumber,
      status: parcel.status,
      updatedAt: parcel.updatedAt,
      driverLocation,
      eta,
      anomalies
    }
  });
});

/**
 * Derniere position connue du chauffeur pour ce colis, exposee au client.
 *
 * La position n'est « live » que pendant le transport. Avant prise en charge
 * et apres livraison on renvoie `{ available: false }` sans inventer de
 * coordonnees. On ne remonte jamais l'historique complet : uniquement la ligne
 * la plus recente (parcelId + createdAt DESC), avec son horodatage.
 */
async function buildPublicDriverLocation(parcel) {
  if (!parcel.assignedDriverId || !GPS_LIVE_PARCEL_STATUSES.includes(parcel.status)) {
    return { available: false };
  }

  const latest = await prisma.driverLocation.findFirst({
    where: { parcelId: parcel.id, driverId: parcel.assignedDriverId },
    orderBy: { createdAt: 'desc' }
  });

  if (!latest) return { available: false };

  return {
    available: true,
    latitude: coordNumber(latest.latitude),
    longitude: coordNumber(latest.longitude),
    accuracy: coordNumber(latest.accuracy),
    updatedAt: latest.createdAt.toISOString(),
    // Une dernière position peut rester utile sans être présentée comme live.
    isLive: Date.now() - latest.createdAt.getTime() <= 120000 && latest.createdAt.getTime() <= Date.now() + 5000
  };
}

function coordNumber(value) {
  if (value === null || value === undefined) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * ETA dynamique du colis, calculée à partir de la dernière position GPS et
 * des positions de la fenêtre récente. Retourne `null` si le trajet n'est
 * pas en cours, si la position est inconnue/vieille, ou si les coordonnées
 * d'arrivée manquent. Jamais d'exception vers l'endpoint tracking : en cas
 * d'erreur de lecture SystemConfig on retombe sur les defaults.
 */
async function buildPublicEta(parcel, { arrivalLatitude, arrivalLongitude } = {}, now = new Date()) {
  if (!parcel.assignedDriverId || !GPS_LIVE_PARCEL_STATUSES.includes(parcel.status)) {
    return null;
  }

  const lat = coordNumber(arrivalLatitude ?? parcel.arrivalZone?.latitude);
  const lng = coordNumber(arrivalLongitude ?? parcel.arrivalZone?.longitude);
  if (lat == null || lng == null) return null;

  const config = await readEtaConfig();
  // Kill-switch opéré depuis super-admin : renvoie `eta: null` partout tant
  // que le flag est à false. Le mobile retombe sur estimatedDeliveryDate.
  if (config.enabled === false) return null;
  const windowStart = new Date(now.getTime() - config.recentWindowMinutes * 60 * 1000);

  const recent = await prisma.driverLocation.findMany({
    where: {
      parcelId: parcel.id,
      driverId: parcel.assignedDriverId,
      createdAt: { gte: windowStart, lte: now }
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: { latitude: true, longitude: true, createdAt: true }
  });

  // La plus récente globale : si aucune dans la fenêtre, on remonte
  // au-delà pour détecter une position stale et laisser computeEta trancher.
  let latest = recent[0] ?? null;
  if (!latest) {
    latest = await prisma.driverLocation.findFirst({
      where: { parcelId: parcel.id, driverId: parcel.assignedDriverId },
      orderBy: { createdAt: 'desc' },
      select: { latitude: true, longitude: true, createdAt: true }
    });
  }
  if (!latest) return null;

  return computeEta({
    lastLocation: {
      latitude: coordNumber(latest.latitude),
      longitude: coordNumber(latest.longitude),
      createdAt: latest.createdAt
    },
    recentLocations: recent.map((r) => ({
      latitude: coordNumber(r.latitude),
      longitude: coordNumber(r.longitude),
      createdAt: r.createdAt
    })),
    destination: { latitude: lat, longitude: lng },
    status: parcel.status,
    config,
    now
  });
}

/**
 * Anomalies trajet calculées à partir de la dernière position et des
 * positions de la fenêtre récente. Retourne [] quand le trajet n'est pas
 * actif, quand le flag `anomaly.enabled` est à false, ou en cas d'erreur.
 * Jamais d'exception vers l'endpoint tracking.
 */
async function buildPublicAnomalies(
  parcel,
  { departureLatitude, departureLongitude, arrivalLatitude, arrivalLongitude } = {},
  now = new Date()
) {
  if (!parcel.assignedDriverId || !GPS_LIVE_PARCEL_STATUSES.includes(parcel.status)) {
    return [];
  }

  const config = await readAnomalyConfig();
  if (config.enabled === false) return [];

  const windowStart = new Date(now.getTime() - config.recentWindowMinutes * 60 * 1000);
  const recent = await prisma.driverLocation.findMany({
    where: {
      parcelId: parcel.id,
      driverId: parcel.assignedDriverId,
      createdAt: { gte: windowStart, lte: now }
    },
    orderBy: { createdAt: 'desc' },
    take: 50,
    select: { latitude: true, longitude: true, createdAt: true }
  });

  let latest = recent[0] ?? null;
  if (!latest) {
    latest = await prisma.driverLocation.findFirst({
      where: { parcelId: parcel.id, driverId: parcel.assignedDriverId },
      orderBy: { createdAt: 'desc' },
      select: { latitude: true, longitude: true, createdAt: true }
    });
  }

  const depLat = coordNumber(departureLatitude ?? parcel.departureZone?.latitude);
  const depLng = coordNumber(departureLongitude ?? parcel.departureZone?.longitude);
  const arrLat = coordNumber(arrivalLatitude ?? parcel.arrivalZone?.latitude);
  const arrLng = coordNumber(arrivalLongitude ?? parcel.arrivalZone?.longitude);

  const findings = detectAnomalies({
    lastLocation: latest
      ? {
          latitude: coordNumber(latest.latitude),
          longitude: coordNumber(latest.longitude),
          createdAt: latest.createdAt
        }
      : null,
    recentLocations: recent.map((r) => ({
      latitude: coordNumber(r.latitude),
      longitude: coordNumber(r.longitude),
      createdAt: r.createdAt
    })),
    departure: { latitude: depLat, longitude: depLng },
    arrival: { latitude: arrLat, longitude: arrLng },
    status: parcel.status,
    config,
    now
  });

  // Journalise les findings pour alimenter les métriques pilote. Pas de
  // await bloquant : si la DB tousse, on ne casse pas l'endpoint tracking.
  if (findings.length > 0) {
    void journalizeAnomalies({ parcelId: parcel.id, findings });
  }

  return findings;
}

export const publicParcelEvents = handle('public.parcelEvents', async (req, res) => {
  const events = await prisma.parcelEvent.findMany({ where: { parcelId: req.params.parcelId }, orderBy: { createdAt: 'asc' } });
  return ok(res, { message: 'Evenements colis', data: { events: events.map(serializePublicParcelEvent) } });
});

export const publicParcelBids = handle('public.parcelBids', async (req, res) => {
  const bids = await prisma.bid.findMany({
    where: { parcelId: req.params.parcelId },
    // L'historique alimente le dernier prix et son commentaire dans la liste.
    include: { driver: true, negotiationMessages: { orderBy: { createdAt: 'asc' } } },
    orderBy: { createdAt: 'desc' }
  });
  const owner = req.user && await prisma.parcel.count({ where: { id: req.params.parcelId, senderId: req.user.id } });
  // Le texte et la voix peuvent contenir un numéro : ils restent entre les parties.
  const serialized = bids.map((bid) => (owner || isStaff(req.user) || bid.driverId === req.user?.id
    ? serializePublicBid(bid)
    : { ...serializePublicBid(bid), message: null, responseMessage: null, lastMessage: null, audioUrl: null }));
  // Scoring additif : si le flag est désactivé ou si le scoring échoue, on
  // retombe sur l'ordre chronologique existant (non-breaking).
  try {
    const config = await readDriverScoringConfig();
    const scored = scoreBids(
      bids.map((b, i) => ({
        id: serialized[i]?.id ?? b.id,
        price: b.price != null ? Number(b.price) : null,
        driverRating: b.driver?.rating != null ? Number(b.driver.rating) : null,
        // V1 : distance et ponctualité non encore calculées côté serveur → neutres.
        distanceKm: null,
        onTimeRatio: null,
        // Pour l'instant on considère que tout chauffeur accepte tout type.
        acceptsParcelType: true
      })),
      { config }
    );
    for (let i = 0; i < serialized.length; i++) {
      serialized[i].score = scored[i]?.score ?? null;
      serialized[i].scoreBreakdown = scored[i]?.breakdown ?? null;
    }
  } catch (error) {
    req.log?.warn({ error, component: 'driver-scoring' }, 'Scoring des offres indisponible');
  }
  return ok(res, { message: 'Offres colis', data: { bids: serialized } });
});

export const parcelTimeline = handle('parcel.timeline', async (req, res) => {
  await findReadableParcel(req.user, req.params.parcelId);
  const events = await prisma.parcelEvent.findMany({ where: { parcelId: req.params.parcelId }, orderBy: { createdAt: 'asc' } });
  return ok(res, { message: 'Timeline colis', data: { events: events.map(serializeParcelEvent) } });
});

export const addParcelNote = handle('parcel.addNote', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  const notes = [parcel.notes, req.body.note].filter(Boolean).join('\n');
  const updated = await prisma.parcel.update({ where: { id: parcel.id }, data: { notes }, include: parcelInclude });
  return ok(res, { message: 'Note ajoutee', data: { parcel: serializeParcel(updated), note: req.body.note } });
});

export const getParcelNotes = handle('parcel.notes', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  const notes = parcel.notes ? parcel.notes.split('\n').map((note, index) => ({ id: `${parcel.id}-${index}`, note })) : [];
  return ok(res, { message: 'Notes colis', data: { notes } });
});

export const deliveryProof = handle('parcel.proof', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  return ok(res, { message: 'Preuve livraison', data: { proof: { signatureUrl: parcel.signatureUrl, photoUrls: serializeParcel(parcel).photoUrls } } });
});

async function pricingConfig() {
  const [baseFee, pricePerKg, pricePerKm, urgentFee, insuranceFee] = await Promise.all([
    getConfigValue('pricing.baseFee', 1000),
    getConfigValue('pricing.pricePerKg', 500),
    // Nul par défaut : aucun tarif ne change tant que l'administration ne le fixe pas.
    getConfigValue('pricing.pricePerKm', 0),
    getConfigValue('pricing.urgentFee', 1000),
    getConfigValue('pricing.insuranceFee', 1000)
  ]);
  return {
    baseFee: number(baseFee, 1000),
    pricePerKg: number(pricePerKg, 500),
    pricePerKm: number(pricePerKm, 0),
    urgentFee: number(urgentFee, 1000),
    insuranceFee: number(insuranceFee, 1000)
  };
}

async function estimateDistanceFee({ departureZoneId, arrivalZoneId }, pricePerKm) {
  if (!(pricePerKm > 0) || !UUID_PATTERN.test(departureZoneId ?? '') || !UUID_PATTERN.test(arrivalZoneId ?? '')) return 0;
  const zones = await prisma.zone.findMany({
    where: { id: { in: [departureZoneId, arrivalZoneId] } }, select: { id: true, latitude: true, longitude: true }
  });
  const from = zones.find((zone) => zone.id === departureZoneId);
  const to = zones.find((zone) => zone.id === arrivalZoneId);
  if ([from?.latitude, from?.longitude, to?.latitude, to?.longitude].some((value) => value == null)) return 0;
  const { routeFactor } = await readEtaConfig();
  const km = distanceKm(Number(from.latitude), Number(from.longitude), Number(to.latitude), Number(to.longitude)) * routeFactor;
  // Arrondi à 50 FCFA : un prix que l'on peut payer en espèces.
  return Math.round((km * pricePerKm) / 50) * 50;
}

export const estimateParcel = handle('parcel.estimate', async (req, res) => {
  const weight = number(req.body.weight, 1);
  const pricing = await pricingConfig();
  const urgentFee = req.body.isUrgent ? pricing.urgentFee : 0;
  const insuranceFee = req.body.isInsured ? pricing.insuranceFee : 0;
  const distanceFee = await estimateDistanceFee(req.body, pricing.pricePerKm);
  const total = pricing.baseFee + weight * pricing.pricePerKg + distanceFee + urgentFee + insuranceFee;
  return ok(res, {
    message: 'Estimation prix',
    data: {
      estimate: {
        amount: total,
        currency: 'XOF',
        baseFee: pricing.baseFee,
        pricePerKg: pricing.pricePerKg,
        distanceFee,
        urgentFee,
        insuranceFee
      }
    }
  });
});

// ============================================================
// BIDS - Offres
// ============================================================

export const createBid = handle('bid.create', async (req, res) => {
  await assertDriverVerified(req);
  if (!(Number(req.body.price) > 0) || Number(req.body.price) >= 1e10) {
    throw new ValidationError([{ path: 'price', message: 'Un prix valide est requis' }]);
  }
  const parcel = await prisma.parcel.findFirst({ where: { id: req.body.parcelId, status: 'free', isFreeForBidding: true } });
  if (!parcel) throw new NotFoundError('Annonce introuvable');
  const bid = await prisma.$transaction(async (tx) => {
    const created = await tx.bid.upsert({
      where: { parcelId_driverId: { parcelId: parcel.id, driverId: req.user.id } },
      update: { price: decimal(req.body.price, '0'), message: req.body.message, audioUrl: req.body.audioUrl, status: 'pending', lastOfferBy: 'driver' },
      create: { parcelId: parcel.id, driverId: req.user.id, price: decimal(req.body.price, '0'), message: req.body.message, audioUrl: req.body.audioUrl, lastOfferBy: 'driver' },
      include: { driver: true }
    });
    await notify(tx, {
      userId: parcel.senderId,
      parcelId: parcel.id,
      bidId: created.id,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'bid_created',
      title: 'Nouvelle offre chauffeur',
      body: `${req.user.fullName} propose ${created.price} XOF pour votre colis.`,
      priority: 'high'
    });
    return created;
  });
  return ok(res, { status: 201, message: 'Offre envoyee', data: { bid: serializeBid(bid) } });
});

export const acceptBid = handle('bid.accept', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  const result = await prisma.$transaction(async (tx) => {
    const bid = await lockOpenBid(tx, parcel.id, req.params.bidId);
    if (lastOfferSide(bid) === 'client') {
      throw new ConflictError('Vous avez fait la dernière proposition : attendez la réponse du chauffeur');
    }
    await assertCanAcceptNewDelivery(tx, bid.driverId);

    await tx.bid.updateMany({ where: { parcelId: parcel.id, id: { not: bid.id } }, data: { status: 'rejected', respondedAt: new Date() } });
    const accepted = await tx.bid.update({
      where: { id: bid.id },
      data: { status: 'accepted', responseMessage: req.body.responseMessage, respondedAt: new Date() },
      include: { driver: true }
    });
    const updatedParcel = await tx.parcel.update({
      where: { id: parcel.id },
      data: { 
        status: 'confirmed', 
        assignedDriverId: bid.driverId,
        selectedBidId: bid.id, 
        negotiatedPrice: bid.price, 
        totalAmount: bid.price 
      },
      include: parcelInclude
    });
    await tx.parcelEvent.create({
      data: { parcelId: parcel.id, status: 'confirmed', description: 'Offre chauffeur acceptee', userId: req.user.id, userName: req.user.fullName, userRole: req.user.role }
    });
    await audit(tx, req, { action: 'bid.accept', entityType: 'bid', entityId: bid.id, afterData: { status: 'accepted' } });

    const commitmentFee = await getCommitmentFee(tx);
    if (commitmentFee > 0) {
      await tx.score.upsert({
        where: { userId: bid.driverId },
        update: { points: { decrement: commitmentFee }, totalSpent: { increment: commitmentFee }, lastUpdated: new Date() },
        create: { userId: bid.driverId, points: 0, totalSpent: commitmentFee }
      });
      await tx.scoreTransaction.create({
        data: { userId: bid.driverId, amount: -commitmentFee, type: 'commitment_fee', source: 'system', parcelId: parcel.id, description: 'Engagement chauffeur sur le colis' }
      });
    }

    await notify(tx, {
      userId: bid.driverId,
      parcelId: parcel.id,
      bidId: bid.id,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'bid_accepted',
      title: 'Offre acceptee',
      body: `Votre offre pour ${parcel.trackingNumber} a ete acceptee.`
    });
    return { parcel: updatedParcel, bid: accepted };
  });

  await notifyBusinessStatus(result.parcel);
  return ok(res, { message: 'Offre acceptee', data: { parcel: serializeParcel(result.parcel), bid: serializeBid(result.bid) } });
});

export const rejectBid = handle('bid.reject', async (req, res) => {
  const parcel = await findAccessibleParcel(req.user, req.params.parcelId);
  const bid = await prisma.$transaction(async (tx) => {
    const open = await lockOpenBid(tx, parcel.id, req.params.bidId);
    return tx.bid.update({
      where: { id: open.id },
      data: { status: 'rejected', responseMessage: req.body.responseMessage, respondedAt: new Date() },
      include: { driver: true }
    });
  });
  return ok(res, { message: 'Offre rejetee', data: { bid: serializeBid(bid) } });
});

export const clientBidStats = handle('bid.clientStats', async (req, res) => {
  const where = { parcel: { senderId: req.user.id } };
  const [received, pending, accepted, rejected] = await Promise.all([
    prisma.bid.count({ where }),
    prisma.bid.count({ where: { ...where, status: 'pending' } }),
    prisma.bid.count({ where: { ...where, status: 'accepted' } }),
    prisma.bid.count({ where: { ...where, status: 'rejected' } })
  ]);
  return ok(res, { message: 'Stats offres', data: { stats: { received, pending, accepted, rejected } } });
});

export const clientBidsReceived = handle('bid.clientReceived', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = { parcel: { senderId: req.user.id } };
  const [total, bids] = await Promise.all([
    prisma.bid.count({ where }),
    prisma.bid.findMany({
      where,
      include: {
        driver: { include: { vehicles: { where: { deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 1, select: { type: true } } } },
        parcel: true,
        negotiationMessages: { orderBy: { createdAt: 'asc' } }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    })
  ]);
  const data = bids.map((b) => ({
    ...serializeBid(b, { viewer: req.user }),
    parcel: b.parcel
      ? { id: b.parcel.id, trackingNumber: b.parcel.trackingNumber, status: b.parcel.status, receiverName: b.parcel.receiverName }
      : null
  }));
  return ok(res, { message: 'Offres recues', data: { bids: data }, meta: paginationMeta({ page, limit, total }) });
});

export const driverBidsSent = handle('bid.driverSent', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = { driverId: req.user.id };
  const [total, bids] = await Promise.all([
    prisma.bid.count({ where }),
    prisma.bid.findMany({
      where,
      include: {
        driver: true,
        parcel: true,
        negotiationMessages: { orderBy: { createdAt: 'asc' } }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    })
  ]);
  return ok(res, { message: 'Offres envoyees', data: { bids: bids.map(b => serializeBid(b, { viewer: req.user })) }, meta: paginationMeta({ page, limit, total }) });
});

// ============================================================
// NEGOCIATION - Contre-offres
// ============================================================

export const getBidNegotiation = handle('bid.negotiation.get', async (req, res) => {
  const { bidId } = req.params;

  const bid = await prisma.bid.findFirst({
    where: {
      id: bidId,
      OR: [
        { parcel: { senderId: req.user.id } },
        { driverId: req.user.id }
      ]
    },
    include: {
      driver: {
        select: {
          id: true,
          fullName: true,
          profilePhoto: true,
          phone: true,
          rating: true
        }
      },
      parcel: {
        // departureCity/arrivalCity appartiennent aux annonces, pas aux colis :
        // la ville vient de la zone, du garage a defaut.
        include: {
          departureZone: true,
          arrivalZone: true,
          departureGarage: true,
          arrivalGarage: true
        }
      },
      negotiationMessages: {
        include: {
          fromUser: {
            select: {
              id: true,
              fullName: true,
              profilePhoto: true
            }
          }
        },
        orderBy: { createdAt: 'asc' }
      }
    }
  });

  if (!bid) {
    throw new NotFoundError('Offre introuvable ou non autorisée');
  }

  const lastEntry = bid.negotiationMessages.length
    ? bid.negotiationMessages[bid.negotiationMessages.length - 1]
    : null;
  const lastOfferBy = bid.lastOfferBy || lastEntry?.fromUserRole || 'driver';
  const isOpen = bid.status === 'pending' || bid.status === 'countered';
  const viewerRole = bid.driverId === req.user.id ? 'driver' : 'client';

  return ok(res, {
    message: 'Détails de la négociation',
    data: {
      bid: {
        id: bid.id,
        price: Number(bid.price),
        message: bid.message,
        status: bid.status,
        createdAt: bid.createdAt,
        updatedAt: bid.updatedAt,
        driver: {
          id: bid.driver.id,
          fullName: bid.driver.fullName,
          profilePhoto: bid.driver.profilePhoto,
          phone: bid.status === 'accepted' ? bid.driver.phone : undefined,
          rating: bid.driver.rating
        },
        parcel: {
          id: bid.parcel.id,
          trackingNumber: bid.parcel.trackingNumber,
          status: bid.parcel.status,
          departureCity: bid.parcel.departureZone?.city ?? bid.parcel.departureGarage?.city ?? null,
          arrivalCity: bid.parcel.arrivalZone?.city ?? bid.parcel.arrivalGarage?.city ?? null,
          price: Number(bid.parcel.price ?? 0),
          proposedPrice: Number(bid.parcel.proposedPrice ?? 0),
          description: bid.parcel.description,
          weight: Number(bid.parcel.weight ?? 0),
          senderName: bid.parcel.senderName
        },
        negotiationHistory: bid.negotiationMessages.map(msg => ({
          id: msg.id,
          fromUserId: msg.fromUserId,
          fromUserRole: msg.fromUserRole,
          price: Number(msg.price),
          message: msg.message,
          createdAt: msg.createdAt,
          sender: msg.fromUser ? {
            id: msg.fromUser.id,
            fullName: msg.fromUser.fullName,
            profilePhoto: msg.fromUser.profilePhoto
          } : null
        })),
        canNegotiate: bid.status === 'pending' || bid.status === 'countered',
        lastOfferBy,
        lastPrice: Number(lastEntry?.price ?? bid.price),
        lastMessage: lastEntry?.message ?? bid.responseMessage ?? bid.message ?? null,
        // Seul le camp qui n'a pas pose le dernier prix peut accepter.
        canAccept: isOpen && lastOfferBy !== viewerRole,
        canClientAccept: isOpen && lastOfferBy === 'driver',
        canDriverAccept: isOpen && lastOfferBy === 'client',
        viewerRole
      }
    }
  });
});

export const clientCounterBid = handle('bid.counter', async (req, res) => {
  const { bidId } = req.params;
  const { price, message } = req.body;

  if (!(Number(price) > 0) || Number(price) >= 1e10) {
    throw new ValidationError([{ path: 'price', message: 'Un prix valide est requis' }]);
  }

  const result = await prisma.$transaction(async (tx) => {
    const found = await tx.bid.findFirst({
      where: {
        id: bidId,
        parcel: { senderId: req.user.id }
      },
      include: { parcel: true, driver: true }
    });

    if (!found) {
      throw new NotFoundError('Offre introuvable ou non autorisée');
    }
    const bid = await lockOpenBid(tx, found.parcelId, bidId);

    if (bid.status !== 'pending' && bid.status !== 'countered') {
      throw new ConflictError('Cette offre n\'est plus négociable');
    }
    if (lastOfferSide(bid) === 'client') {
      throw new ConflictError('Votre contre-offre est déjà envoyée : attendez la réponse du chauffeur');
    }

    const updatedBid = await tx.bid.update({
      where: { id: bidId },
      data: {
        price: decimal(price, '0'),
        responseMessage: message || `Contre-offre à ${price} FCFA`,
        status: 'countered',
        lastOfferBy: 'client',
        respondedAt: new Date()
      },
      include: { driver: true, parcel: true }
    });

    await tx.negotiationMessage.create({
      data: {
        bidId: bidId,
        fromUserId: req.user.id,
        fromUserRole: 'client',
        price: decimal(price, '0'),
        message: message || `Contre-offre à ${price} FCFA`
      }
    });

    await notify(tx, {
      userId: bid.driverId,
      parcelId: bid.parcelId,
      bidId: bidId,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'bid_countered',
      title: 'Contre-offre reçue',
      body: `${req.user.fullName} propose ${price} FCFA pour votre offre.`,
      data: { bidId, price, parcelId: bid.parcelId },
      priority: 'high'
    });

    return updatedBid;
  });

  return ok(res, {
    message: 'Contre-offre envoyée',
    data: {
      bid: {
        id: result.id,
        price: Number(result.price),
        status: result.status,
        message: result.responseMessage,
        updatedAt: result.updatedAt
      }
    }
  });
});

export const driverRespondCounter = handle('bid.respondCounter', async (req, res) => {
  const { bidId } = req.params;
  const { action, price, message } = req.body;

  if (action !== undefined && !['accept', 'counter'].includes(action)) {
    throw new ValidationError([{ path: 'action', message: 'Action invalide (accept ou counter)' }]);
  }
  const accept = req.body.accept === true || action === 'accept';

  const result = await prisma.$transaction(async (tx) => {
    const found = await tx.bid.findFirst({
      where: {
        id: bidId,
        driverId: req.user.id
      },
      include: { parcel: true, driver: true }
    });

    if (!found) {
      throw new NotFoundError('Offre introuvable ou non autorisée');
    }
    const bid = await lockOpenBid(tx, found.parcelId, bidId);

    if (bid.status !== 'countered') {
      throw new ConflictError('Cette offre n\'est plus négociable');
    }
    // Le dernier prix fait foi : on n'accepte jamais sa propre proposition.
    const lastSide = lastOfferSide(bid);
    if (accept && lastSide !== 'client') {
      throw new ConflictError('Vous avez fait la dernière proposition : attendez la réponse du client');
    }
    if (!accept && lastSide === 'driver') {
      throw new ConflictError('Votre contre-offre est déjà envoyée : attendez la réponse du client');
    }

    let updatedBid;

    if (accept) {
      await assertCanAcceptNewDelivery(tx, req.user.id);

      updatedBid = await tx.bid.update({
        where: { id: bidId },
        data: {
          status: 'accepted',
          responseMessage: message || 'Contre-offre acceptée',
          respondedAt: new Date()
        },
        include: { driver: true, parcel: true }
      });

      await tx.parcel.update({
        where: { id: bid.parcelId },
        data: {
          status: 'confirmed',
          assignedDriverId: req.user.id,
          selectedBidId: bidId,
          negotiatedPrice: bid.price,
          totalAmount: bid.price
        }
      });

      await tx.bid.updateMany({
        where: {
          parcelId: bid.parcelId,
          id: { not: bidId }
        },
        data: {
          status: 'rejected',
          respondedAt: new Date()
        }
      });

      await notify(tx, {
        userId: bid.parcel.senderId,
        parcelId: bid.parcelId,
        bidId: bidId,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'bid_accepted',
        title: 'Offre acceptée',
        body: `${req.user.fullName} a accepté votre contre-offre de ${bid.price} FCFA.`,
        data: { bidId, price: Number(bid.price), parcelId: bid.parcelId },
        priority: 'high'
      });

    } else if (Number(price) > 0 && Number(price) < 1e10) {
      updatedBid = await tx.bid.update({
        where: { id: bidId },
        data: {
          price: decimal(price, '0'),
          responseMessage: message || `Contre-offre à ${price} FCFA`,
          status: 'countered',
          lastOfferBy: 'driver',
          respondedAt: new Date()
        },
        include: { driver: true, parcel: true }
      });

      await tx.negotiationMessage.create({
        data: {
          bidId: bidId,
          fromUserId: req.user.id,
          fromUserRole: 'driver',
          price: decimal(price, '0'),
          message: message || `Contre-offre à ${price} FCFA`
        }
      });

      await notify(tx, {
        userId: bid.parcel.senderId,
        parcelId: bid.parcelId,
        bidId: bidId,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'bid_countered',
        title: 'Nouvelle proposition',
        body: `${req.user.fullName} propose ${price} FCFA.`,
        data: { bidId, price, parcelId: bid.parcelId },
        priority: 'high'
      });
    } else {
      throw new ValidationError([{ path: 'price', message: 'Un prix est requis pour la contre-offre' }]);
    }

    return updatedBid;
  });

  if (accept) await notifyBusinessStatus(result.parcelId);
  return ok(res, {
    message: accept ? 'Offre acceptée' : 'Contre-offre envoyée',
    data: {
      bid: {
        id: result.id,
        price: Number(result.price),
        status: result.status,
        message: result.responseMessage,
        updatedAt: result.updatedAt
      }
    }
  });
});

export const clientAcceptBid = handle('bid.clientAccept', async (req, res) => {
  const { bidId } = req.params;

  const result = await prisma.$transaction(async (tx) => {
    const found = await tx.bid.findFirst({
      where: {
        id: bidId,
        parcel: { senderId: req.user.id }
      },
      include: { parcel: true, driver: true }
    });

    if (!found) {
      throw new NotFoundError('Offre introuvable ou non autorisée');
    }
    const bid = await lockOpenBid(tx, found.parcelId, bidId);

    if (bid.status === 'accepted') {
      throw new ConflictError('Cette offre est déjà acceptée');
    }

    if (bid.status === 'rejected') {
      throw new ConflictError('Cette offre a été rejetée');
    }
    if (lastOfferSide(bid) === 'client') {
      throw new ConflictError('Vous avez fait la dernière proposition : attendez la réponse du chauffeur');
    }

    // Le client accepte l'offre d'un chauffeur : refuse si ce chauffeur a une
    // dette de commission (chemin alternatif d'affectation).
    await assertCanAcceptNewDelivery(tx, bid.driverId);

    const updatedBid = await tx.bid.update({
      where: { id: bidId },
      data: {
        status: 'accepted',
        respondedAt: new Date()
      },
      include: { driver: true, parcel: true }
    });

    await tx.parcel.update({
      where: { id: bid.parcelId },
      data: {
        status: 'confirmed',
        assignedDriverId: bid.driverId,
        selectedBidId: bidId,
        negotiatedPrice: bid.price,
        totalAmount: bid.price
      }
    });

    await tx.bid.updateMany({
      where: {
        parcelId: bid.parcelId,
        id: { not: bidId }
      },
      data: {
        status: 'rejected',
        respondedAt: new Date()
      }
    });

    await notify(tx, {
      userId: bid.driverId,
      parcelId: bid.parcelId,
      bidId: bidId,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'bid_accepted',
      title: 'Offre acceptée',
      body: `Votre offre de ${bid.price} FCFA a été acceptée.`,
      data: { bidId, price: Number(bid.price), parcelId: bid.parcelId },
      priority: 'high'
    });

    return updatedBid;
  });

  await notifyBusinessStatus(result.parcelId);
  return ok(res, {
    message: 'Offre acceptée',
    data: {
      bid: {
        id: result.id,
        price: Number(result.price),
        status: result.status,
        parcelId: result.parcelId,
        driverId: result.driverId
      }
    }
  });
});

// ============================================================
// NEGOCIATION - Fin
// ============================================================

export const initiatePayment = handle('payment.initiate', async (req, res) => {
  // Les anciens liens ne doivent pas permettre de confirmer une seconde
  // fois le transport en dehors du circuit espèces ou de PayDunya.
  if (req.body.parcelId || (req.body.method && req.body.method !== 'cash')) {
    throw new ValidationError([], 'Choisissez le mode sur la fiche du colis ou ouvrez PayDunya.');
  }
  const payment = await prisma.payment.create({
    data: {
      userId: req.user.id,
      parcelId: req.body.parcelId,
      amount: decimal(req.body.amount, '0'),
      currency: req.body.currency || 'XOF',
      method: req.body.method || 'cash',
      status: 'pending',
      phoneNumber: req.body.phoneNumber,
      reference: `PAY-${Date.now()}`
    },
    include: { parcel: true }
  });
  return ok(res, { status: 201, message: 'Paiement initie', data: { payment: serializePayment(payment) } });
});

export const confirmPayment = handle('payment.confirm', async (req, res) => {
  const payment = await prisma.$transaction(async (tx) => {
    const candidate = await tx.payment.findUnique({ where: { id: req.params.paymentId } });
    if (candidate?.parcelId || candidate?.method === 'paydunya') {
      throw new ConflictError('Utilisez la validation des espèces ou la confirmation PayDunya.');
    }
    // Garde atomique : seul un paiement encore pending/processing peut être
    // confirmé, ce qui rend l'opération idempotente (double clic / rejeu rejeté
    // sans seconde écriture) et empêche de re-confirmer un paiement déjà traité.
    const claimed = await tx.payment.updateMany({
      where: { id: req.params.paymentId, status: { in: ['pending', 'processing'] } },
      data: {
        status: 'completed',
        transactionId: req.body.transactionId,
        validatedBy: req.user.id,
        validatedAt: new Date(),
        completedAt: new Date()
      }
    });
    if (claimed.count !== 1) {
      const existing = await tx.payment.findUnique({ where: { id: req.params.paymentId } });
      if (!existing) throw new NotFoundError('Paiement introuvable');
      throw new ConflictError('Ce paiement a déjà été traité');
    }

    const updated = await tx.payment.findUnique({
      where: { id: req.params.paymentId },
      include: { parcel: true }
    });
    if (updated.parcelId) {
      await tx.parcel.update({ where: { id: updated.parcelId }, data: { paymentStatus: 'completed' } });
    }
    await audit(tx, req, { action: 'payment.confirm', entityType: 'payment', entityId: updated.id, afterData: { status: 'completed' } });

    if (updated.userId) {
      await notify(tx, {
        userId: updated.userId,
        parcelId: updated.parcelId ?? undefined,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'payment_confirmed',
        title: 'Paiement confirmé',
        body: `Votre paiement de ${Number(updated.amount)} FCFA${updated.parcel?.trackingNumber ? ` pour le colis ${updated.parcel.trackingNumber}` : ''} a été confirmé.`,
        data: { paymentId: updated.id, parcelId: updated.parcelId, amount: Number(updated.amount) }
      });
    }
    return updated;
  });
  return ok(res, { message: 'Paiement confirme', data: { payment: serializePayment(payment) } });
});

export const paymentHistory = handle('payment.history', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = req.user.role === 'super_admin' ? {} : { userId: req.user.id };
  const [total, payments] = await Promise.all([
    prisma.payment.count({ where }),
    prisma.payment.findMany({ where, include: { parcel: true }, orderBy: { createdAt: 'desc' }, skip, take: limit })
  ]);
  return ok(res, { message: 'Historique paiements', data: { payments: payments.map(serializePayment) }, meta: paginationMeta({ page, limit, total }) });
});

// ============================================================
// CASH COLLECTION - Encaissements espèces
// ============================================================

export const declareCashCollection = handle('payment.declareCash', async (req, res) => {
  const amount = Number(req.body.amount);
  const declaredAt = new Date();
  const result = await prisma.$transaction(async (tx) => {
    const parcel = await lockParcel(tx, req.params.parcelId);
    if (parcel.assignedDriverId !== req.user.id) throw new ForbiddenError('Mission non attribuée.');
    if (channelOf(parcel) !== 'cash') throw new ConflictError('Le client a choisi PayDunya. Ne collectez pas d’espèces.');
    const collectionPoint = parcel.cashCollectionPoint || 'receiver_delivery';
    if (req.body.collectionPoint && req.body.collectionPoint !== collectionPoint) {
      throw new ConflictError('Le point d’encaissement a changé. Actualisez la mission.');
    }
    if (!(amount > 0) || !Number.isFinite(amount) || amount !== parcelAmount(parcel)) {
      throw new ValidationError([], 'Le montant doit correspondre au prix convenu.');
    }
    const pickedUp = parcel.pickupDate || ['picked_up', 'in_transit', 'arrived', 'out_for_delivery', 'delivered'].includes(parcel.status);
    if (collectionPoint === 'sender_pickup' ? !pickedUp : parcel.status !== 'delivered') {
      throw new ValidationError([], 'Le moment de l’encaissement n’est pas encore atteint.');
    }
    // Une reprise réseau du même chauffeur retrouve sa déclaration.
    const current = await tx.payment.findFirst({
      where: { parcelId: parcel.id, userId: req.user.id, method: 'cash', status: 'processing' }, include: cashPaymentInclude
    });
    if (current) return { payment: current, repeated: true };
    await requireOpen(tx, parcel);
    const metadata = {
      channel: 'cash',
      cashCollectionPoint: collectionPoint,
      declaredBy: req.user.id,
      declaredByName: req.user.fullName,
      declaredAt: declaredAt.toISOString(),
      declarationNote: req.body.note || null,
      declarationProofUrl: req.body.proofUrl || null
    };
    const payment = await tx.payment.create({
      data: {
        userId: req.user.id,
        parcelId: parcel.id,
        amount: decimal(amount, '0'),
        currency: 'XOF',
        method: 'cash',
        status: 'processing',
        reference: `CASH-${parcel.trackingNumber}-${Date.now()}`,
        receiptUrl: req.body.proofUrl || null,
        metadata
      },
      include: cashPaymentInclude
    });
    await tx.parcel.update({
      where: { id: parcel.id },
      data: {
        paymentMethod: 'cash',
        paymentChannel: 'cash',
        cashCollectionPoint: collectionPoint,
        cashCollectedAmount: decimal(amount, '0'),
        cashCollectedAt: declaredAt,
        paymentStatus: 'processing'
      }
    });
    await audit(tx, req, {
      action: 'payment.cash.declare',
      entityType: 'payment',
      entityId: payment.id,
      afterData: { parcelId: parcel.id, amount, collectionPoint, status: 'processing' }
    });
    await notifyAdmins(
      tx,
      'payment_cash',
      'Nouvel encaissement espèces',
      `${req.user.fullName} a déclaré ${amount} FCFA pour le colis ${parcel.trackingNumber}.`,
      { paymentId: payment.id, parcelId: parcel.id, amount, collectionPoint }
    );
    return { payment, repeated: false };
  });
  return ok(res, { status: result.repeated ? 200 : 201,
    message: result.repeated ? 'Encaissement déjà déclaré' : 'Encaissement déclaré',
    data: { payment: serializePayment(result.payment) } });
});

export const driverCashDeclarations = handle('payment.driverCashDeclarations', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  if (req.query.status && !CASH_PAYMENT_STATUSES.includes(req.query.status)) {
    throw new ValidationError([{ path: 'status', message: 'Statut de déclaration invalide' }]);
  }
  const where = {
    userId: req.user.id,
    method: 'cash',
    ...(req.query.status ? { status: req.query.status } : {})
  };
  const [total, payments] = await Promise.all([
    prisma.payment.count({ where }),
    prisma.payment.findMany({
      where,
      include: cashPaymentInclude,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    })
  ]);
  return ok(res, {
    message: 'Déclarations espèces chauffeur',
    data: { declarations: payments.map(serializePayment) },
    meta: paginationMeta({ page, limit, total })
  });
});

export const pendingCashDeclarations = handle('payment.pendingCashDeclarations', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  if (req.query.status && !CASH_PAYMENT_STATUSES.includes(req.query.status)) {
    throw new ValidationError([{ path: 'status', message: 'Statut de déclaration invalide' }]);
  }
  const parcelId = req.query.parcelId;
  if (parcelId !== undefined && (typeof parcelId !== 'string' || !UUID_PATTERN.test(parcelId))) {
    throw new ValidationError([{ path: 'query.parcelId', message: 'Identifiant de colis invalide' }]);
  }
  const where = { method: 'cash', status: req.query.status || 'processing', parcelId };
  const [total, payments] = await Promise.all([
    prisma.payment.count({ where }),
    prisma.payment.findMany({
      where,
      include: cashPaymentInclude,
      orderBy: { createdAt: 'asc' },
      skip,
      take: limit
    })
  ]);
  return ok(res, {
    message: 'Encaissements espèces à réconcilier',
    data: { declarations: payments.map(serializePayment) },
    meta: paginationMeta({ page, limit, total })
  });
});

export const validateCashDeclaration = handle('payment.validateCashDeclaration', async (req, res) => {
  const result = await prisma.$transaction(async (tx) => {
    const link = await tx.payment.findUnique({ where: { id: req.params.paymentId }, select: { parcelId: true } });
    if (link?.parcelId) {
      const parcel = await lockParcel(tx, link.parcelId);
      if (parcel.paymentStatus !== 'processing' || channelOf(parcel) !== 'cash' || parcel.status === 'cancelled') {
        throw new ConflictError('Cette déclaration ne correspond plus au règlement du colis.');
      }
    }
    const payment = await tx.payment.findFirst({
      where: { id: req.params.paymentId, method: 'cash' },
      include: cashPaymentInclude
    });
    if (!payment) throw new NotFoundError('Déclaration espèces introuvable');
    if (payment.status !== 'processing') {
      throw new ConflictError('Cette déclaration a déjà été traitée');
    }

    const claimed = await tx.payment.updateMany({
      where: { id: payment.id, status: 'processing' },
      data: {
        status: 'completed',
        validatedBy: req.user.id,
        validatedAt: new Date(),
        completedAt: new Date()
      }
    });
    if (claimed.count !== 1) throw new ConflictError('Cette déclaration vient d\'être traitée');

    if (payment.parcelId) {
      const paid = await tx.parcel.update({
        where: { id: payment.parcelId },
        data: {
          paymentStatus: 'completed',
          paymentChannel: 'cash',
          cashCollectedAmount: payment.amount,
          cashCollectedAt: payment.parcel?.cashCollectedAt || payment.createdAt
        }
      });
      await recordCashCommission(tx, paid);
    }
    await audit(tx, req, {
      action: 'payment.cash.validate',
      entityType: 'payment',
      entityId: payment.id,
      beforeData: { status: 'processing' },
      afterData: { status: 'completed' }
    });
    await notify(tx, {
      userId: payment.userId,
      parcelId: payment.parcelId || undefined,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'payment_confirmed',
      title: 'Encaissement espèces validé',
      body: `Votre déclaration de ${Number(payment.amount)} FCFA a été validée.`,
      data: { paymentId: payment.id, parcelId: payment.parcelId }
    });
    return tx.payment.findUnique({
      where: { id: payment.id },
      include: cashPaymentInclude
    });
  });
  return ok(res, { message: 'Encaissement espèces validé', data: { payment: serializePayment(result) } });
});

export const rejectCashDeclaration = handle('payment.rejectCashDeclaration', async (req, res) => {
  const reason = String(req.body.reason || '').trim();
  if (!reason) {
    throw new ValidationError([{ path: 'reason', message: 'Le motif du rejet est obligatoire' }]);
  }

  const result = await prisma.$transaction(async (tx) => {
    const link = await tx.payment.findUnique({ where: { id: req.params.paymentId }, select: { parcelId: true } });
    if (link?.parcelId) {
      const parcel = await lockParcel(tx, link.parcelId);
      if (parcel.paymentStatus !== 'processing' || channelOf(parcel) !== 'cash' || parcel.status === 'cancelled') {
        throw new ConflictError('Cette déclaration ne correspond plus au règlement du colis.');
      }
    }
    const payment = await tx.payment.findFirst({
      where: { id: req.params.paymentId, method: 'cash' },
      include: cashPaymentInclude
    });
    if (!payment) throw new NotFoundError('Déclaration espèces introuvable');
    if (payment.status !== 'processing') {
      throw new ConflictError('Cette déclaration a déjà été traitée');
    }

    const rejectedAt = new Date();
    const metadata = payment.metadata && typeof payment.metadata === 'object'
      ? payment.metadata
      : {};
    const updated = await tx.payment.update({
      where: { id: payment.id },
      data: {
        status: 'failed',
        validatedBy: req.user.id,
        validatedAt: rejectedAt,
        metadata: {
          ...metadata,
          rejectionReason: reason,
          rejectedAt: rejectedAt.toISOString(),
          rejectedBy: req.user.id
        }
      },
      include: cashPaymentInclude
    });
    if (payment.parcelId) {
      await tx.parcel.update({
        where: { id: payment.parcelId },
        data: {
          paymentStatus: 'failed',
          cashCollectedAmount: null,
          cashCollectedAt: null
        }
      });
    }
    await audit(tx, req, {
      action: 'payment.cash.reject',
      entityType: 'payment',
      entityId: payment.id,
      beforeData: { status: 'processing' },
      afterData: { status: 'failed', reason }
    });
    await notify(tx, {
      userId: payment.userId,
      parcelId: payment.parcelId || undefined,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'payment_cash',
      title: 'Déclaration espèces rejetée',
      body: `Votre déclaration de ${Number(payment.amount)} FCFA a été rejetée : ${reason}`,
      data: { paymentId: payment.id, parcelId: payment.parcelId, reason },
      priority: 'high'
    });
    return updated;
  });
  return ok(res, { message: 'Déclaration espèces rejetée', data: { payment: serializePayment(result) } });
});

export const setParcelPaymentChannel = handle('parcel.setPaymentChannel', async (req, res) => {
  const channel = req.body.paymentChannel;
  if (!PAYMENT_CHANNELS.includes(channel)) throw new ValidationError([], 'Choisissez PayDunya ou les espèces.');

  const updated = await prisma.$transaction(async (tx) => {
    const parcel = await lockParcel(tx, req.params.parcelId);
    requirePayer(parcel, req.user);
    await requireOpen(tx, parcel);
    const fields = paymentFields({ paymentChannel: channel, cashCollectionPoint: req.body.cashCollectionPoint }, parcel);
    const collectionPoint = fields.cashCollectionPoint;
    const value = await tx.parcel.update({
      where: { id: parcel.id },
      data: { ...fields, paymentStatus: 'pending', cashCollectedAmount: null, cashCollectedAt: null },
      include: parcelInclude
    });
    // Après livraison, prévenir aussi le chauffeur qui n'a plus cette mission
    // dans la liste active. Le choix seul ne vaut jamais preuve de paiement.
    if (parcel.assignedDriverId && (channelOf(parcel) !== channel || parcel.cashCollectionPoint !== collectionPoint)) {
      await tx.notification.create({ data: {
        userId: parcel.assignedDriverId, parcelId: parcel.id, type: 'parcel_payment_changed',
        title: 'Mode de paiement modifié',
        body: 'Colis ' + parcel.trackingNumber + ' · ' + (channel === 'platform'
          ? 'PayDunya choisi. Ne collectez pas d’espèces.'
          : collectionPoint === 'sender_pickup' ? 'Espèces au ramassage.' : 'Espèces à la livraison. Déclarez le montant reçu.'),
        data: { parcelId: parcel.id, paymentChannel: channel, cashCollectionPoint: collectionPoint, delivered: parcel.status === 'delivered' }
      } });
    }
    await audit(tx, req, {
      action: 'parcel.paymentChannel.update',
      entityType: 'parcel',
      entityId: parcel.id,
      beforeData: {
        paymentChannel: parcel.paymentChannel,
        cashCollectionPoint: parcel.cashCollectionPoint
      },
      afterData: {
        paymentChannel: channel,
        cashCollectionPoint: channel === 'cash' ? collectionPoint : null
      }
    });
    return value;
  });
  return ok(res, { message: 'Canal de paiement mis à jour', data: { parcel: serializeParcel(updated) } });
});

export const confirmCashPayment = handle('payment.confirmCash', async (req, res) => {
  const parcelId = req.params.parcelId;
  const parcel = await prisma.parcel.findUnique({ where: { id: parcelId } });
  if (!parcel) throw new NotFoundError('Colis introuvable');
  if (parcel.paymentStatus === 'completed') {
    throw new ValidationError([{ path: 'parcelId', message: 'Ce colis est déjà payé' }]);
  }

  const parcelPrice = parcelAmount(parcel);
  const isDelivered = parcel.status === 'delivered';
  const driverId = parcel.assignedDriverId;
  const shouldCreditDriver = isDelivered && !!driverId && parcelPrice > 0;
  const commission = shouldCreditDriver ? await calculateCommission(parcelPrice) : 0;

  // Transaction unique : la confirmation du paiement, le crédit du chauffeur et
  // la création éventuelle de dette restent atomiques. Si le plafond de dette
  // est dépassé, aucune écriture (paiement, crédit, dette) n'est persistée.
  await prisma.$transaction(async (tx) => {
    const fresh = await lockParcel(tx, parcelId);
    await requireOpen(tx, fresh);
    if (channelOf(fresh) !== 'cash' || fresh.updatedAt.getTime() !== parcel.updatedAt.getTime()) {
      throw new ConflictError('Actualisez la fiche et vérifiez le mode de règlement.');
    }
    await tx.parcel.update({ where: { id: parcelId }, data: { paymentStatus: 'completed' } });
    await tx.payment.create({
      data: {
        userId: parcel.senderId || req.user.id,
        parcelId,
        amount: parcelPrice,
        currency: 'XOF',
        method: 'cash',
        status: 'completed',
        validatedBy: req.user.id,
        validatedAt: new Date(),
        completedAt: new Date(),
        reference: `CASH-${Date.now()}`
      }
    });
    await tx.notification.create({
      data: {
        userId: parcel.senderId || req.user.id,
        type: 'payment_cash',
        title: 'Paiement en especes confirme',
        body: `Le paiement de ${parcelPrice} FCFA pour le colis ${parcel.trackingNumber} a ete confirme en especes.`,
        data: { parcelId, amount: parcelPrice }
      }
    });
    await tx.notification.create({
      data: {
        userId: req.user.id,
        type: 'admin_payment_confirmed',
        title: `Especes confirme : ${parcel.trackingNumber}`,
        body: `${parcelPrice} FCFA confirmes${isDelivered ? ` — chauffeur ${parcel.assignedDriverId} sera credite` : ''}.`,
        data: { parcelId, amount: parcelPrice, delivered: isDelivered }
      }
    });

    if (!shouldCreditDriver) return;

    // 1. La commission est réglée sur les ressources existantes du chauffeur
    //    (wallet + points) ; la part non couverte devient une dette
    //    (`commissionDebt`). Une livraison déjà acceptée n'est jamais bloquée,
    //    seul le plafond `commission.debtLimit` peut refuser l'opération.
    let deductionResult = { walletDeducted: 0, pointsDeducted: 0, debt: 0, cfaPerPoint: 1 };
    if (commission > 0) {
      deductionResult = await deductCashCommission({
        parcelId,
        driverId,
        commission,
        tx,
        req
      });
    }

    // 2. Le gain net (prix - commission) est crédité au portefeuille.
    const driverNet = Math.max(0, parcelPrice - commission);
    if (driverNet > 0) {
      const wallet = await tx.wallet.upsert({
        where: { userId: driverId },
        update: { balance: { increment: driverNet }, totalDeposited: { increment: driverNet }, lastActivityAt: new Date(), lastDepositAt: new Date() },
        create: { userId: driverId, balance: driverNet, totalDeposited: driverNet, lastDepositAt: new Date(), lastActivityAt: new Date() }
      });
      await tx.walletTransaction.create({
        data: {
          walletUserId: driverId,
          type: 'deposit',
          amount: driverNet,
          balanceBefore: Number(wallet.balance) - driverNet,
          balanceAfter: Number(wallet.balance),
          parcelId,
          description: `Gain net colis ${parcel.trackingNumber} (paiement especes)`,
          origin: 'delivery',
          status: 'completed'
        }
      });
    }

    const notifBody = `+${driverNet} FCFA nets pour le colis ${parcel.trackingNumber}.`
      + `${commission > 0 ? ` Commission: ${commission} FCFA (Wallet: ${deductionResult.walletDeducted} FCFA, Points: ${deductionResult.pointsDeducted} pts${deductionResult.debt > 0 ? `, Dette: ${deductionResult.debt} FCFA` : ''}).` : ''}`;

    await tx.notification.create({
      data: {
        userId: driverId,
        type: 'delivery_paid',
        title: 'Paiement recu (especes)',
        body: notifBody,
        data: { parcelId, earning: driverNet, commission, gross: parcelPrice, ...deductionResult }
      }
    });
    await tx.notification.create({
      data: {
        userId: req.user.id,
        type: 'admin_driver_credited',
        title: `Especes - ${parcel.trackingNumber}`,
        body: `Chauffeur: +${driverNet} FCFA nets. Commission: ${commission} FCFA (Wallet: ${deductionResult.walletDeducted}, Points: ${deductionResult.pointsDeducted}).`,
        data: { parcelId, driverId, earning: driverNet, commission, ...deductionResult }
      }
    });
  });

  return ok(res, { message: 'Paiement especes confirme', data: { driverCredited: isDelivered && !!driverId } });
});

// ============================================================
// SCORE - Points
// ============================================================

export const getScore = handle('score.get', async (req, res) => {
  const { score, transactions } = await scoreSnapshot(req.user.id);
  return ok(res, { message: 'Score utilisateur', data: { score, history: transactions.map(serializeScoreTransaction) } });
});

export const getScoreBalance = handle('score.balance', async (req, res) => {
  const { score } = await scoreSnapshot(req.user.id);
  return ok(res, { message: 'Solde points', data: { balance: score.points } });
});

export const getDriverWallet = handle('driver.wallet', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);

  const wallet = await prisma.wallet.upsert({
    where: { userId: req.user.id },
    update: {},
    create: { userId: req.user.id }
  });

  const where = { walletUserId: req.user.id };
  const [total, transactionRows, debtLimit] = await Promise.all([
    prisma.walletTransaction.count({ where }),
    prisma.walletTransaction.findMany({
      where,
      include: {
        parcel: { select: { trackingNumber: true } }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    }),
    getDebtLimit(prisma)
  ]);
  const transactions = transactionRows.map(serializeDriverWalletTransaction);
  const serializedWallet = {
    id: wallet.userId,
    userId: wallet.userId,
    balance: number(wallet.balance),
    pendingBalance: number(wallet.pendingBalance),
    totalDeposited: number(wallet.totalDeposited),
    totalConsumed: number(wallet.totalSpent),
    totalSpent: number(wallet.totalSpent),
    totalRefunded: number(wallet.totalRefunded),
    totalWithdrawn: number(wallet.totalWithdrawn),
    totalCommissionsPaid: number(wallet.totalCommissionsPaid),
    commissionDebt: number(wallet.commissionDebt),
    debtLimit,
    canAcceptNewDeliveries: canAcceptNewDeliveries(wallet.commissionDebt, debtLimit),
    isActive: wallet.status === 'active',
    status: wallet.status,
    lastDepositAt: wallet.lastDepositAt,
    lastActivityAt: wallet.lastActivityAt,
    createdAt: wallet.createdAt,
    updatedAt: wallet.updatedAt,
    transactions
  };

  return ok(res, {
    message: 'Portefeuille',
    data: {
      wallet: serializedWallet,
      transactions
    },
    meta: paginationMeta({ page, limit, total })
  });
});

export const getClientWallet = handle('client.wallet', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);

  const wallet = await prisma.wallet.upsert({
    where: { userId: req.user.id },
    update: {},
    create: { userId: req.user.id }
  });

  const where = { walletUserId: req.user.id };
  const [total, transactionRows] = await Promise.all([
    prisma.walletTransaction.count({ where }),
    prisma.walletTransaction.findMany({
      where,
      include: {
        parcel: { select: { trackingNumber: true } }
      },
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    })
  ]);
  const transactions = transactionRows.map(serializeDriverWalletTransaction);
  const serializedWallet = {
    id: wallet.userId,
    userId: wallet.userId,
    balance: number(wallet.balance),
    pendingBalance: number(wallet.pendingBalance),
    totalDeposited: number(wallet.totalDeposited),
    totalSpent: number(wallet.totalSpent),
    totalRefunded: number(wallet.totalRefunded),
    status: wallet.status,
    lastDepositAt: wallet.lastDepositAt,
    lastActivityAt: wallet.lastActivityAt,
    createdAt: wallet.createdAt,
    updatedAt: wallet.updatedAt,
    transactions
  };

  return ok(res, {
    message: 'Portefeuille',
    data: {
      wallet: serializedWallet,
      transactions
    },
    meta: paginationMeta({ page, limit, total })
  });
});

export const driverPayWalletDebt = handle('driver.payWalletDebt', async (req, res) => {
  const amount = number(req.body.amount);

  const outcome = await prisma.$transaction(async (tx) => {
    const wallet = await tx.wallet.findUnique({ where: { userId: req.user.id } });
    const debt = Number(wallet?.commissionDebt ?? 0);
    const balance = Number(wallet?.balance ?? 0);

    if (debt <= 0) {
      throw new ValidationError([{ path: 'body.amount', message: 'Aucune dette de commission a regler' }]);
    }
    if (balance <= 0 || (amount > 0 && amount > balance)) {
      throw new ValidationError([{ path: 'body.amount', message: `Solde insuffisant (${balance} FCFA disponibles)` }]);
    }

    const settlement = await settleCommissionDebtFromWallet(tx, { userId: req.user.id, amount });
    // Une seconde requête concurrente peut arriver après les validations mais
    // trouver la dette déjà soldée une fois le verrou acquis. Elle doit être
    // refusée, pas annoncée comme un règlement réussi de montant zéro.
    if (settlement.settled <= 0) {
      throw new ValidationError([{ path: 'body.amount', message: 'Aucune dette de commission a regler' }]);
    }

    const walletAfter = await tx.wallet.findUnique({ where: { userId: req.user.id } });

    await audit(tx, req, {
      action: 'commission.debt.pay',
      entityType: 'wallet',
      entityId: req.user.id,
      beforeData: { balance, commissionDebt: debt },
      afterData: {
        balance: Number(walletAfter.balance),
        commissionDebt: Number(walletAfter.commissionDebt),
        settled: settlement.settled
      }
    });

    return { settlement, walletAfter };
  });

  const { settlement, walletAfter } = outcome;
  const debtLimit = await getDebtLimit(prisma);
  return ok(res, {
    message: 'Dette de commission reglee',
    data: {
      debtRepaid: settlement.settled,
      remainingDebt: settlement.remainingDebt,
      commissionDebt: number(walletAfter?.commissionDebt),
      balance: number(walletAfter?.balance),
      debtLimit,
      canAcceptNewDeliveries: canAcceptNewDeliveries(
        number(walletAfter?.commissionDebt),
        debtLimit
      )
    }
  });
});

export const withdrawWallet = handle('driver.withdraw', async (req, res) => {
  const amount = Number(req.body.amount || 0);
  // Les trois limites sont administrables en base. Les valeurs max à 0
  // signifient « sans plafond » ; le minimum possède un repli sur la config
  // PayDunya (`paydunya.minWithdrawal`, elle-même administrable avec repli
  // final sur `.env`) afin que le prestataire ne reçoive jamais un petit
  // montant qu'il refuserait.
  const paydunyaCfg = await loadPaydunyaConfig();
  const [minRaw, maxRaw, dailyRaw] = await Promise.all([
    getConfigValue('withdrawal.minAmount', paydunyaCfg.minWithdrawal),
    getConfigValue('withdrawal.maxAmount', 0),
    getConfigValue('withdrawal.maxPerDay', 0)
  ]);
  const minWithdrawal = Math.max(0, Number(minRaw) || 0);
  const maxWithdrawal = Math.max(0, Number(maxRaw) || 0);
  const maxPerDay = Math.max(0, Number(dailyRaw) || 0);

  if (!Number.isFinite(amount) || !Number.isInteger(amount) || amount < minWithdrawal) {
    throw new ValidationError([{ path: 'body.amount', message: `Montant minimum ${minWithdrawal} FCFA` }]);
  }
  if (maxWithdrawal > 0 && amount > maxWithdrawal) {
    throw new ValidationError([{ path: 'body.amount', message: `Montant maximum ${maxWithdrawal} FCFA` }]);
  }

  const method = req.body.method || 'wave';
  if (!WITHDRAWAL_METHODS.includes(method)) {
    throw new ValidationError([{ path: 'body.method', message: 'Methode de retrait invalide' }]);
  }

  // Le numéro du bénéficiaire doit être un numéro de téléphone plausible ; un
  // numéro arbitraire ou vide est rejeté. Le chauffeur reste libre de retirer
  // vers un autre numéro que le sien, mais ce numéro doit être valide.
  const rawPhone = req.body.phone || req.user.phone;
  const phoneDigits = cleanPhone(rawPhone);
  if (!phoneDigits || phoneDigits.length < 8 || phoneDigits.length > 15) {
    throw new ValidationError([{ path: 'body.phone', message: 'Numero de telephone invalide' }]);
  }

  const reference = `WTH-${Date.now()}-${Math.random().toString(36).slice(2, 8).toUpperCase()}`;

  const result = await prisma.$transaction(async (tx) => {
    // Le verrou par portefeuille sérialise les retraits d'un même chauffeur.
    // Il protège simultanément le solde et le plafond journalier : deux appels
    // concurrents ne peuvent ni mettre le solde à découvert, ni dépasser la
    // limite quotidienne après avoir lu le même total initial.
    await tx.$queryRaw`SELECT "user_id" FROM "wallets" WHERE "user_id" = ${req.user.id}::uuid FOR UPDATE`;

    const walletRow = await tx.wallet.findUnique({ where: { userId: req.user.id } });
    const availableBalance = Number(walletRow?.balance ?? 0);
    if (availableBalance < amount) {
      throw new ValidationError([{ path: 'body.amount', message: `Solde insuffisant. Disponible: ${availableBalance} FCFA` }]);
    }

    if (maxPerDay > 0) {
      const dayStart = new Date();
      dayStart.setUTCHours(0, 0, 0, 0);
      const daily = await tx.withdrawal.aggregate({
        where: {
          walletUserId: req.user.id,
          requestedAt: { gte: dayStart },
          status: { in: ['pending', 'processing', 'completed'] }
        },
        _sum: { amount: true }
      });
      const withdrawnToday = Number(daily._sum.amount ?? 0);
      if (withdrawnToday + amount > maxPerDay) {
        throw new ValidationError([{
          path: 'body.amount',
          message: `Plafond journalier ${maxPerDay} FCFA (deja demandes: ${withdrawnToday} FCFA)`
        }]);
      }
    }

    const froze = await tx.wallet.updateMany({
      where: { userId: req.user.id, balance: { gte: amount } },
      data: {
        balance: { decrement: amount },
        pendingBalance: { increment: amount },
        lastActivityAt: new Date()
      }
    });
    if (froze.count === 0) {
      throw new ValidationError([{ path: 'body.amount', message: `Solde insuffisant. Disponible: ${availableBalance} FCFA` }]);
    }
    const walletAfterFreeze = await tx.wallet.findUnique({ where: { userId: req.user.id } });
    const balanceAfterFreeze = Number(walletAfterFreeze.balance);

    const withdrawal = await tx.withdrawal.create({
      data: {
        walletUserId: req.user.id,
        amount,
        method,
        phone: rawPhone,
        status: 'pending',
        reference
      }
    });

    // Une seule transaction financière de retrait, créée ici avec le débit réel
    // du solde ; son statut évoluera ensuite (processing/completed/failed/cancelled).
    await createWithdrawalTransaction(tx, withdrawal, {
      balanceBefore: balanceAfterFreeze + amount,
      balanceAfter: balanceAfterFreeze
    });

    await tx.notification.create({
      data: {
        userId: req.user.id,
        type: 'withdrawal_requested',
        title: 'Demande de retrait',
        body: `Votre demande de retrait de ${amount} FCFA a ete enregistree. Reference: ${reference}`,
        data: { amount, reference, method, withdrawalId: withdrawal.id }
      }
    });

    await notifyAdmins(tx, 'admin_withdrawal_request',
      `Nouveau retrait - ${amount} FCFA`,
      `${req.user.fullName} demande un retrait de ${amount} FCFA via ${method}${rawPhone ? ` (${rawPhone})` : ''}. Reference: ${reference}`,
      { userId: req.user.id, amount, method, phone: rawPhone, reference, withdrawalId: withdrawal.id }
    );

    return withdrawal;
  });

  const disbursed = await attemptDisbursement(result.id, req.log);
  const final = disbursed ?? result;

  return ok(res, {
    status: 201,
    message:
      final.status === 'completed'
        ? 'Retrait effectue — votre argent est en route'
        : final.status === 'failed'
          ? `Retrait echoue : ${final.failureReason ?? 'erreur du prestataire'} (montant recredite)`
          : 'Demande de retrait enregistree',
    data: {
      withdrawal: {
        id: final.id,
        amount: number(final.amount),
        method: final.method,
        phone: final.phone,
        phoneNumber: final.phone,
        status: toClientWithdrawalStatus(final.status),
        reference: final.reference,
        failureReason: final.failureReason ?? null,
        requestedAt: final.requestedAt
      }
    }
  });
});

export const getDriverWithdrawals = handle('driver.withdrawals.list', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = { walletUserId: req.user.id };

  const [total, withdrawals] = await Promise.all([
    prisma.withdrawal.count({ where }),
    prisma.withdrawal.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit
    })
  ]);

  return ok(res, {
    message: 'Historique des retraits',
    data: {
      withdrawals: withdrawals.map((w) => ({
        id: w.id,
        amount: number(w.amount),
        method: w.method,
        phone: w.phone,
        phoneNumber: w.phone,
        status: toClientWithdrawalStatus(w.status),
        reference: w.reference,
        failureReason: w.failureReason,
        requestedAt: w.requestedAt,
        processedAt: w.processedAt,
        completedAt: w.completedAt,
        createdAt: w.createdAt
      }))
    },
    meta: paginationMeta({ page, limit, total })
  });
});

export const cancelWithdrawal = handle('driver.withdrawal.cancel', async (req, res) => {
  const withdrawalId = req.params.withdrawalId || req.body.withdrawalId;

  const withdrawal = await prisma.withdrawal.findFirst({
    where: { id: withdrawalId, walletUserId: req.user.id }
  });

  if (!withdrawal) throw new NotFoundError('Retrait introuvable');
  if (withdrawal.status !== 'pending') {
    throw new ValidationError([{ path: 'status', message: 'Seuls les retraits en attente peuvent etre annules' }]);
  }

  await prisma.$transaction(async (tx) => {
    await tx.withdrawal.update({
      where: { id: withdrawalId },
      data: { status: 'cancelled' }
    });

    const wallet = await tx.wallet.update({
      where: { userId: req.user.id },
      data: {
        balance: { increment: Number(withdrawal.amount) },
        pendingBalance: { decrement: Number(withdrawal.amount) },
        lastActivityAt: new Date()
      }
    });

    // La transaction de retrait unique est marquée annulée (jamais de doublon),
    // et le montant recrédité est tracé via une transaction de type `refund`.
    await setWithdrawalTransactionStatus(tx, withdrawal, 'cancelled');
    await tx.walletTransaction.create({
      data: {
        walletUserId: req.user.id,
        type: 'refund',
        amount: Number(withdrawal.amount),
        balanceBefore: Number(wallet.balance) - Number(withdrawal.amount),
        balanceAfter: Number(wallet.balance),
        description: `Retrait ${withdrawal.reference} annulé — montant recrédité`,
        origin: 'withdrawal',
        status: 'completed'
      }
    });

    await tx.notification.create({
      data: {
        userId: req.user.id,
        type: 'withdrawal_cancelled',
        title: 'Retrait annule',
        body: `Votre demande de retrait de ${withdrawal.amount} FCFA a ete annulee. Le montant est de nouveau disponible.`,
        data: { withdrawalId, amount: number(withdrawal.amount) }
      }
    });
  });

  return ok(res, { message: 'Retrait annule', data: { status: 'CANCELLED', withdrawal: { id: withdrawalId, status: 'CANCELLED' } } });
});

export const getScoreHistory = handle('score.history', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = { userId: req.user.id };
  const [total, transactions] = await Promise.all([
    prisma.scoreTransaction.count({ where }),
    prisma.scoreTransaction.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit })
  ]);
  return ok(res, { message: 'Historique points', data: { transactions: transactions.map(serializeScoreTransaction) }, meta: paginationMeta({ page, limit, total }) });
});

export const purchaseScore = handle('score.purchase', async (req, res) => {
  // L'achat de points est une opération financière : il est STRICTEMENT interdit
  // de créditer des points sur la simple foi d'une quantité envoyée par le client.
  // On délègue à la création de facture PayDunya (type "score") ; les points ne
  // sont crédités que par l'IPN/confirm PayDunya, de façon idempotente.
  req.body = { ...req.body, type: 'score' };
  return createPaydunyaPayment(req, res);
});

export const purchaseScoreWithWallet = handle('score.purchaseWallet', async (req, res) => {
  const pointsRequested = Number(req.body.points || req.body.amount || 0);
  if (pointsRequested <= 0) throw new ValidationError([{ path: 'body.points', message: 'Le nombre de points doit etre positif' }]);

  const result = await prisma.$transaction(async (tx) => {
    const cfaPerPoint = await getCfaPerPoint(tx);
    const cfaAmount = Math.round(pointsRequested * cfaPerPoint);

    // Débit conditionnel atomique : des achats concurrents ne peuvent pas
    // dépenser deux fois le même solde wallet.
    const debited = await tx.wallet.updateMany({
      where: { userId: req.user.id, balance: { gte: cfaAmount } },
      data: { balance: { decrement: cfaAmount }, totalSpent: { increment: cfaAmount }, lastActivityAt: new Date() }
    });
    if (debited.count !== 1) {
      const current = await tx.wallet.findUnique({ where: { userId: req.user.id } });
      const available = Number(current?.balance || 0);
      throw new ValidationError([{ path: 'wallet', message: `Solde insuffisant. Disponible: ${available} FCFA, requis: ${cfaAmount} FCFA (${pointsRequested} pts × ${cfaPerPoint} FCFA/pt)` }]);
    }
    const wallet = await tx.wallet.findUnique({ where: { userId: req.user.id } });
    const balanceAfter = Number(wallet.balance);
    await tx.walletTransaction.create({
      data: {
        walletUserId: req.user.id,
        type: 'commission',
        amount: cfaAmount,
        balanceBefore: balanceAfter + cfaAmount,
        balanceAfter,
        description: `Achat de ${pointsRequested} points (${cfaPerPoint} FCFA/pt)`,
        origin: 'score_purchase',
        status: 'completed'
      }
    });

    await tx.score.upsert({
      where: { userId: req.user.id },
      update: { points: { increment: pointsRequested }, totalEarned: { increment: pointsRequested }, lastUpdated: new Date() },
      create: { userId: req.user.id, points: pointsRequested, totalEarned: pointsRequested }
    });
    const transaction = await tx.scoreTransaction.create({
      data: { userId: req.user.id, amount: pointsRequested, type: 'purchase', source: 'wallet', description: `Achat de ${pointsRequested} points via portefeuille (${cfaAmount} FCFA)`, metadata: { cfaPerPoint, cfaAmount } }
    });

    return { transaction };
  });

  return ok(res, { message: 'Points achetes via portefeuille', data: { transaction: serializeScoreTransaction(result.transaction) } });
});

async function mutateScore({ userId, amount, type, description, parcelId, metadata = {}, direction }) {
  const magnitude = Number(amount);
  // Rejette les montants non numériques, nuls, négatifs ou non entiers. Un
  // montant négatif ne doit jamais permettre de contourner la logique de débit.
  if (!Number.isFinite(magnitude) || magnitude <= 0 || !Number.isInteger(magnitude)) {
    throw new ValidationError([{ path: 'amount', message: 'Le montant doit etre un nombre entier positif' }]);
  }

  const delta = direction === 'debit' ? -magnitude : magnitude;
  return prisma.$transaction(async (tx) => {
    let score;
    if (direction === 'debit') {
      // Le contrôle du solde et le débit sont une seule instruction SQL. Deux
      // requêtes concurrentes ne peuvent donc jamais créer un solde négatif en
      // lisant toutes les deux l'ancien nombre de points.
      const debited = await tx.score.updateMany({
        where: { userId, points: { gte: magnitude } },
        data: {
          points: { decrement: magnitude },
          totalSpent: { increment: magnitude },
          lastUpdated: new Date()
        }
      });
      if (debited.count !== 1) {
        const current = await tx.score.findUnique({ where: { userId } });
        const currentPoints = Number(current?.points ?? 0);
        throw new ValidationError([{ path: 'amount', message: `Points insuffisants (${currentPoints} disponibles, ${magnitude} requis)` }]);
      }
      score = await tx.score.findUnique({ where: { userId } });
    } else {
      score = await tx.score.upsert({
        where: { userId },
        update: {
          points: { increment: delta },
          totalEarned: { increment: magnitude },
          lastUpdated: new Date()
        },
        create: {
          userId,
          points: magnitude,
          totalEarned: magnitude,
          totalSpent: 0
        }
      });
    }
    const transaction = await tx.scoreTransaction.create({ data: { userId, amount: delta, type, parcelId, description, metadata } });
    return { score, transaction };
  });
}

export const debitScore = handle('score.debit', async (req, res) => {
  const result = await mutateScore({ userId: req.body.userId || req.user.id, amount: Number(req.body.amount), type: req.body.type || 'debit', description: req.body.description || 'Debit points', parcelId: req.body.parcelId, direction: 'debit' });
  return ok(res, { message: 'Points debites', data: { score: result.score, transaction: serializeScoreTransaction(result.transaction) } });
});

export const creditScore = handle('score.credit', async (req, res) => {
  const result = await mutateScore({ userId: req.body.userId || req.user.id, amount: Number(req.body.amount), type: req.body.type || 'credit', description: req.body.description || 'Credit points', parcelId: req.body.parcelId, direction: 'credit' });
  return ok(res, { message: 'Points credites', data: { score: result.score, transaction: serializeScoreTransaction(result.transaction) } });
});

export const refundScore = handle('score.refund', async (req, res) => {
  const result = await mutateScore({ userId: req.body.userId || req.user.id, amount: Number(req.body.amount || 0), type: 'refund', description: req.body.reason || 'Remboursement points', direction: 'credit' });
  return ok(res, { message: 'Points rembourses', data: { score: result.score, transaction: serializeScoreTransaction(result.transaction) } });
});

export const scoreStats = handle('score.stats', async (req, res) => {
  const [totalUsers, totalPoints, transactions] = await Promise.all([
    prisma.score.count(),
    prisma.score.aggregate({ _sum: { points: true, totalEarned: true, totalSpent: true } }),
    prisma.scoreTransaction.count()
  ]);
  return ok(res, { message: 'Stats score', data: { stats: { totalUsers, transactions, sums: totalPoints._sum } } });
});

// ============================================================
// ADDRESSES - Adresses
// ============================================================

export const listAddresses = handle('addresses.list', async (req, res) => {
  const addresses = await prisma.address.findMany({ where: { userId: req.user.id }, orderBy: [{ isDefault: 'desc' }, { createdAt: 'desc' }] });
  return ok(res, { message: 'Adresses', data: { addresses } });
});

// Champs du carnet uniquement : l'identifiant et le propriétaire ne viennent
// jamais du terminal (l'app renvoie l'adresse entière, dates comprises).
const ADDRESS_FIELDS = ['label', 'address', 'city', 'region', 'latitude', 'longitude', 'isDefault'];
const addressData = (body) => Object.fromEntries(
  ADDRESS_FIELDS.filter((field) => body?.[field] !== undefined).map((field) => [field, body[field]])
);

export const createAddress = handle('addresses.create', async (req, res) => {
  const data = addressData(req.body);
  if (typeof data.address !== 'string' || !data.address.trim()) {
    throw new ValidationError([{ path: 'address', message: 'Adresse requise' }]);
  }
  const address = await prisma.$transaction(async (tx) => {
    if (data.isDefault) await tx.address.updateMany({ where: { userId: req.user.id }, data: { isDefault: false } });
    return tx.address.create({ data: { ...data, userId: req.user.id } });
  });
  return ok(res, { status: 201, message: 'Adresse creee', data: { address } });
});

export const updateAddress = handle('addresses.update', async (req, res) => {
  const data = addressData(req.body);
  const address = await prisma.$transaction(async (tx) => {
    // Le propriétaire est vérifié avant toute écriture.
    const owned = await tx.address.findFirst({ where: { id: req.params.addressId, userId: req.user.id } });
    if (!owned) throw new NotFoundError('Adresse introuvable');
    if (data.isDefault) await tx.address.updateMany({ where: { userId: req.user.id }, data: { isDefault: false } });
    return tx.address.update({ where: { id: owned.id }, data });
  });
  return ok(res, { message: 'Adresse mise a jour', data: { address } });
});

export const deleteAddress = handle('addresses.delete', async (req, res) => {
  const address = await prisma.address.findUnique({ where: { id: req.params.addressId } });
  if (!address || address.userId !== req.user.id) throw new NotFoundError('Adresse introuvable');
  await prisma.address.delete({ where: { id: address.id } });
  return ok(res, { message: 'Adresse supprimee' });
});

export const setDefaultAddress = handle('addresses.default', async (req, res) => {
  const address = await prisma.address.findUnique({ where: { id: req.params.addressId } });
  if (!address || address.userId !== req.user.id) throw new NotFoundError('Adresse introuvable');
  await prisma.$transaction([
    prisma.address.updateMany({ where: { userId: req.user.id }, data: { isDefault: false } }),
    prisma.address.update({ where: { id: address.id }, data: { isDefault: true } })
  ]);
  return ok(res, { message: 'Adresse par defaut mise a jour' });
});

// ============================================================
// FAVORITES - Favoris
// ============================================================

export const addFavoriteGarage = handle('favorites.addGarage', async (req, res) => {
  await prisma.favoriteGarage.upsert({
    where: { userId_garageId: { userId: req.user.id, garageId: req.params.garageId } },
    update: {},
    create: { userId: req.user.id, garageId: req.params.garageId }
  });
  return ok(res, { message: 'Zone ajoutee aux favoris' });
});

export const removeFavoriteGarage = handle('favorites.removeGarage', async (req, res) => {
  await prisma.favoriteGarage.deleteMany({ where: { userId: req.user.id, garageId: req.params.garageId } });
  return ok(res, { message: 'Zone retiree des favoris' });
});

export const favoriteGarages = handle('favorites.garages', async (req, res) => {
  const favorites = await prisma.favoriteGarage.findMany({ where: { userId: req.user.id }, include: { garage: true } });
  return ok(res, { message: 'Zones favorites', data: { garages: favorites.map((favorite) => serializeGarage(favorite.garage)) } });
});

// ============================================================
// MESSAGES - Messages
// ============================================================

// Fallback statique (défaut) — la valeur effective est lue via
// `readTimingsConfig()` dans `updateMessage` pour permettre un pilotage admin.
const MESSAGE_EDIT_WINDOW_MS_DEFAULT = TIMINGS_DEFAULTS.messageEditWindowMs;
const MESSAGE_BODY_MAX_LENGTH = 4000;
const PRICE_PROPOSAL_PREFIX = '__PRIX__';
// Roles habilites a lire et purger n'importe quel echange : l'admin et les
// deux cellules support (technique, commercial) traitent les signalements au
// meme titre que le super admin.
export const MESSAGE_MODERATOR_ROLES = [
  'super_admin',
  'admin',
  'support',
  'support_technique',
  'support_commercial'
];

function isPriceProposal(message) {
  return (message.body || '').startsWith(PRICE_PROPOSAL_PREFIX);
}

function serializeMessage(m) {
  if (!m) return null;
  return {
    id: m.id,
    senderId: m.senderId,
    receiverId: m.receiverId,
    parcelId: m.parcelId,
    body: m.body,
    audioUrl: m.audioUrl,
    photoUrl: m.photoUrl,
    videoUrl: m.videoUrl,
    isRead: m.isRead,
    createdAt: m.createdAt,
    editedAt: m.editedAt || null,
    isEdited: Boolean(m.editedAt)
  };
}

function messagePreview(message) {
  if (message.photoUrl) return '📷 Photo';
  if (message.videoUrl) return '🎥 Vidéo';
  if (message.audioUrl) return '🎤 Message vocal';
  if (isPriceProposal(message)) return '💰 Proposition de prix';
  return (message.body || '').slice(0, 80) || 'Nouveau message';
}

async function assertParcelConversationAccess(user, parcelId) {
  if (user.role === 'driver') {
    await findAccessibleParcelForDriver(user, parcelId);
    return;
  }
  await findReadableParcel(user, parcelId);
}

async function findEditableMessage(user, messageId) {
  const message = await prisma.message.findUnique({ where: { id: messageId } });
  if (!message || message.deletedAt) throw new NotFoundError('Message introuvable');
  if (message.senderId !== user.id) {
    throw new ForbiddenError('Seul l\'auteur peut modifier son message');
  }
  return message;
}

export const sendMessage = handle('messages.send', async (req, res) => {
  const receiverId = req.body.receiverId;
  if (!receiverId) throw new ValidationError([{ path: 'receiverId', message: 'Destinataire requis' }]);
  if (receiverId === req.user.id) {
    throw new ValidationError([
      { path: 'receiverId', message: 'Impossible de s\'envoyer un message a soi-meme' }
    ]);
  }

  const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
  const hasMedia = Boolean(req.body.audioUrl || req.body.photoUrl || req.body.videoUrl);
  if (!body && !hasMedia) {
    throw new ValidationError([{ path: 'body', message: 'Message vide' }]);
  }
  if (body.length > MESSAGE_BODY_MAX_LENGTH) {
    throw new ValidationError([
      { path: 'body', message: `Message limite a ${MESSAGE_BODY_MAX_LENGTH} caracteres` }
    ]);
  }

  const originalReceiver = await prisma.user.findFirst({
    where: { id: receiverId, deletedAt: null },
    select: { id: true, role: true, fullName: true }
  });

  // Valeur embarquee dans les anciennes APK : elle ne correspond pas
  // necessairement a un compte en base. Elle designe uniquement le support.
  const legacySupport = !originalReceiver && receiverId === 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
  if (!originalReceiver && !legacySupport) throw new NotFoundError('Destinataire introuvable');

  // Compatibilite des applications deja publiees : leur compte support fixe
  // ouvre desormais le meme fil partage, sans diffuser a tous les agents.
  if (!req.body.parcelId && (legacySupport || supportChat.isSupportAgent(originalReceiver)) && !supportChat.isSupportAgent(req.user)) {
    const department = originalReceiver?.role === 'support_technique' ? 'technique'
      : originalReceiver?.role === 'support_commercial' ? 'commercial' : 'general';
    const chat = await supportChat.openChat(req.user, req.user.id, department);
    const message = await supportChat.sendChatMessage(req.user, chat.id, {
      body, audioUrl: req.body.audioUrl || null, photoUrl: req.body.photoUrl || null, videoUrl: req.body.videoUrl || null
    });
    return ok(res, { status: 201, data: { message, messages: [message], conversationId: chat.id } });
  }

  if (!originalReceiver) throw new NotFoundError('Destinataire introuvable');

  const isSupportTarget = ['support_technique', 'support_commercial', 'support', 'admin', 'super_admin'].includes(originalReceiver.role);
  const supportType = req.body.type || '';
  const isSupportMessage = req.body.isSupportMessage === true || 
                           req.body.isSupport === true ||
                           supportType === 'support' ||
                           supportType === 'support_technique' ||
                           supportType === 'support_commercial' ||
                           (isSupportTarget && !req.body.isPrivate);

  if (isSupportMessage) {
    let targetRole = supportType;
    
    if (!targetRole || targetRole === '') {
      if (originalReceiver.role === 'support_technique') {
        targetRole = 'support_technique';
      } else if (originalReceiver.role === 'support_commercial') {
        targetRole = 'support_commercial';
      } else {
        targetRole = 'support';
      }
    }

    const roleMap = {
      'support': ['support_technique', 'support_commercial', 'support'],
      'support_technique': ['support_technique'],
      'support_commercial': ['support_commercial']
    };

    const roles = roleMap[targetRole] || ['support_technique', 'support_commercial', 'support'];

    const supportUsers = await prisma.user.findMany({
      where: {
        role: { in: roles },
        status: 'active'
      },
      select: { id: true, email: true, phone: true, fullName: true, role: true }
    });

    if (supportUsers.length === 0) {
      throw new NotFoundError(`Aucun support disponible pour le type: ${targetRole}`);
    }

    const messages = await prisma.$transaction(async (tx) => {
      const createdMessages = [];
      for (const user of supportUsers) {
        const msg = await tx.message.create({
          data: {
            senderId: req.user.id,
            receiverId: user.id,
            parcelId: req.body.parcelId || null,
            body: body,
            audioUrl: req.body.audioUrl || null,
            photoUrl: req.body.photoUrl || null,
            videoUrl: req.body.videoUrl || null,
            isRead: false
          }
        });
        createdMessages.push(msg);
      }
      return createdMessages;
    });

    await prisma.$transaction(async (tx) => {
      for (const user of supportUsers) {
        const sender = req.user;
        const typeLabel = targetRole === 'support_technique' ? 'technique' 
                        : targetRole === 'support_commercial' ? 'commercial' 
                        : 'support';
        
        await tx.notification.create({
          data: {
            userId: user.id,
            senderId: sender.id,
            senderName: sender.fullName || 'PRO COLIS',
            parcelId: req.body.parcelId || null,
            type: `support_message_${targetRole}`,
            title: `Nouveau message ${typeLabel} de ${sender.fullName}`,
            body: body?.slice(0, 100) || 'Nouveau message support',
            data: { 
              messageId: messages.find(m => m.receiverId === user.id)?.id,
              supportUserId: user.id,
              parcelId: req.body.parcelId,
              senderId: sender.id,
              targetRole: targetRole
            },
            priority: 'high'
          }
        });
      }
    });

    if (isBrevoConfigured()) {
      const sender = req.user;
      for (const user of supportUsers) {
        if (user.email) {
          sendNotificationEmail({
            email: user.email,
            subject: `[SUPPORT] Nouveau message de ${sender.fullName}`,
            message: body?.slice(0, 500) || 'Nouveau message support'
          }).catch(() => {});
        }
        if (user.phone) {
          sendNotificationSms({
            phone: user.phone,
            message: `[SUPPORT] ${sender.fullName}: ${body?.slice(0, 150) || 'Nouveau message'}`,
            tag: 'support'
          }).catch(() => {});
        }
      }
    }

    const typeLabel = targetRole === 'support_technique' ? 'technique' 
                    : targetRole === 'support_commercial' ? 'commercial' 
                    : 'support';

    return ok(res, {
      status: 201,
      message: `Message ${typeLabel} envoyé à ${supportUsers.length} agent(s)`,
      data: { 
        messages: messages.map(serializeMessage),
        supportUsers: supportUsers.map(u => ({ 
          id: u.id, 
          fullName: u.fullName, 
          role: u.role 
        })),
        targetRole: targetRole
      }
    });
  }

  const receiver = await prisma.user.findFirst({
    where: { id: receiverId, deletedAt: null },
    select: { id: true, status: true }
  });
  if (!receiver) throw new NotFoundError('Destinataire introuvable');
  if (receiver.status !== 'active') {
    throw new ConflictError('Ce compte ne peut plus recevoir de messages');
  }

  const parcelId = req.body.parcelId || null;
  if (parcelId) await assertParcelConversationAccess(req.user, parcelId);

  const message = await prisma.message.create({
    data: {
      senderId: req.user.id,
      receiverId,
      parcelId,
      body,
      audioUrl: req.body.audioUrl || null,
      photoUrl: req.body.photoUrl || null,
      videoUrl: req.body.videoUrl || null
    }
  });

  try {
    const sender = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: { fullName: true }
    });
    await prisma.notification.create({
      data: {
        userId: receiverId,
        senderId: req.user.id,
        senderName: sender?.fullName || 'PRO COLIS',
        parcelId,
        type: 'message',
        title: sender?.fullName ? `Nouveau message de ${sender.fullName}` : 'Nouveau message',
        body: messagePreview(message),
        data: { messageId: message.id, parcelId }
      }
    });
  } catch {
    /* noop */
  }

  return ok(res, { 
    status: 201, 
    message: 'Message envoye', 
    data: { message: serializeMessage(message) } 
  });
});

export const updateMessage = handle('messages.update', async (req, res) => {
  const existing = await findEditableMessage(req.user, req.params.messageId);

  if (isPriceProposal(existing)) {
    throw new ConflictError('Une proposition de prix ne peut pas etre modifiee');
  }

  const elapsed = Date.now() - new Date(existing.createdAt).getTime();
  const timings = await readTimingsConfig();
  const editWindowMs = timings.messageEditWindowMs ?? MESSAGE_EDIT_WINDOW_MS_DEFAULT;
  if (elapsed > editWindowMs) {
    throw new ConflictError('Le delai de modification de ce message est depasse');
  }

  const body = typeof req.body.body === 'string' ? req.body.body.trim() : '';
  if (!body) {
    throw new ValidationError([{ path: 'body', message: 'Le texte du message est requis' }]);
  }
  if (body.length > MESSAGE_BODY_MAX_LENGTH) {
    throw new ValidationError([
      { path: 'body', message: `Message limite a ${MESSAGE_BODY_MAX_LENGTH} caracteres` }
    ]);
  }
  if (body === existing.body) {
    return ok(res, { message: 'Message inchange', data: { message: serializeMessage(existing) } });
  }

  const message = await prisma.$transaction(async (tx) => {
    const updated = await tx.message.update({
      where: { id: existing.id },
      data: { body, editedAt: new Date() }
    });

    await audit(tx, req, {
      action: 'message.update',
      entityType: 'message',
      entityId: updated.id,
      beforeData: { body: existing.body },
      afterData: { body: updated.body }
    });

    return updated;
  });

  return ok(res, { message: 'Message modifie', data: { message: serializeMessage(message) } });
});

export const deleteMessage = handle('messages.delete', async (req, res) => {
  const existing = await prisma.message.findUnique({ where: { id: req.params.messageId } });
  if (!existing) throw new NotFoundError('Message introuvable');

  const isAuthor = existing.senderId === req.user.id;
  const isModerator = MESSAGE_MODERATOR_ROLES.includes(req.user.role);
  if (!isAuthor && !isModerator) {
    throw new ForbiddenError('Seul l\'auteur peut supprimer son message');
  }
  if (isAuthor && !isModerator && isPriceProposal(existing)) {
    throw new ConflictError('Une proposition de prix ne peut pas etre supprimee');
  }
  if (existing.deletedAt) {
    return ok(res, { message: 'Message deja supprime' });
  }

  const reason = moderationReason(req);

  await prisma.$transaction(async (tx) => {
    await tx.message.update({
      where: { id: existing.id },
      data: { deletedAt: new Date() }
    });

    if (!existing.isRead) {
      await tx.notification.deleteMany({
        where: {
          type: 'message',
          userId: existing.receiverId,
          isRead: false,
          data: { path: ['messageId'], equals: existing.id }
        }
      });
    }

    await audit(tx, req, {
      action: 'message.delete',
      entityType: 'message',
      entityId: existing.id,
      beforeData: { body: existing.body, senderId: existing.senderId, isRead: existing.isRead },
      afterData: { deleted: true, moderated: !isAuthor, reason }
    });
  });

  return ok(res, { message: 'Message supprime' });
});

export const messageThread = handle('messages.thread', async (req, res) => {
  const peerId = req.query.peerId;
  const parcelId = req.query.parcelId || null;
  if (!peerId) throw new ValidationError([{ path: 'peerId', message: 'peerId requis' }]);
  res.setHeader('Cache-Control', 'private, no-store');

  if (!parcelId && !supportChat.isSupportAgent(req.user)) {
    const peer = await prisma.user.findUnique({ where: { id: peerId }, select: { role: true } });
    if ((peer && supportChat.isSupportAgent(peer)) || (!peer && peerId === 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d')) {
      // Lire un ancien fil ne doit pas rouvrir une demande deja cloturee.
      const chat = await prisma.supportChatConversation.findUnique({ where: { userId: req.user.id } })
        ?? await supportChat.openChat(req.user, req.user.id);
      const result = await supportChat.chatThread(req.user, chat.id);
      return ok(res, { data: result });
    }
  }

  const where = {
    deletedAt: null,
    OR: [
      { senderId: req.user.id, receiverId: peerId },
      { senderId: peerId, receiverId: req.user.id }
    ]
  };
  if (parcelId === null) {
    where.parcelId = null;
  } else {
    where.parcelId = parcelId;
  }

  const [, messages] = await prisma.$transaction([
    prisma.message.updateMany({
      where: {
        receiverId: req.user.id,
        senderId: peerId,
        parcelId: parcelId === null ? null : parcelId,
        isRead: false,
        deletedAt: null
      },
      data: { isRead: true, readAt: new Date() }
    }),
    prisma.message.findMany({
      where,
      orderBy: { createdAt: 'asc' }
    }),
    // La notification FCM miroir ne doit pas rester « non lue » après
    // l'ouverture du fil, sinon la cloche et le badge divergent.
    prisma.notification.updateMany({
      where: {
        userId: req.user.id,
        senderId: peerId,
        parcelId: parcelId === null ? null : parcelId,
        type: 'message',
        isRead: false
      },
      data: { isRead: true, readAt: new Date() }
    })
  ]);

  return ok(res, { message: 'Conversation', data: { messages: messages.map(serializeMessage) } });
});

export const conversations = handle('messages.conversations', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');

  const messages = await prisma.message.findMany({
    where: {
      deletedAt: null,
      OR: [{ senderId: req.user.id }, { receiverId: req.user.id }]
    },
    include: {
      sender: { select: { id: true, fullName: true, profilePhoto: true, role: true } },
      receiver: { select: { id: true, fullName: true, profilePhoto: true, role: true } },
      parcel: { select: { id: true, trackingNumber: true } }
    },
    orderBy: { createdAt: 'desc' },
    take: 500
  });

  const conversationMap = new Map();
  for (const message of messages) {
    const isIncoming = message.receiverId === req.user.id;
    const otherUser = isIncoming ? message.sender : message.receiver;
    const key = `${otherUser.id}::${message.parcelId || '_'}`;
    const existing = conversationMap.get(key);

    if (existing) {
      if (isIncoming && !message.isRead) existing.unreadCount += 1;
      continue;
    }

    conversationMap.set(key, {
      ...serializeMessage(message),
      isRead: isIncoming ? message.isRead : true,
      unreadCount: isIncoming && !message.isRead ? 1 : 0,
      trackingNumber: message.parcel?.trackingNumber || null,
      otherUser
    });
  }

  return ok(res, {
    message: 'Conversations',
    data: { conversations: Array.from(conversationMap.values()) }
  });
});

export const readMessage = handle('messages.read', async (req, res) => {
  const [marked] = await prisma.$transaction([
    prisma.message.updateMany({
      where: { id: req.params.messageId, receiverId: req.user.id, deletedAt: null },
      data: { isRead: true, readAt: new Date() }
    }),
    prisma.notification.updateMany({
      where: {
        userId: req.user.id,
        type: 'message',
        isRead: false,
        data: { path: ['messageId'], equals: req.params.messageId }
      },
      data: { isRead: true, readAt: new Date() }
    })
  ]);
  if (marked.count === 0) {
    const exists = await prisma.message.findFirst({
      where: { id: req.params.messageId, receiverId: req.user.id, deletedAt: null },
      select: { id: true }
    });
    if (!exists) throw new NotFoundError('Message introuvable');
  }
  return ok(res, { message: 'Message lu' });
});

// ============================================================
// MESSAGES - Moderation (admin, support, technique, commercial)
// ============================================================

// Un signalement porte presque toujours sur un message que son auteur vient
// d'effacer : la moderation lit donc les messages supprimes par defaut, la ou
// les ecrans client/chauffeur les masquent (`deletedAt: null`).
const MODERATION_PARTICIPANT_SELECT = {
  id: true,
  fullName: true,
  phone: true,
  email: true,
  role: true,
  profilePhoto: true
};

const MODERATION_MESSAGE_INCLUDE = {
  sender: { select: MODERATION_PARTICIPANT_SELECT },
  receiver: { select: MODERATION_PARTICIPANT_SELECT },
  parcel: { select: { id: true, trackingNumber: true } }
};

const MODERATION_REASON_MAX_LENGTH = 500;
const MODERATION_BULK_MAX = 100;

function serializeModerationMessage(message) {
  if (!message) return null;
  return {
    ...serializeMessage(message),
    readAt: message.readAt || null,
    deletedAt: message.deletedAt || null,
    deletedBy: message.deletedBy || null,
    deletedReason: message.deletedReason || null,
    isDeleted: Boolean(message.deletedAt),
    isPriceProposal: isPriceProposal(message),
    preview: messagePreview(message),
    sender: message.sender || null,
    receiver: message.receiver || null,
    parcel: message.parcel
      ? { id: message.parcel.id, trackingNumber: message.parcel.trackingNumber }
      : null
  };
}

function moderationUuid(value, path) {
  if (value === undefined || value === null || value === '') return undefined;
  if (!UUID_PATTERN.test(String(value))) {
    throw new ValidationError([{ path, message: 'Identifiant invalide' }], 'Filtre de moderation invalide');
  }
  return String(value);
}

function moderationDateFilter(from, to) {
  const range = cleanUndefined({
    gte: from ? new Date(from) : undefined,
    lte: to ? new Date(to) : undefined
  });
  if (Object.values(range).some((date) => Number.isNaN(date.getTime()))) {
    throw new ValidationError([{ path: 'query.from', message: 'Date ISO invalide' }], 'Filtre de moderation invalide');
  }
  return Object.keys(range).length ? range : undefined;
}

function moderationReason(req) {
  const raw = req.body?.reason ?? req.query?.reason;
  const reason = typeof raw === 'string' ? raw.trim() : '';
  if (!reason) return null;
  if (reason.length > MODERATION_REASON_MAX_LENGTH) {
    throw new ValidationError([
      { path: 'body.reason', message: `Motif limite a ${MODERATION_REASON_MAX_LENGTH} caracteres` }
    ]);
  }
  return reason;
}

// `parcelId=none` cible les discussions hors colis (support, contact direct).
// Sans le parametre la moderation voit le fil complet, tous colis confondus :
// un signalement ne dit jamais dans quel fil precis le message a ete poste.
function moderationParcelScope(rawParcelId) {
  if (rawParcelId === undefined || rawParcelId === '') return undefined;
  if (rawParcelId === 'none' || rawParcelId === 'null') return null;
  return moderationUuid(rawParcelId, 'query.parcelId');
}

async function moderationUserIdsMatching(search) {
  // `phoneSearchVariants` rend [''] sur un texte sans chiffre : la clause serait
  // inutile et masquerait la recherche par nom.
  const phoneVariants = phoneSearchVariants(search).filter(Boolean);

  const users = await prisma.user.findMany({
    where: {
      OR: [
        { fullName: { contains: search, mode: 'insensitive' } },
        { email: { contains: search, mode: 'insensitive' } },
        { phone: { contains: search, mode: 'insensitive' } },
        ...(phoneVariants.length ? [{ phone: { in: phoneVariants } }] : [])
      ]
    },
    select: { id: true },
    take: 200
  });
  return users.map((user) => user.id);
}

export const moderationConversations = handle('messages.moderation.conversations', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const { page, limit, skip } = getPagination(req.query);
  const includeDeleted = req.query.includeDeleted !== 'false';
  const parcelScope = moderationParcelScope(req.query.parcelId);
  const userId = moderationUuid(req.query.userId, 'query.userId');
  const search = String(req.query.search || '').trim();

  const scopes = [];
  if (userId) scopes.push({ OR: [{ senderId: userId }, { receiverId: userId }] });
  if (search) {
    const matchedIds = await moderationUserIdsMatching(search);
    if (matchedIds.length === 0) {
      return ok(res, {
        message: 'Conversations',
        data: { conversations: [] },
        meta: paginationMeta({ page, limit, total: 0 })
      });
    }
    scopes.push({ OR: [{ senderId: { in: matchedIds } }, { receiverId: { in: matchedIds } }] });
  }

  const where = cleanUndefined({
    deletedAt: includeDeleted ? undefined : null,
    parcelId: parcelScope,
    AND: scopes.length ? scopes : undefined
  });

  // Le regroupement se fait sur les paires orientees (expediteur, destinataire) :
  // les deux sens d'un meme fil sont ensuite fusionnes sur une cle triee.
  const groups = await prisma.message.groupBy({
    by: ['senderId', 'receiverId', 'parcelId'],
    where,
    _count: { _all: true },
    _max: { createdAt: true }
  });

  const threads = new Map();
  for (const group of groups) {
    const participantIds = [group.senderId, group.receiverId].sort();
    const key = `${participantIds[0]}::${participantIds[1]}::${group.parcelId || '_'}`;
    const lastMessageAt = group._max.createdAt;
    const existing = threads.get(key);

    if (existing) {
      existing.messageCount += group._count._all;
      if (lastMessageAt > existing.lastMessageAt) existing.lastMessageAt = lastMessageAt;
      continue;
    }

    threads.set(key, {
      key,
      participantIds,
      parcelId: group.parcelId,
      messageCount: group._count._all,
      lastMessageAt
    });
  }

  const sorted = Array.from(threads.values()).sort(
    (a, b) => new Date(b.lastMessageAt) - new Date(a.lastMessageAt)
  );
  const total = sorted.length;

  const conversations = await Promise.all(
    sorted.slice(skip, skip + limit).map(async (thread) => {
      const [left, right] = thread.participantIds;
      const lastMessage = await prisma.message.findFirst({
        where: cleanUndefined({
          deletedAt: includeDeleted ? undefined : null,
          parcelId: thread.parcelId,
          OR: [
            { senderId: left, receiverId: right },
            { senderId: right, receiverId: left }
          ]
        }),
        orderBy: { createdAt: 'desc' },
        include: MODERATION_MESSAGE_INCLUDE
      });

      const participants = lastMessage
        ? [lastMessage.sender, lastMessage.receiver].sort((a, b) => a.id.localeCompare(b.id))
        : [];

      return {
        id: thread.key,
        parcelId: thread.parcelId,
        trackingNumber: lastMessage?.parcel?.trackingNumber || null,
        participants,
        messageCount: thread.messageCount,
        lastMessageAt: thread.lastMessageAt,
        lastMessage: serializeModerationMessage(lastMessage)
      };
    })
  );

  return ok(res, {
    message: 'Conversations',
    data: { conversations },
    meta: paginationMeta({ page, limit, total })
  });
});

export const moderationThread = handle('messages.moderation.thread', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const userId = moderationUuid(req.query.userId, 'query.userId');
  const peerId = moderationUuid(req.query.peerId, 'query.peerId');
  if (!userId || !peerId) {
    throw new ValidationError(
      [
        ...(userId ? [] : [{ path: 'query.userId', message: 'userId requis' }]),
        ...(peerId ? [] : [{ path: 'query.peerId', message: 'peerId requis' }])
      ],
      'Participants requis'
    );
  }

  const { page, limit, skip } = getPagination({ ...req.query, limit: req.query.limit || 100 });
  const includeDeleted = req.query.includeDeleted !== 'false';
  const parcelScope = moderationParcelScope(req.query.parcelId);

  const where = cleanUndefined({
    deletedAt: includeDeleted ? undefined : null,
    parcelId: parcelScope,
    OR: [
      { senderId: userId, receiverId: peerId },
      { senderId: peerId, receiverId: userId }
    ]
  });

  const [total, messages, participants] = await Promise.all([
    prisma.message.count({ where }),
    prisma.message.findMany({
      where,
      orderBy: { createdAt: 'asc' },
      skip,
      take: limit,
      include: MODERATION_MESSAGE_INCLUDE
    }),
    prisma.user.findMany({
      where: { id: { in: [userId, peerId] } },
      select: MODERATION_PARTICIPANT_SELECT
    })
  ]);

  if (participants.length === 0) throw new NotFoundError('Participants introuvables');

  return ok(res, {
    message: 'Conversation',
    data: { participants, messages: messages.map(serializeModerationMessage) },
    meta: paginationMeta({ page, limit, total })
  });
});

export const moderationMessages = handle('messages.moderation.list', async (req, res) => {
  res.setHeader('Cache-Control', 'private, no-store');
  const { page, limit, skip } = getPagination(req.query);
  const includeDeleted = req.query.includeDeleted !== 'false';
  const search = String(req.query.search || '').trim();
  const userId = moderationUuid(req.query.userId, 'query.userId');

  const scopes = [];
  if (userId) scopes.push({ OR: [{ senderId: userId }, { receiverId: userId }] });

  const where = cleanUndefined({
    deletedAt: includeDeleted ? undefined : null,
    senderId: moderationUuid(req.query.senderId, 'query.senderId'),
    receiverId: moderationUuid(req.query.receiverId, 'query.receiverId'),
    parcelId: moderationParcelScope(req.query.parcelId),
    createdAt: moderationDateFilter(req.query.from, req.query.to),
    body: search ? { contains: search, mode: 'insensitive' } : undefined,
    AND: scopes.length ? scopes : undefined
  });

  const [total, messages] = await Promise.all([
    prisma.message.count({ where }),
    prisma.message.findMany({
      where,
      orderBy: { createdAt: 'desc' },
      skip,
      take: limit,
      include: MODERATION_MESSAGE_INCLUDE
    })
  ]);

  return ok(res, {
    message: 'Messages',
    data: { messages: messages.map(serializeModerationMessage) },
    meta: paginationMeta({ page, limit, total })
  });
});

// La suppression reste logique (`deletedAt`) : un message signale doit
// disparaitre des ecrans sans effacer la preuve dont depend le litige.
async function softDeleteMessage(tx, req, message, reason) {
  await tx.message.update({
    where: { id: message.id },
    data: { deletedAt: new Date(), deletedBy: req.user.id, deletedReason: reason }
  });

  if (!message.isRead) {
    await tx.notification.deleteMany({
      where: {
        type: 'message',
        userId: message.receiverId,
        isRead: false,
        data: { path: ['messageId'], equals: message.id }
      }
    });
  }

  await audit(tx, req, {
    action: 'message.moderate.delete',
    entityType: 'message',
    entityId: message.id,
    beforeData: {
      body: message.body,
      senderId: message.senderId,
      receiverId: message.receiverId,
      parcelId: message.parcelId,
      isRead: message.isRead
    },
    afterData: { deleted: true, moderated: true, reason }
  });
}

export const moderationDeleteMessage = handle('messages.moderation.delete', async (req, res) => {
  const messageId = moderationUuid(req.params.messageId, 'params.messageId');
  const reason = moderationReason(req);

  const message = await prisma.message.findUnique({ where: { id: messageId } });
  if (!message) throw new NotFoundError('Message introuvable');
  if (message.deletedAt) {
    return ok(res, { message: 'Message deja supprime', data: { deleted: 0 } });
  }

  await prisma.$transaction(async (tx) => {
    await softDeleteMessage(tx, req, message, reason);
  });

  return ok(res, { message: 'Message supprime', data: { deleted: 1 } });
});

export const moderationRestoreMessage = handle('messages.moderation.restore', async (req, res) => {
  const messageId = moderationUuid(req.params.messageId, 'params.messageId');
  const reason = moderationReason(req);

  const message = await prisma.message.findUnique({ where: { id: messageId } });
  if (!message) throw new NotFoundError('Message introuvable');
  if (!message.deletedAt) {
    return ok(res, { message: 'Message deja visible', data: { restored: 0 } });
  }

  await prisma.$transaction(async (tx) => {
    await tx.message.update({
      where: { id: message.id },
      data: { deletedAt: null, deletedBy: null, deletedReason: null }
    });

    await audit(tx, req, {
      action: 'message.moderate.restore',
      entityType: 'message',
      entityId: message.id,
      beforeData: {
        body: message.body,
        senderId: message.senderId,
        receiverId: message.receiverId,
        parcelId: message.parcelId
      },
      afterData: { deleted: false, moderated: false, reason }
    });
  });

  return ok(res, { message: 'Message restaure', data: { restored: 1 } });
});

export const moderationDeleteMessages = handle('messages.moderation.bulkDelete', async (req, res) => {
  const rawIds = Array.isArray(req.body?.messageIds) ? req.body.messageIds : [];
  if (rawIds.length === 0) {
    throw new ValidationError([{ path: 'body.messageIds', message: 'Au moins un message requis' }]);
  }
  if (rawIds.length > MODERATION_BULK_MAX) {
    throw new ValidationError([
      { path: 'body.messageIds', message: `Maximum ${MODERATION_BULK_MAX} messages par appel` }
    ]);
  }

  const messageIds = rawIds.map((id, index) => moderationUuid(id, `body.messageIds.${index}`));
  const reason = moderationReason(req);

  const messages = await prisma.message.findMany({
    where: { id: { in: messageIds }, deletedAt: null }
  });

  // Chaque message ecrit sa propre ligne d'audit : la purge groupee reste
  // relisible message par message, au prix d'une transaction plus longue que
  // le delai Prisma par defaut (5 s).
  await prisma.$transaction(
    async (tx) => {
      for (const message of messages) {
        await softDeleteMessage(tx, req, message, reason);
      }
    },
    { timeout: 30000 }
  );

  return ok(res, {
    message: `${messages.length} message(s) supprime(s)`,
    data: { deleted: messages.length, requested: messageIds.length }
  });
});

// ============================================================
// SUPPORT - Support
// ============================================================

export const createSupportMessage = handle('support.create', async (req, res) => {
  const supportMessage = await prisma.supportMessage.create({
    data: { userId: req.user.id, subject: req.body.subject, message: req.body.message, metadata: req.body.metadata || {} }
  });
  return ok(res, { status: 201, message: 'Message support envoye', data: { supportMessage } });
});

export const listSupportMessages = handle('support.list', async (req, res) => {
  const where = req.user.role === 'super_admin' || req.user.role === 'admin' ? {} : { userId: req.user.id };
  const supportMessages = await prisma.supportMessage.findMany({ where, orderBy: { createdAt: 'desc' } });
  return ok(res, { message: 'Messages support', data: { supportMessages } });
});

// ============================================================
// RATINGS - Notes
// ============================================================

export const createRating = handle('ratings.create', async (req, res) => {
  const driverId = req.body.driverId;
  const ratingValue = Number(req.body.rating);

  if (!driverId) throw new ValidationError([{ path: 'body.driverId', message: 'Chauffeur requis' }]);
  if (!ratingValue || ratingValue < 1 || ratingValue > 5) {
    throw new ValidationError([{ path: 'body.rating', message: 'Note entre 1 et 5 requise' }]);
  }

  const rating = await prisma.rating.create({
    data: { parcelId: req.body.parcelId, driverId, ratedBy: req.user.id, rating: ratingValue, comment: req.body.comment }
  });

  const avg = await prisma.rating.aggregate({
    where: { driverId },
    _avg: { rating: true }
  });

  await prisma.user.update({
    where: { id: driverId },
    data: { rating: avg._avg.rating ? Math.round(avg._avg.rating * 100) / 100 : 0 }
  });

  return ok(res, { status: 201, message: 'Note enregistree', data: { rating } });
});

export const driverRatings = handle('ratings.driver', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = { driverId: req.params.driverId };
  const [total, ratings] = await Promise.all([
    prisma.rating.count({ where }),
    prisma.rating.findMany({ where, include: { author: { select: { id: true, fullName: true, profilePhoto: true } } }, orderBy: { createdAt: 'desc' }, skip, take: limit })
  ]);
  return ok(res, { message: 'Notes chauffeur', data: { ratings }, meta: paginationMeta({ page, limit, total }) });
});

// ============================================================
// COUPONS - Coupons
// ============================================================

export const availableCoupons = handle('coupons.available', async (_req, res) => {
  return ok(res, { message: 'Coupons disponibles', data: { coupons: [] } });
});

// ============================================================
// SEARCH - Recherche
// ============================================================

export const searchParcels = handle('search.parcels', async (req, res) => {
  if (staffRoles.includes(req.user.role)) {
    // Conserver la limite historique des clients mobiles.
    const { where, skip, limit } = staffQuery(req.user, { limit: 50, ...req.query });
    const parcels = await prisma.parcel.findMany({ where, skip, take: limit, include: parcelInclude,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }] });
    return ok(res, { data: { parcels: parcels.map(p => serializeParcel(p, { viewer: req.user })) } });
  }
  if (!['client', 'driver'].includes(req.user.role)) throw new ForbiddenError();
  const driver = req.user.role === 'driver';
  const q = String(req.query.q ?? '').trim();
  const where = cleanUndefined({
    deletedAt: null, status: req.query.status,
    ...(driver ? { assignedDriverId: req.user.id } : { senderId: req.user.id }),
    OR: q ? ['trackingNumber', 'receiverName', 'senderName'].map(field => ({
      [field]: { contains: q, mode: 'insensitive' }
    })) : undefined
  });
  const parcels = await prisma.parcel.findMany({ where, include: parcelInclude, orderBy: { createdAt: 'desc' }, take: 50 });
  return ok(res, { data: { parcels: parcels.map(p => serializeParcel(p, { redactPayment: driver, viewer: req.user })) } });
});

export const vehicleTypes = handle('vehicles.types', async (_req, res) =>
  ok(res, { data: { vehicleTypes: VEHICLE_TYPES.map(({ value, label }) => ({ value, label })) } }));

export const shareDiscoveryPosition = handle('driver.discovery', async (req, res) => {
  if (typeof req.body.enabled !== 'boolean') {
    throw new ValidationError([{ path: 'body.enabled', message: 'Activation explicite requise' }]);
  }
  if (!req.body.enabled) {
    await prisma.driverDiscoveryPosition.deleteMany({ where: { driverId: req.user.id } });
    return ok(res, { data: { enabled: false } });
  }
  const latitude = coordinate(req.body.latitude, 'body.latitude', -90, 90);
  const longitude = coordinate(req.body.longitude, 'body.longitude', -180, 180);
  const updatedAt = new Date();
  await prisma.driverDiscoveryPosition.upsert({
    where: { driverId: req.user.id },
    create: { driverId: req.user.id, latitude, longitude, updatedAt },
    update: { latitude, longitude, updatedAt }
  });
  return ok(res, { data: { enabled: true, expiresAt: new Date(updatedAt.getTime() + 600000) } });
});

export const mapDriverDiscovery = handle('drivers.discovery.map', async (req, res) => {
  const data = await discoverDriverMap(req.query, req.user);
  return ok(res, { message: 'Chauffeurs proches du retrait', data });
});

export const searchDrivers = handle('drivers.search', async (req, res) => {
  let scope = req.query.garageId ? { garageId: req.query.garageId } : {};
  if (req.query.zoneId) {
    const { zone, garageId } = await resolveZoneRef(req.query.zoneId);
    if (!zone && !garageId) throw new NotFoundError('Zone introuvable');
    scope = { OR: [
      ...(zone ? [{ driverZones: { some: { zoneId: zone.id } } }] : []),
      ...(garageId ? [{ garageId }] : [])
    ] };
  }
  const drivers = await discoverDrivers(req.query, req.user, scope);
  return ok(res, { message: 'Chauffeurs', data: { drivers } });
});

export const publicDriverDetail = handle('drivers.detail', async (req, res) => {
  const driver = await prisma.user.findFirst({ where: { id: req.params.driverId, role: 'driver' }, select: publicDriverDetailSelect });
  if (!driver) throw new NotFoundError('Chauffeur introuvable');
  return ok(res, { message: 'Detail chauffeur', data: { driver: serializePublicDriver(driver, { detailed: true }) } });
});

export const garagePublicDrivers = handle('drivers.garage', async (req, res) => {
  const verifiedOnly = ['true', '1'].includes(String(req.query.verifiedOnly || '').toLowerCase());
  const drivers = await prisma.user.findMany({
    where: {
      role: 'driver',
      garageId: req.params.garageId,
      status: 'active',
      ...(verifiedOnly ? { isVerified: true } : {})
    },
    select: publicDriverSelect,
    orderBy: [
      { isVerified: 'desc' },
      { rating: 'desc' },
      { completedDeliveries: 'desc' },
      { fullName: 'asc' }
    ]
  });
  return ok(res, { message: 'Chauffeurs zone', data: { drivers: drivers.map((d) => serializePublicDriver(d)) } });
});

// ============================================================
// DRIVER LOCATION - Localisation chauffeur
// ============================================================

function parseCoordinate(value, path, min, max) {
  const num = Number(value);
  if (value === undefined || value === null || value === '' || !Number.isFinite(num)) {
    throw new ValidationError([{ path, message: 'Coordonnee requise' }]);
  }
  if (num < min || num > max) {
    throw new ValidationError([{ path, message: `Coordonnee hors plage (${min}..${max})` }]);
  }
  return num;
}

export const saveDriverLocation = handle('driver.location', async (req, res) => {
  const parcelId = req.body.parcelId;
  if (typeof parcelId !== 'string' || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(parcelId)) {
    throw new ValidationError([{ path: 'body.parcelId', message: 'Identifiant de colis valide requis' }]);
  }

  const latitude = parseCoordinate(req.body.latitude, 'body.latitude', -90, 90);
  const longitude = parseCoordinate(req.body.longitude, 'body.longitude', -180, 180);

  let accuracy = null;
  if (req.body.accuracy !== undefined && req.body.accuracy !== null && req.body.accuracy !== '') {
    const parsedAccuracy = Number(req.body.accuracy);
    if (!Number.isFinite(parsedAccuracy) || parsedAccuracy < 0) {
      throw new ValidationError([{ path: 'body.accuracy', message: 'Precision invalide' }]);
    }
    accuracy = parsedAccuracy;
  }

  const capturedAt = req.body.capturedAt === undefined ? new Date() : new Date(req.body.capturedAt);
  const age = Date.now() - capturedAt.getTime();
  if ((req.body.capturedAt !== undefined && typeof req.body.capturedAt !== 'string') ||
      !Number.isFinite(age) || age < -5000 || age > 60000) {
    throw new ValidationError([{ path: 'body.capturedAt', message: 'Une mesure GPS de moins d’une minute est requise' }]);
  }

  // Le chauffeur ne peut tracer que le colis qui lui est reellement assigne.
  // Le driverId vient exclusivement de l'authentification, jamais du client.
  const location = await prisma.$transaction(async tx => {
    // Le verrou ordonne l’envoi GPS et le changement de statut : une requête en
    // vol ne peut écrire une nouvelle position après la livraison/annulation.
    await tx.$queryRaw`SELECT id FROM parcels WHERE id = ${parcelId}::uuid FOR UPDATE`;
    const parcel = await tx.parcel.findUnique({ where: { id: parcelId } });
    if (!parcel || parcel.deletedAt) throw new NotFoundError('Colis introuvable');
    if (parcel.assignedDriverId !== req.user.id) {
      throw new ForbiddenError("Vous n'êtes pas assigné à ce colis");
    }
    // Une position ne doit être persistée que pendant la fenêtre où le suivi est
    // réellement actif. Cela évite qu'un mobile en retard ou resté ouvert publie
    // la position privée du chauffeur avant la prise en charge ou après livraison.
    if (!GPS_LIVE_PARCEL_STATUSES.includes(parcel.status)) {
      throw new ConflictError("Le suivi GPS n'est pas actif pour le statut actuel du colis");
    }

    return tx.driverLocation.create({
      data: {
        driverId: req.user.id,
        parcelId,
        latitude,
        longitude,
        accuracy,
        // Horodatage du GPS, pas du réseau : un ancien paquet arrivé en retard
        // ne doit pas remplacer une mesure plus récente ni rajeunir sa position.
        createdAt: capturedAt
      }
    });
  });

  return ok(res, { status: 201, message: 'Position enregistree', data: { location: serializeDriverLocation(location) } });
});

// La liste des missions affichées est paginée ; les colis réellement suivis
// doivent être complets, y compris une ancienne mission encore en transit.
export const activeTrackingParcels = handle('driver.trackingParcels', async (req, res) => {
  const parcels = await prisma.parcel.findMany({
    where: { assignedDriverId: req.user.id, deletedAt: null, status: { in: GPS_LIVE_PARCEL_STATUSES } },
    select: { id: true }, orderBy: { id: 'asc' }
  });
  return ok(res, { data: { parcelIds: parcels.map(parcel => parcel.id) } });
});

// ============================================================
// ADVERTISEMENTS - Annonces
// ============================================================

const ADVERTISEMENT_EDITABLE_TEXT_FIELDS = ['departureCity', 'arrivalCity', 'description', 'audioUrl'];
const ADVERTISEMENT_EDITABLE_DECIMAL_FIELDS = ['availableWeight', 'proposedPrice'];
const ADVERTISEMENT_EDITABLE_ID_FIELDS = [
  'departureGarageId',
  'arrivalGarageId',
  'departureZoneId',
  'arrivalZoneId'
];

// Les listes et le détail doivent charger les mêmes lieux, y compris les
// anciennes annonces rattachées uniquement à un garage.
const advertisementLocationInclude = {
  departureZone: true, arrivalZone: true,
  departureGarage: true, arrivalGarage: true, transitLine: true
};

const ADVERTISEMENT_EDITABLE_STATUSES = ['open'];
const ADVERTISEMENT_LIVE_OFFER_STATUSES = ['pending', 'countered'];
const PARCEL_OFFERABLE_STATUSES = ['pending', 'free'];

async function findOwnedAdvertisement(user, advertisementId, include) {
  const advertisement = await prisma.advertisement.findUnique({
    where: { id: advertisementId },
    include: { ...advertisementLocationInclude, ...include }
  });
  if (!advertisement) throw new NotFoundError('Annonce introuvable');
  if (user.role !== 'super_admin' && advertisement.driverId !== user.id) {
    throw new ForbiddenError('Annonce non autorisee');
  }
  return advertisement;
}

function parseFutureDate(value, path) {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new ValidationError([{ path, message: 'Date invalide' }]);
  }
  if (date.getTime() <= Date.now()) {
    throw new ValidationError([{ path, message: 'La date de depart doit etre future' }]);
  }
  return date;
}

function positiveDecimal(value, path) {
  const parsed = decimal(value);
  if (parsed === null) return null;
  if (!Number.isFinite(Number(parsed)) || Number(parsed) < 0) {
    throw new ValidationError([{ path, message: 'Valeur numerique positive attendue' }]);
  }
  return parsed;
}

function assertAdvertisementRoute(source) {
  if (!source.departureZoneId && !source.departureGarageId && !source.departureCity) {
    throw new ValidationError([{ path: 'departureZoneId', message: 'Lieu de depart requis' }]);
  }
  if (!source.arrivalZoneId && !source.arrivalGarageId && !source.arrivalCity) {
    throw new ValidationError([{ path: 'arrivalZoneId', message: 'Lieu d\'arrivee requis' }]);
  }
}

export const listAdvertisements = handle('advertisements.list', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = cleanUndefined({ status: req.query.status });
  const { pickupZoneId, dropoffZoneId, serviceType, lineNumber } = req.query;
  const routeSearch = pickupZoneId !== undefined || dropoffZoneId !== undefined;
  if (routeSearch && (!pickupZoneId || !dropoffZoneId)) throw new ValidationError([{ path: 'query', message: 'Précisez le retrait et la remise' }]);
  if (serviceType && !['trip', 'gp', 'shuttle'].includes(serviceType)) throw new ValidationError([{ path: 'serviceType', message: 'Service invalide' }]);
  const filtered = routeSearch || serviceType || lineNumber;
  if (filtered) {
    const weight = req.query.weight === undefined ? 0.01 : Number(req.query.weight);
    if (!Number.isFinite(weight) || weight <= 0) throw new ValidationError([{ path: 'weight', message: 'Poids positif requis' }]);
    // Filtrer avant pagination : une escale ne figure pas dans les terminus.
    const candidates = await prisma.advertisement.findMany({ where: { ...where, status: 'open' },
      include: { ...advertisementLocationInclude, driver: true, offers: { include: { parcel: true } } }, orderBy: { departureAt: 'asc' } });
    const matches = candidates.flatMap(ad => {
      const itinerary = ad.metadata?.itinerary;
      if (!itinerary || (serviceType && itinerary.serviceType !== serviceType) ||
          (lineNumber && !matchesTransport(ad, lineNumber))) return [];
      if (!itinerary.stops.some((_, i) => pickupDeadline(ad, i) > Date.now())) return [];
      let segment = null;
      if (routeSearch) {
        try { segment = assertSegmentCapacity(ad, { departureZoneId: pickupZoneId, arrivalZoneId: dropoffZoneId, weight }, ad.offers.filter(o => o.status === 'accepted')); }
        catch (error) { if (error instanceof ConflictError) return []; throw error; }
      }
      return [{ ...serializeAdvertisement(ad, { viewer: req.user }), matchingSegment: segment }];
    });
    return ok(res, { message: 'Trajets compatibles', data: { advertisements: matches.slice(skip, skip + limit) }, meta: paginationMeta({ page, limit, total: matches.length }) });
  }
  const [total, advertisements] = await Promise.all([
    prisma.advertisement.count({ where }),
    prisma.advertisement.findMany({ where, include: { ...advertisementLocationInclude, driver: { include: { garage: true } }, offers: true }, orderBy: { createdAt: 'desc' }, skip, take: limit })
  ]);
  return ok(res, { message: 'Annonces', data: { advertisements: advertisements.map(ad => serializeAdvertisement(ad, { viewer: req.user })) }, meta: paginationMeta({ page, limit, total }) });
});

export const myAdvertisements = handle('advertisements.my', async (req, res) => {
  const advertisements = await prisma.advertisement.findMany({ where: { driverId: req.user.id }, include: { ...advertisementLocationInclude, driver: true, offers: { include: { client: true, parcel: { include: { media: true } } } } }, orderBy: { createdAt: 'desc' } });
  return ok(res, { message: 'Mes annonces', data: { advertisements: advertisements.map(ad => serializeAdvertisement(ad, { viewer: req.user })) } });
});

export const departureDriverOptions = handle('advertisements.drivers', async (req, res) => {
  const drivers = await departureDrivers(prisma, req.user, req.query, env.REQUIRE_DRIVER_VERIFICATION);
  return ok(res, { message: 'Chauffeurs disponibles', data: { drivers } });
});

export const createAdvertisement = handle('advertisements.create', async (req, res) => {
  const delegated = staffRoles.includes(req.user.role);
  if (!delegated) await assertDriverVerified(req);
  assertAdvertisementRoute(req.body);
  // Référence optionnelle au catalogue DDD / AFTU : seule la clé étrangère est validée,
  // les arrêts précis viennent de l'itinéraire fourni par le chauffeur (qui peut adapter).
  let transitLineId = null;
  if (req.body.transitLineId) {
    const line = await prisma.transitLine.findUnique({ where: { id: req.body.transitLineId } });
    if (!line) throw new NotFoundError('Ligne de transport introuvable');
    transitLineId = line.id;
  }
  const advertisement = await prisma.$transaction(async (tx) => {
    // Le bénéficiaire possède le trajet, ses modèles et les offres futures.
    // L'identité de l'agent reste sur la requête pour le journal d'audit.
    const owner = delegated ? await delegatedDriver(tx, req.user, req.body, env.REQUIRE_DRIVER_VERIFICATION) : req.user;
    const transport = req.body.itinerary ? await registeredTransport(owner.id, req.body.vehicleId, tx) : null;
    const itinerary = req.body.itinerary === undefined ? null : await normalizeItinerary(
      req.body.itinerary ? { ...req.body.itinerary, serviceType: transport.serviceType } : null, req.body, tx);
    const created = await tx.advertisement.create({
      data: {
        driverId: owner.id,
        departureGarageId: delegated ? owner.garageId : req.body.departureGarageId || null,
        arrivalGarageId: req.body.arrivalGarageId || null,
        departureZoneId: req.body.departureZoneId || null,
        arrivalZoneId: req.body.arrivalZoneId || null,
        departureCity: req.body.departureCity,
        arrivalCity: req.body.arrivalCity,
        departureAt: req.body.departureAt ? parseFutureDate(req.body.departureAt, 'departureAt') : null,
        availableWeight: positiveDecimal(req.body.availableWeight, 'availableWeight'),
        proposedPrice: positiveDecimal(req.body.proposedPrice, 'proposedPrice'),
        description: req.body.description,
        audioUrl: req.body.audioUrl,
        transitLineId,
        metadata: itinerary ? { itinerary, transport } : {}
      },
      include: { ...advertisementLocationInclude, driver: true, offers: true }
    });

    if (delegated) {
      await notify(tx, { userId: owner.id, senderId: req.user.id, senderName: req.user.fullName,
        type: 'advertisement', title: 'Départ publié en votre nom',
        body: itinerary.stops[0].name + ' → ' + itinerary.stops.at(-1).name,
        data: { advertisementId: created.id } });
    }
    await rememberRoute(tx, created);
    await notifyRouteAlerts(tx, created);

    await audit(tx, req, {
      action: 'advertisement.create',
      entityType: 'advertisement',
      entityId: created.id,
      afterData: {
        driverId: owner.id, delegated,
        status: created.status,
        departureAt: created.departureAt ? created.departureAt.toISOString() : null,
        proposedPrice: created.proposedPrice ? String(created.proposedPrice) : null
      }
    });

    return created;
  });

  return ok(res, { status: 201, message: 'Annonce creee', data: { advertisement: serializeAdvertisement(advertisement, { viewer: req.user }) } });
});

export const advertisementDetail = handle('advertisements.detail', async (req, res) => {
  const advertisement = await prisma.advertisement.findUnique({
    where: { id: req.params.advertisementId },
    include: {
      ...advertisementLocationInclude,
      driver: { include: { garage: true } },
      offers: { include: { client: true, parcel: { include: { media: true } } } }
    }
  });
  if (!advertisement) throw new NotFoundError('Annonce introuvable');
  return ok(res, { message: 'Detail annonce', data: { advertisement: serializeAdvertisement(advertisement, { viewer: req.user }) } });
});

export const updateAdvertisement = handle('advertisements.update', async (req, res) => {
  const advertisement = await findOwnedAdvertisement(req.user, req.params.advertisementId, { offers: true });

  if (!ADVERTISEMENT_EDITABLE_STATUSES.includes(advertisement.status)) {
    throw new ConflictError('Une annonce fermee ou annulee n\'est plus modifiable');
  }
  if (advertisement.offers.some((offer) => offer.status === 'accepted')) {
    throw new ConflictError('Une offre a deja ete acceptee sur cette annonce');
  }

  const data = {};
  for (const field of ADVERTISEMENT_EDITABLE_TEXT_FIELDS) {
    if (req.body[field] === undefined) continue;
    const value = req.body[field] === null ? null : String(req.body[field]).trim();
    data[field] = value === '' ? null : value;
  }
  for (const field of ADVERTISEMENT_EDITABLE_DECIMAL_FIELDS) {
    if (req.body[field] === undefined) continue;
    data[field] = positiveDecimal(req.body[field], field);
  }
  for (const field of ADVERTISEMENT_EDITABLE_ID_FIELDS) {
    if (req.body[field] === undefined) continue;
    data[field] = req.body[field] || null;
  }
  if (req.body.departureAt !== undefined) {
    data.departureAt = req.body.departureAt ? parseFutureDate(req.body.departureAt, 'departureAt') : null;
  }

  // Revalider aussi les horaires lorsque le départ ou les terminus changent.
  if (req.body.itinerary !== undefined || advertisement.metadata?.itinerary) {
    const transport = await registeredTransport(advertisement.driverId, advertisement.metadata?.transport?.vehicleId);
    const input = req.body.itinerary === undefined ? advertisement.metadata.itinerary : req.body.itinerary;
    const itinerary = await normalizeItinerary(input ? { ...input, serviceType: transport.serviceType } : null, { ...advertisement, ...data }, prisma);
    data.metadata = { ...advertisement.metadata, itinerary, transport };
  }

  if (Object.keys(data).length === 0) {
    throw new ValidationError([{ path: 'body', message: 'Aucun champ modifiable fourni' }]);
  }

  assertAdvertisementRoute({ ...advertisement, ...data });

  const changedFields = Object.keys(data).filter(
    (field) => JSON.stringify(advertisement[field] ?? null) !== JSON.stringify(data[field] ?? null)
  );
  if (changedFields.length === 0) {
    return ok(res, {
      message: 'Annonce inchangee',
      data: { advertisement: serializeAdvertisement(advertisement, { viewer: req.user }) }
    });
  }

  const updated = await prisma.$transaction(async (tx) => {
    await tx.$queryRaw`SELECT id FROM advertisements WHERE id = ${advertisement.id}::uuid FOR UPDATE`;
    const current = await tx.advertisement.findUnique({ where: { id: advertisement.id }, select: { metadata: true } });
    if (current.metadata?.pickupWindow) throw new ConflictError('Collecte déjà démarrée, le trajet ne peut plus changer.');
    if (await tx.advertisementOffer.count({ where: { advertisementId: advertisement.id, status: 'accepted' } })) throw new ConflictError('Une offre vient d’être acceptée : le trajet ne peut plus changer');
    if (await tx.journeyLive.count({ where: { advertisementId: advertisement.id } })) throw new ConflictError('Arrêtez le suivi GPS avant de modifier ce départ');
    const result = await tx.advertisement.update({
      where: { id: advertisement.id },
      data,
      include: { ...advertisementLocationInclude, driver: true, offers: true }
    });

    await rememberRoute(tx, result);
    await notifyRouteAlerts(tx, result);

    await audit(tx, req, {
      action: 'advertisement.update',
      entityType: 'advertisement',
      entityId: advertisement.id,
      beforeData: pickAuditFields(advertisement, changedFields),
      afterData: pickAuditFields(result, changedFields)
    });

    const liveOffers = advertisement.offers.filter((offer) =>
      ADVERTISEMENT_LIVE_OFFER_STATUSES.includes(offer.status)
    );
    for (const offer of liveOffers) {
      await notify(tx, {
        userId: offer.clientId,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'ad_updated',
        title: 'Annonce modifiee',
        body: 'Le chauffeur a modifie son annonce. Verifiez votre offre en cours.',
        data: { advertisementId: advertisement.id, offerId: offer.id, changedFields },
        priority: 'high'
      });
    }

    return result;
  });

  return ok(res, { message: 'Annonce mise a jour', data: { advertisement: serializeAdvertisement(updated, { viewer: req.user }) } });
});

export const deleteAdvertisement = handle('advertisements.delete', async (req, res) => {
  const advertisement = await findOwnedAdvertisement(req.user, req.params.advertisementId, { offers: true });

  if (advertisement.offers.some((offer) => offer.status === 'accepted')) {
    throw new ConflictError(
      'Une offre acceptee est rattachee a cette annonce : fermez-la au lieu de la supprimer'
    );
  }

  await prisma.$transaction(async (tx) => {
    const liveOffers = advertisement.offers.filter((offer) =>
      ADVERTISEMENT_LIVE_OFFER_STATUSES.includes(offer.status)
    );
    for (const offer of liveOffers) {
      await notify(tx, {
        userId: offer.clientId,
        senderId: req.user.id,
        senderName: req.user.fullName,
        type: 'ad_offer_rejected',
        title: 'Annonce retiree',
        body: 'Le chauffeur a retire son annonce. Votre offre n\'est plus en jeu.',
        data: { advertisementId: advertisement.id, offerId: offer.id }
      });
    }

    await audit(tx, req, {
      action: 'advertisement.delete',
      entityType: 'advertisement',
      entityId: advertisement.id,
      beforeData: {
        status: advertisement.status,
        driverId: advertisement.driverId,
        offerCount: advertisement.offers.length
      }
    });

    await tx.advertisement.delete({ where: { id: advertisement.id } });
  });

  return ok(res, { message: 'Annonce supprimee' });
});

export const closeAdvertisement = handle('advertisements.close', async (req, res) => {
  const advertisement = await findOwnedAdvertisement(req.user, req.params.advertisementId, {
    driver: true,
    offers: true
  });

  if (advertisement.status !== 'open') {
    return ok(res, {
      message: 'Annonce deja fermee',
      data: { advertisement: serializeAdvertisement(advertisement, { viewer: req.user }) }
    });
  }

  const reason = req.body.reason ? String(req.body.reason).trim() : null;

  const closed = await prisma.$transaction(async (tx) => {
    await tx.journeyLive.deleteMany({ where: { advertisementId: advertisement.id } });
    const liveOffers = advertisement.offers.filter((offer) =>
      ADVERTISEMENT_LIVE_OFFER_STATUSES.includes(offer.status)
    );
    if (liveOffers.length) {
      await tx.advertisementOffer.updateMany({
        where: { id: { in: liveOffers.map((offer) => offer.id) } },
        data: {
          status: 'rejected',
          responseMessage: reason || 'L\'annonce a ete fermee par le chauffeur',
          respondedAt: new Date()
        }
      });
      for (const offer of liveOffers) {
        await notify(tx, {
          userId: offer.clientId,
          senderId: req.user.id,
          senderName: req.user.fullName,
          type: 'ad_offer_rejected',
          title: 'Annonce fermee',
          body: 'Le chauffeur a ferme son annonce. Votre offre n\'a pas ete retenue.',
          data: { advertisementId: advertisement.id, offerId: offer.id }
        });
      }
    }

    const result = await tx.advertisement.update({
      where: { id: advertisement.id },
      data: {
        status: 'closed',
        metadata: {
          ...(advertisement.metadata && typeof advertisement.metadata === 'object'
            ? advertisement.metadata
            : {}),
          closedReason: reason,
          closedAt: new Date().toISOString()
        }
      },
      include: { ...advertisementLocationInclude, driver: true, offers: true }
    });

    await audit(tx, req, {
      action: 'advertisement.close',
      entityType: 'advertisement',
      entityId: advertisement.id,
      beforeData: { status: advertisement.status },
      afterData: { status: 'closed', reason, rejectedOffers: liveOffers.length }
    });

    return result;
  });

  return ok(res, { message: 'Annonce fermee', data: { advertisement: serializeAdvertisement(closed, { viewer: req.user }) } });
});

export const senderPickupPin = handle('advertisements.pickupPin', async (req, res) => {
  const { advertisementId, offerId } = req.params;
  const proof = await prisma.$transaction(tx => issuePickupPin(tx, req.user.id, advertisementId, offerId));
  res.set('Cache-Control', 'no-store');
  return ok(res, { message: 'PIN de collecte', data: proof });
});

// handle assure le try/catch, la journalisation avec contexte et la réponse HTTP.
// Même verrou que l'acceptation : une fois le départ validé, plus aucune
// réservation possible à l'arrêt précédent, y compris depuis un écran périmé.
export const setPickupWindow = handle('advertisements.pickupWindow', async (req, res) => {
  const id = req.params.advertisementId;
  await assertDriverVerified(req);
  const pickupWindow = await prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM advertisements WHERE id = ${id}::uuid FOR UPDATE`;
    const ad = await tx.advertisement.findUnique({ where: { id } });
    if (!ad) throw new NotFoundError('Trajet introuvable');
    if (ad.driverId !== req.user.id) throw new ForbiddenError('Ce voyage appartient à un autre chauffeur.');
    if (req.body.action === 'open') {
      await registeredTransport(req.user.id, ad.metadata?.transport?.vehicleId, tx);
    }
    const window = nextPickupWindow(ad, req.body);
    await tx.advertisement.update({ where: { id }, data: { metadata: { ...ad.metadata, pickupWindow: window } } });
    await audit(tx, req, { action: 'advertisement.pickup.' + req.body.action, entityType: 'advertisement',
      entityId: id, afterData: window });
    return window;
  });
  return ok(res, { message: 'Arrêt actualisé', data: { pickupWindow } });
});

export const createAdvertisementOffer = handle('advertisements.offerCreate', async (req, res) => {
  const advertisementId = req.params.advertisementId;
  const { requestId, ...body } = req.body;
  const price = positiveDecimal(body.price, 'price');
  if (!(Number(price) > 0) || Number(price) >= 1e10) throw new ValidationError([], 'Prix positif requis.');
  if (body.newParcel && (body.parcelId || !requestId)) throw new ValidationError([], 'Demande de colis invalide.');

  // Une seule transaction crée le colis, son événement et sa proposition.
  // Une coupure réseau ou un arrêt fermé ne doit ni dupliquer ni laisser de colis orphelin.
  const saved = await prisma.$transaction(tx => once(tx, req.user.id, 'trip.offer', requestId, { advertisementId, body }, async () => {
    await tx.$queryRaw`SELECT id FROM advertisements WHERE id = ${advertisementId}::uuid FOR UPDATE`;
    const ad = await tx.advertisement.findUnique({ where: { id: advertisementId } });
    if (!ad) throw new NotFoundError('Annonce introuvable');
    if (ad.status !== 'open') throw new ConflictError('Cette annonce n’accepte plus d’offres');
    if (ad.driverId === req.user.id) throw new ForbiddenError('Impossible de faire une offre sur sa propre annonce');
    if (!ad.metadata?.itinerary && ad.departureAt && ad.departureAt.getTime() <= Date.now()) {
      throw new ConflictError('Le départ de cette annonce est déjà passé');
    }

    let parcel = null;
    if (body.newParcel) {
      if (!supportsPickup(ad)) throw new ConflictError('La saisie express est indisponible sur ce trajet.');
      const fields = parseExpressParcel(body.newParcel);
      await assertClientCanCreateParcel(tx, req.user.id);
      parcel = await tx.parcel.create({ data: {
        ...buildParcelData(req.user, { ...fields, proposedPrice: price }), departureGarageId: null
      } });
      await tx.parcelEvent.create({ data: { parcelId: parcel.id, status: parcel.status, userId: req.user.id,
        userName: req.user.fullName, userRole: req.user.role, description: 'Demande de remise directe au chauffeur',
        metadata: { advertisementId } } });
      await audit(tx, req, { action: 'parcel.create', entityType: 'parcel', entityId: parcel.id,
        afterData: { status: parcel.status, trackingNumber: parcel.trackingNumber, advertisementId } });
    } else if (body.parcelId) {
      parcel = await lockParcel(tx, body.parcelId);
      if (parcel.senderId !== req.user.id) throw new NotFoundError('Colis introuvable');
      if (parcel.assignedDriverId || !PARCEL_OFFERABLE_STATUSES.includes(parcel.status)) {
        throw new ConflictError('Ce colis n’est plus disponible pour une offre de trajet.');
      }
      const duplicate = await tx.advertisementOffer.findFirst({ where: {
        advertisementId, clientId: req.user.id, parcelId: parcel.id, status: { in: ADVERTISEMENT_LIVE_OFFER_STATUSES }
      }, select: { id: true } });
      if (duplicate) throw new ConflictError('Une offre est déjà en cours pour ce colis sur cette annonce.');
    } else if (ad.metadata?.itinerary) {
      throw new ValidationError([{ path: 'parcelId', message: 'Choisissez un colis pour réserver les arrêts' }]);
    }

    const reservations = ad.metadata?.itinerary ? await tx.advertisementOffer.findMany({
      where: { advertisementId, status: 'accepted' }, include: { parcel: true }
    }) : [];
    const segment = parcel && assertSegmentCapacity(ad, parcel, reservations);
    const stops = ad.transitLineId ? await tx.transitLineStop.findMany({
      where: { transitLineId: ad.transitLineId }, select: { order: true, zoneId: true }
    }) : [];
    const assignment = assignSegmentStops(ad, body, segment, stops);
    const created = await tx.advertisementOffer.create({ data: {
      advertisementId, clientId: req.user.id, parcelId: parcel?.id ?? null, price, message: body.message,
      ...assignment, lastOfferBy: 'client'
    } });
    await notify(tx, {
      userId: ad.driverId, senderId: req.user.id, senderName: req.user.fullName, type: 'ad_offer',
      title: segment ? `Collecte à ${segment.pickup.name} → ${segment.dropoff.name}` : 'Nouvelle offre client',
      body: `${req.user.fullName} propose ${created.price} FCFA pour votre annonce.`,
      data: { advertisementId, offerId: created.id, price: Number(created.price) }, priority: 'high'
    });
    return { offerId: created.id };
  }));
  const offer = await prisma.advertisementOffer.findUnique({
    where: { id: saved.offerId }, include: { advertisement: true, client: true, parcel: { include: { media: true } } }
  });
  if (!offer) throw new NotFoundError('Offre introuvable');
  return ok(res, { status: 201, message: 'Offre envoyée', data: { offer: serializeAdvertisementOffer(offer, { viewer: req.user }) } });
});

export const advertisementOffers = handle('advertisements.offers', async (req, res) => {
  const advertisement = await prisma.advertisement.findUnique({ where: { id: req.params.advertisementId } });
  if (!advertisement) throw new NotFoundError('Annonce introuvable');
  if (req.user.role !== 'super_admin' && advertisement.driverId !== req.user.id) throw new ForbiddenError('Annonce non autorisee');
  const offers = await prisma.advertisementOffer.findMany({ where: { advertisementId: advertisement.id }, include: { client: true, parcel: true }, orderBy: { createdAt: 'desc' } });
  return ok(res, { message: 'Offres annonce', data: { offers: offers.map(offer => serializeAdvertisementOffer({ ...offer, advertisement }, { viewer: req.user })) } });
});

// OPS-4 — Dashboard pilote 14 jours agrégeant les flux Phase 1-6.
export const adminPilot14dMetrics = handle('admin.pilot14d', async (req, res) => {
  if (req.user.role !== 'super_admin') throw new ForbiddenError('Accès réservé');
  const windowDays = Math.min(Math.max(Number(req.query?.windowDays) || 14, 1), 90);
  const { build14dPilotMetrics } = await import('../../utils/pilot-metrics-14d.js');
  const metrics = await build14dPilotMetrics(prisma, { windowDays });
  return ok(res, { message: 'Métriques pilote', data: metrics });
});

// ADM-1 — Admin dashboards : agrégats récents des flux Phase 1-5.
export const adminRecentWebhooks = handle('admin.recentWebhooks', async (req, res) => {
  if (req.user.role !== 'super_admin') throw new ForbiddenError('Accès réservé');
  const limit = Math.min(Number(req.query?.limit) || 50, 200);
  const rows = await prisma.webhookDelivery.findMany({
    orderBy: { createdAt: 'desc' },
    take: limit,
    select: {
      id: true, partnerKeyId: true, partnerName: true, url: true,
      eventType: true, status: true, attempts: true, maxAttempts: true,
      lastStatusCode: true, nextAttemptAt: true, deliveredAt: true, createdAt: true
    }
  });
  const stats = await prisma.webhookDelivery.groupBy({
    by: ['status'], _count: { _all: true }
  });
  return ok(res, {
    message: 'Webhooks récents',
    data: {
      deliveries: rows.map((r) => ({
        ...r,
        createdAt: r.createdAt?.toISOString() ?? null,
        deliveredAt: r.deliveredAt?.toISOString() ?? null,
        nextAttemptAt: r.nextAttemptAt?.toISOString() ?? null
      })),
      statusCounts: Object.fromEntries(stats.map((s) => [s.status, s._count._all]))
    }
  });
});

export const adminRecentStopEvents = handle('admin.recentStopEvents', async (req, res) => {
  if (req.user.role !== 'super_admin') throw new ForbiddenError('Accès réservé');
  const limit = Math.min(Number(req.query?.limit) || 50, 200);
  const rows = await prisma.journeyStopEvent.findMany({
    orderBy: { reachedAt: 'desc' },
    take: limit
  });
  return ok(res, {
    message: 'Arrêts atteints récents',
    data: {
      events: rows.map((r) => ({
        id: r.id,
        advertisementId: r.advertisementId,
        driverId: r.driverId,
        vehicleId: r.vehicleId,
        transitLineId: r.transitLineId,
        stopOrder: r.stopOrder,
        stopLabel: r.stopLabel,
        zoneId: r.zoneId,
        distanceMeters: r.distanceMeters,
        radiusMeters: r.radiusMeters,
        reachedAt: r.reachedAt?.toISOString() ?? null,
        confirmedBy: r.confirmedBy,
        createdAt: r.createdAt?.toISOString() ?? null
      }))
    }
  });
});

export const adminRecentHandovers = handle('admin.recentHandovers', async (req, res) => {
  if (req.user.role !== 'super_admin') throw new ForbiddenError('Accès réservé');
  const limit = Math.min(Number(req.query?.limit) || 50, 200);
  const rows = await prisma.parcelHandover.findMany({
    orderBy: { initiatedAt: 'desc' },
    take: limit,
    include: { parcel: { select: { trackingNumber: true } } }
  });
  const stats = await prisma.parcelHandover.groupBy({
    by: ['status'], _count: { _all: true }
  });
  return ok(res, {
    message: 'Correspondances récentes',
    data: {
      handovers: rows.map((h) => ({
        id: h.id,
        parcelId: h.parcelId,
        trackingNumber: h.parcel?.trackingNumber ?? null,
        fromDriverId: h.fromDriverId,
        toDriverId: h.toDriverId,
        status: h.status,
        initiatedAt: h.initiatedAt?.toISOString() ?? null,
        confirmedAt: h.confirmedAt?.toISOString() ?? null,
        cancelledAt: h.cancelledAt?.toISOString() ?? null,
        cancellationReason: h.cancellationReason
      })),
      statusCounts: Object.fromEntries(stats.map((s) => [s.status, s._count._all]))
    }
  });
});

// Phase 5 — Devis carriers internationaux (SCP-041).
// GET /parcels/:parcelId/international-offers → agrège les tarifs stubs
// DHL-like + économique. Nécessite une déclaration douanière signée (sinon
// on ne connaît ni l'origine ni la destination ni le poids déclaré).
export const parcelInternationalOffers = handle('parcel.internationalOffers', async (req, res) => {
  const parcel = await prisma.parcel.findUnique({
    where: { id: req.params.parcelId },
    select: { id: true, senderId: true, assignedDriverId: true, deletedAt: true, weight: true, customs: { select: { originCountry: true, destinationCountry: true, weightKg: true, signedAt: true } } }
  });
  if (!parcel || parcel.deletedAt) throw new NotFoundError('Colis introuvable');
  if (req.user.role !== 'super_admin' && parcel.senderId !== req.user.id && parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError('Accès refusé');
  }
  if (!parcel.customs) {
    throw new ValidationError([{ path: 'customs', message: 'Déclaration douanière requise pour obtenir un devis international' }]);
  }
  try {
    const result = estimateInternationalShipping({
      origin: parcel.customs.originCountry,
      destination: parcel.customs.destinationCountry,
      parcel: {
        weightKg: Number(parcel.customs.weightKg ?? parcel.weight ?? 0)
      }
    });
    return ok(res, {
      message: 'Devis internationaux',
      data: {
        parcelId: parcel.id,
        origin: parcel.customs.originCountry,
        destination: parcel.customs.destinationCountry,
        isCustomsSigned: Boolean(parcel.customs.signedAt),
        offers: result.offers,
        acceptedCarriers: result.acceptedCarriers
      }
    });
  } catch (err) {
    throw new ValidationError([{ path: 'customs', message: err.message }]);
  }
});

// Phase 5 — Déclarations douanières (SCP-040).
export const createParcelCustoms = handle('parcel.customs.create', async (req, res) => {
  const row = await svcCreateCustoms({ parcelId: req.params.parcelId, actor: req.user, body: req.body });
  return ok(res, { status: 201, message: 'Déclaration créée', data: { customs: serializeCustoms(row) } });
});

export const updateParcelCustoms = handle('parcel.customs.update', async (req, res) => {
  const row = await svcUpdateCustoms({ parcelId: req.params.parcelId, actor: req.user, body: req.body });
  return ok(res, { message: 'Déclaration mise à jour', data: { customs: serializeCustoms(row) } });
});

export const getParcelCustoms = handle('parcel.customs.get', async (req, res) => {
  const row = await svcGetCustoms({ parcelId: req.params.parcelId, actor: req.user });
  return ok(res, { message: 'Déclaration', data: { customs: serializeCustoms(row) } });
});

export const signParcelCustoms = handle('parcel.customs.sign', async (req, res) => {
  const row = await svcSignCustoms({ parcelId: req.params.parcelId, actor: req.user });
  return ok(res, { message: 'Déclaration signée', data: { customs: serializeCustoms(row) } });
});

// Phase 4 — Expéditions groupées (B2B / e-commerce).
export const createShipmentBatch = handle('shipment.batch.create', async (req, res) => {
  const batch = await svcCreateBatch({ actor: req.user, body: req.body });
  return ok(res, { status: 201, message: 'Lot créé', data: { batch: serializeBatch(batch) } });
});

export const attachParcelsToBatch = handle('shipment.batch.attach', async (req, res) => {
  const batch = await svcAttachBatchParcels({ batchId: req.params.batchId, actor: req.user, parcelIds: req.body?.parcelIds });
  return ok(res, { message: 'Colis rattachés', data: { batch: serializeBatch(batch) } });
});

export const detachParcelFromBatch = handle('shipment.batch.detach', async (req, res) => {
  const batch = await svcDetachBatchParcel({ batchId: req.params.batchId, parcelId: req.params.parcelId, actor: req.user });
  return ok(res, { message: 'Colis détaché', data: { batch: serializeBatch(batch) } });
});

export const closeShipmentBatch = handle('shipment.batch.close', async (req, res) => {
  const batch = await svcCloseBatch({ batchId: req.params.batchId, actor: req.user });
  return ok(res, { message: 'Lot clôturé', data: { batch: serializeBatch(batch) } });
});

export const getShipmentBatch = handle('shipment.batch.get', async (req, res) => {
  const batch = await svcGetBatch({ batchId: req.params.batchId, actor: req.user });
  return ok(res, { message: 'Lot', data: { batch: serializeBatch(batch) } });
});

export const listShipmentBatches = handle('shipment.batch.list', async (req, res) => {
  const batches = await svcListBatches({ actor: req.user, query: req.query });
  return ok(res, { message: 'Lots', data: { batches: batches.map((b) => serializeBatch(b)) } });
});

/**
 * Événements de tournée d'un lot d'expédition (arrivée arrêt, incident…).
 * V1 : persistés dans `AuditLog` (`entityType='shipment_batch'`,
 * `action='stop_event'`) pour éviter une migration de schéma avant que la
 * feature ne soit stabilisée. Si la volumétrie grandit, extraire dans une
 * table dédiée `shipment_batch_stop_events`.
 */
const BATCH_EVENT_TYPES = new Set([
  'arrival',
  'departure',
  'incident',
  'delay',
  'delivered',
  'event'
]);

export const listShipmentBatchStopEvents = handle('shipment.batch.events.list', async (req, res) => {
  const batch = await svcGetBatch({ batchId: req.params.batchId, actor: req.user });
  const rows = await prisma.auditLog.findMany({
    where: {
      entityType: 'shipment_batch',
      entityId: batch.id,
      action: 'stop_event'
    },
    orderBy: { createdAt: 'desc' },
    take: 200
  });
  const events = rows.map((row) => {
    const data = row.afterData || {};
    return {
      id: row.id,
      type: typeof data.type === 'string' ? data.type : 'event',
      label: typeof data.label === 'string' ? data.label : null,
      description: typeof data.description === 'string' ? data.description : null,
      parcelId: typeof data.parcelId === 'string' ? data.parcelId : null,
      stopLabel: typeof data.stopLabel === 'string' ? data.stopLabel : null,
      occurredAt:
        typeof data.occurredAt === 'string'
          ? data.occurredAt
          : row.createdAt?.toISOString() ?? null
    };
  });
  return ok(res, { message: 'Événements', data: { events } });
});

/**
 * Litiges formels (disputes) côté client/driver.
 *
 * V1 : persistés via `SupportTicket` (subject = sujet du litige, body =
 * description, category = `dispute:<kind>`). Les commentaires sont stockés
 * comme AuditLog (`action='dispute.comment'`, `entityId=ticketId`). Le
 * statut suit TicketStatus : open → pending/in_progress → resolved, plus
 * un statut synthétique `rejected` encodé dans `resolutionNote`.
 */
const DISPUTE_CATEGORIES = new Set(['damage', 'lost', 'delay', 'payment', 'other']);
const DISPUTE_CATEGORY_PREFIX = 'dispute:';

function disputeStatusFrom(ticket) {
  if (ticket.status === 'resolved') {
    const note = ticket.body?.includes('[DISPUTE_REJECTED]') ? 'rejected' : 'resolved';
    return note;
  }
  if (ticket.status === 'in_progress' || ticket.status === 'pending') return 'in_review';
  return 'open';
}

function disputeCategoryFrom(ticket) {
  if (typeof ticket.category === 'string' && ticket.category.startsWith(DISPUTE_CATEGORY_PREFIX)) {
    return ticket.category.slice(DISPUTE_CATEGORY_PREFIX.length);
  }
  return 'other';
}

function serializeDispute(ticket, events = []) {
  return {
    id: ticket.id,
    parcelId: ticket.parcelId ?? null,
    parcelTrackingNumber: ticket.parcelTrackingNumber ?? null,
    status: disputeStatusFrom(ticket),
    category: disputeCategoryFrom(ticket),
    subject: ticket.subject ?? null,
    description: ticket.body ?? '',
    claimedAmount: ticket.claimedAmount ?? null,
    currency: 'XOF',
    createdAt: ticket.createdAt?.toISOString() ?? null,
    resolvedAt: ticket.resolvedAt?.toISOString() ?? null,
    resolutionNote:
      typeof ticket.resolutionNote === 'string' && ticket.resolutionNote.length > 0
        ? ticket.resolutionNote
        : null,
    attachments: Array.isArray(ticket.attachments) ? ticket.attachments : [],
    events
  };
}

// Les anciens tickets conservent le lien avec leur colis dans le premier
// événement. Ne jamais le déduire du sujet, que le déclarant peut modifier.
function bindDispute(ticket, creation) {
  const link = creation?.afterData;
  return {
    ...ticket,
    parcelId: typeof link?.parcelId === 'string' ? link.parcelId : null,
    parcelTrackingNumber: typeof link?.parcelTrackingNumber === 'string' ? link.parcelTrackingNumber : null
  };
}

async function readableDispute(req) {
  // Les commentaires retournent aussi le fil complet. Appliquer la même
  // restriction que pour la consultation avant la moindre écriture.
  const staff = ['super_admin', 'support', 'support_technique'].includes(req.user.role);
  const ticket = await prisma.supportTicket.findFirst({
    where: {
      id: req.params.disputeId,
      category: { startsWith: DISPUTE_CATEGORY_PREFIX },
      ...(!staff ? { requesterId: req.user.id } : {})
    }
  });
  if (!ticket) throw new NotFoundError('Litige introuvable');
  return ticket;
}

async function disputeThread(ticket) {
  const events = await prisma.auditLog.findMany({
    where: { entityType: 'dispute', entityId: ticket.id },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
    take: 200
  });
  const serialized = events.map((e) => ({
    id: e.id,
    type: e.action?.split('.').pop() || 'event',
    actorName: typeof e.afterData?.actorName === 'string' ? e.afterData.actorName : null,
    message: typeof e.afterData?.message === 'string' ? e.afterData.message : null,
    occurredAt: e.createdAt?.toISOString() ?? null
  }));
  return serializeDispute(bindDispute(ticket, events.find(e => e.action === 'dispute.created')), serialized);
}

// handle intercepte les erreurs, journalise le contexte de la requête et
// renvoie le format d'erreur commun à Flutter et au navigateur.
export const listMyDisputes = handle('disputes.listMine', async (req, res) => {
  const tickets = await prisma.supportTicket.findMany({
    where: {
      requesterId: req.user.id,
      category: { startsWith: DISPUTE_CATEGORY_PREFIX }
    },
    orderBy: { createdAt: 'desc' },
    take: 100
  });
  // Une lecture groupée pour la page entière, limitée aux tickets autorisés.
  const links = tickets.length ? await prisma.auditLog.findMany({
    where: { entityType: 'dispute', action: 'dispute.created', entityId: { in: tickets.map(t => t.id) } },
    select: { entityId: true, afterData: true }
  }) : [];
  const byTicket = new Map(links.map(row => [row.entityId, row]));
  const disputes = tickets.map(t => serializeDispute(bindDispute(t, byTicket.get(t.id))));
  return ok(res, { message: 'Litiges', data: { disputes } });
});

export const getDispute = handle('disputes.get', async (req, res) => {
  const dispute = await disputeThread(await readableDispute(req));
  return ok(res, { message: 'Litige', data: { dispute } });
});

export const openDispute = handle('disputes.open', async (req, res) => {
  const parcel = await findReadableParcel(req.user, req.params.parcelId);
  const body = req.body || {};
  const category = typeof body.category === 'string' && DISPUTE_CATEGORIES.has(body.category)
    ? body.category
    : 'other';
  const description = typeof body.description === 'string' ? body.description.trim() : '';
  if (description.length < 20) {
    throw new ValidationError([{ path: 'body.description', message: 'Description trop courte (20+ caractères)' }]);
  }
  const subject = typeof body.subject === 'string' && body.subject.trim().length > 0
    ? body.subject.trim().slice(0, 160)
    : `Litige ${category} · ${parcel.trackingNumber}`;

  const reference = `DIS-${Date.now().toString(36).toUpperCase()}`;
  // Une création partielle laisserait un litige impossible à retrouver depuis le colis.
  const ticket = await prisma.$transaction(async (tx) => {
    const ticket = await tx.supportTicket.create({
      data: {
        reference,
        subject,
        body: description,
        requesterId: req.user.id,
        category: `${DISPUTE_CATEGORY_PREFIX}${category}`,
        status: 'open',
        priority: category === 'lost' || category === 'damage' ? 'high' : 'normal'
      }
    });
    await tx.auditLog.create({
      data: {
        actorId: req.user.id,
        actorRole: req.user.role,
        action: 'dispute.created',
        entityType: 'dispute',
        entityId: ticket.id,
        afterData: { actorName: req.user.fullName, parcelId: parcel.id, parcelTrackingNumber: parcel.trackingNumber }
      }
    });
    return ticket;
  });
  const enriched = { ...ticket, parcelId: parcel.id, parcelTrackingNumber: parcel.trackingNumber };
  return ok(res, {
    status: 201,
    message: 'Litige ouvert',
    data: { dispute: serializeDispute(enriched, []) }
  });
});

export const commentDispute = handle('disputes.comment', async (req, res) => {
  const ticket = await readableDispute(req);
  if (ticket.status === 'resolved') throw new ConflictError('Ce litige est clôturé');
  const message = typeof req.body?.message === 'string' ? req.body.message.trim() : '';
  if (message.length === 0) {
    throw new ValidationError([{ path: 'body.message', message: 'Message requis' }]);
  }
  await prisma.auditLog.create({
    data: {
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'dispute.comment',
      entityType: 'dispute',
      entityId: ticket.id,
      afterData: { actorName: req.user.fullName, message }
    }
  });
  const dispute = await disputeThread(ticket);
  return ok(res, { message: 'Commentaire ajouté', data: { dispute } });
});

export const createShipmentBatchStopEvent = handle('shipment.batch.events.create', async (req, res) => {
  const batch = await svcGetBatch({ batchId: req.params.batchId, actor: req.user });
  const body = req.body || {};
  const type = typeof body.type === 'string' && BATCH_EVENT_TYPES.has(body.type) ? body.type : 'event';
  const label = typeof body.label === 'string' ? body.label.slice(0, 200) : null;
  const description = typeof body.description === 'string' ? body.description.slice(0, 2000) : null;
  const parcelId = typeof body.parcelId === 'string' ? body.parcelId : null;
  const stopLabel = typeof body.stopLabel === 'string' ? body.stopLabel.slice(0, 200) : null;
  const occurredAt = typeof body.occurredAt === 'string' ? body.occurredAt : new Date().toISOString();

  const entry = await prisma.auditLog.create({
    data: {
      actorId: req.user.id,
      actorRole: req.user.role,
      action: 'stop_event',
      entityType: 'shipment_batch',
      entityId: batch.id,
      afterData: { type, label, description, parcelId, stopLabel, occurredAt }
    }
  });
  return ok(res, {
    status: 201,
    message: 'Événement enregistré',
    data: {
      event: {
        id: entry.id,
        type,
        label,
        description,
        parcelId,
        stopLabel,
        occurredAt
      }
    }
  });
});

// Phase 6 — Optimisation de tournée pour un trajet navette.
// Retourne l'ordre de visite optimal des destinataires des offres acceptées.
// Origine : departureZone de l'annonce → JourneyLive si disponible → première offre (fallback).
// Les coord destinataires viennent de `parcel.arrivalZone` (Zone.latitude/longitude).
export const advertisementOptimizeRoute = handle('advertisements.optimizeRoute', async (req, res) => {
  if (req.user.role === 'driver') await requireMembership(req.user.id, 'driver');
  const ad = await prisma.advertisement.findUnique({
    where: { id: req.params.advertisementId },
    include: { departureZone: { select: { latitude: true, longitude: true } } }
  });
  if (!ad) throw new NotFoundError('Annonce introuvable');
  const isDriver = ad.driverId === req.user.id;
  const isAdmin = req.user.role === 'super_admin';
  if (!isDriver && !isAdmin) throw new ForbiddenError('Annonce non autorisee');

  const offers = await prisma.advertisementOffer.findMany({
    where: { advertisementId: ad.id, status: 'accepted', parcelId: { not: null } },
    include: { parcel: { include: { arrivalZone: { select: { latitude: true, longitude: true } } } } },
    orderBy: { createdAt: 'asc' }
  });

  const stops = [];
  for (const offer of offers) {
    const z = offer.parcel?.arrivalZone;
    if (!z) continue;
    stops.push({
      id: offer.id,
      parcelId: offer.parcelId,
      trackingNumber: offer.parcel.trackingNumber,
      receiverName: offer.parcel.receiverName,
      latitude: Number(z.latitude),
      longitude: Number(z.longitude),
      dropOffStopOrder: offer.dropOffStopOrder
    });
  }

  if (!stops.length) {
    return ok(res, {
      message: 'Aucun colis géolocalisé à ordonner',
      data: { advertisementId: ad.id, ordered: [], distanceKm: 0, improvedBy: 0, iterations: 0 }
    });
  }

  // Détermine l'origine : departure zone → journey live → premier arrêt (fallback).
  let origin = ad.departureZone && Number.isFinite(Number(ad.departureZone.latitude))
    ? { latitude: Number(ad.departureZone.latitude), longitude: Number(ad.departureZone.longitude) }
    : null;
  if (!origin) {
    const live = await prisma.journeyLive.findUnique({
      where: { advertisementId: ad.id },
      select: { latitude: true, longitude: true }
    });
    if (live) origin = { latitude: Number(live.latitude), longitude: Number(live.longitude) };
  }
  if (!origin) origin = { latitude: stops[0].latitude, longitude: stops[0].longitude };

  const config = (req.body && typeof req.body === 'object' && req.body.config && typeof req.body.config === 'object') ? req.body.config : {};
  const result = optimizeTour({ origin, stops, config });
  return ok(res, {
    message: 'Tournée optimisée',
    data: {
      advertisementId: ad.id,
      origin,
      ordered: result.ordered.map((s) => ({
        offerId: s.id,
        parcelId: s.parcelId,
        trackingNumber: s.trackingNumber,
        receiverName: s.receiverName,
        latitude: s.latitude,
        longitude: s.longitude,
        dropOffStopOrder: s.dropOffStopOrder
      })),
      distanceKm: result.distanceKm,
      improvedBy: result.improvedBy,
      iterations: result.iterations
    }
  });
});

// Phase 2 — Correspondances inter-véhicules (handover).
// Les secrets `pickupPin` et `pickupQrToken` ne sont exposés qu'à l'initiateur
// de l'initiation. Ensuite ils ne sont plus accessibles (seul leur hash est persisté).
export const initiateParcelHandover = handle('parcels.handover.initiate', async (req, res) => {
  res.set('Cache-Control', 'private, no-store');
  const { handover, pickupPin, pickupQrToken } = await svcInitiateHandover({
    parcelId: req.params.parcelId,
    actor: req.user,
    body: req.body
  });
  return ok(res, {
    status: 201,
    message: 'Correspondance initiée',
    data: { handover: serializeHandover(handover, { reveal: { pickupPin, pickupQrToken } }) }
  });
});

export const confirmParcelHandover = handle('parcels.handover.confirm', async (req, res) => {
  const handover = await svcConfirmHandover({
    parcelId: req.params.parcelId,
    handoverId: req.params.handoverId,
    actor: req.user,
    body: req.body
  });
  return ok(res, { message: 'Correspondance confirmée', data: { handover: serializeHandover(handover) } });
});

export const cancelParcelHandover = handle('parcels.handover.cancel', async (req, res) => {
  const handover = await svcCancelHandover({
    parcelId: req.params.parcelId,
    handoverId: req.params.handoverId,
    actor: req.user,
    body: req.body
  });
  return ok(res, { message: 'Correspondance annulée', data: { handover: serializeHandover(handover) } });
});

export const listParcelHandovers = handle('parcels.handover.list', async (req, res) => {
  const rows = await svcListHandovers({ parcelId: req.params.parcelId, actor: req.user });
  return ok(res, { message: 'Correspondances', data: { handovers: rows.map((h) => serializeHandover(h)) } });
});

// Phase 1 — Arrêts atteints du trajet navette (évalués par le détecteur GPS).
export const advertisementReachedStops = handle('advertisements.reachedStops', async (req, res) => {
  const advertisement = await prisma.advertisement.findUnique({
    where: { id: req.params.advertisementId },
    select: { id: true, driverId: true, transitLineId: true }
  });
  if (!advertisement) throw new NotFoundError('Annonce introuvable');
  const isDriver = advertisement.driverId === req.user.id;
  const isAdmin = req.user.role === 'super_admin';
  if (!isDriver && !isAdmin) {
    const ownsAccepted = await prisma.advertisementOffer.count({
      where: { advertisementId: advertisement.id, clientId: req.user.id, status: 'accepted' }
    });
    if (!ownsAccepted) throw new ForbiddenError('Annonce non autorisee');
  }
  const events = await prisma.journeyStopEvent.findMany({
    where: { advertisementId: advertisement.id },
    orderBy: { stopOrder: 'asc' }
  });
  return ok(res, {
    message: 'Arrêts atteints',
    data: {
      advertisementId: advertisement.id,
      transitLineId: advertisement.transitLineId,
      reachedStops: events.map((ev) => ({
        stopOrder: ev.stopOrder,
        stopLabel: ev.stopLabel,
        zoneId: ev.zoneId,
        distanceMeters: ev.distanceMeters,
        radiusMeters: ev.radiusMeters,
        reachedAt: ev.reachedAt.toISOString(),
        confirmedBy: ev.confirmedBy
      }))
    }
  });
});

// Phase 2 — Confirmation manuelle par le chauffeur de la prise en charge
// (pickup) ou de la remise (dropoff) d'un colis à son arrêt. Idempotent :
// une (offre, type) renvoie la confirmation existante en 200 au lieu de dupliquer.
function serializeStopConfirmation(row) {
  return {
    id: row.id,
    advertisementId: row.advertisementId,
    offerId: row.offerId,
    driverId: row.driverId,
    stopOrder: row.stopOrder,
    type: row.type,
    latitude: row.latitude != null ? Number(row.latitude) : null,
    longitude: row.longitude != null ? Number(row.longitude) : null,
    note: row.note,
    confirmedAt: row.confirmedAt.toISOString(),
  };
}

export const confirmAdvertisementStop = handle('advertisements.stopConfirm', async (req, res) => {
  const { advertisementId, offerId } = req.params;
  const type = req.body?.type;
  if (type !== 'pickup' && type !== 'dropoff') {
    throw new ValidationError([{ path: 'type', message: "Attendu 'pickup' ou 'dropoff'" }]);
  }

  const advertisement = await prisma.advertisement.findUnique({
    where: { id: advertisementId },
    select: { id: true, driverId: true },
  });
  if (!advertisement) throw new NotFoundError('Annonce introuvable');
  if (advertisement.driverId !== req.user.id) {
    throw new ForbiddenError('Seul le chauffeur du trajet peut confirmer un arrêt');
  }

  const offer = await prisma.advertisementOffer.findFirst({
    where: { id: offerId, advertisementId, status: 'accepted' },
    select: { id: true, boardingStopOrder: true, dropOffStopOrder: true },
  });
  if (!offer) throw new NotFoundError('Offre introuvable pour cette annonce');

  const expectedStopOrder = type === 'pickup' ? offer.boardingStopOrder : offer.dropOffStopOrder;
  if (expectedStopOrder == null) {
    throw new ValidationError([
      { path: 'type', message: `Aucun arrêt ${type === 'pickup' ? "d'embarquement" : 'de descente'} défini sur cette offre` },
    ]);
  }

  let latitude = null;
  let longitude = null;
  if (req.body?.latitude != null || req.body?.longitude != null) {
    latitude = coordinate(req.body.latitude, 'latitude', -90, 90);
    longitude = coordinate(req.body.longitude, 'longitude', -180, 180);
  }
  let note = null;
  if (req.body?.note != null) {
    if (typeof req.body.note !== 'string' || req.body.note.trim().length === 0 || req.body.note.length > 500) {
      throw new ValidationError([{ path: 'note', message: 'Note 1-500 caractères' }]);
    }
    note = req.body.note.trim();
  }

  // Idempotence applicative : si la confirmation existe déjà, on retourne la
  // ressource existante (200) plutôt que de violer la contrainte unique.
  const existing = await prisma.shuttleStopConfirmation.findUnique({
    where: { offerId_type: { offerId, type } },
  });
  if (existing) {
    return ok(res, {
      message: 'Confirmation déjà enregistrée',
      data: { confirmation: serializeStopConfirmation(existing), created: false },
    });
  }

  const created = await prisma.shuttleStopConfirmation.create({
    data: {
      advertisementId,
      offerId,
      driverId: req.user.id,
      stopOrder: expectedStopOrder,
      type,
      latitude,
      longitude,
      note,
    },
  });
  return ok(res, {
    status: 201,
    message: 'Arrêt confirmé',
    data: { confirmation: serializeStopConfirmation(created), created: true },
  });
});

// Liste les confirmations d'arrêt d'un trajet. Permissions miroir du manifeste :
// chauffeur du trajet, super_admin, ou client ayant une offre acceptée.
export const listAdvertisementStopConfirmations = handle('advertisements.stopConfirmations', async (req, res) => {
  const advertisement = await prisma.advertisement.findUnique({
    where: { id: req.params.advertisementId },
    select: { id: true, driverId: true },
  });
  if (!advertisement) throw new NotFoundError('Annonce introuvable');

  const isDriver = advertisement.driverId === req.user.id;
  const isAdmin = req.user.role === 'super_admin';
  if (!isDriver && !isAdmin) {
    const ownsAccepted = await prisma.advertisementOffer.count({
      where: { advertisementId: advertisement.id, clientId: req.user.id, status: 'accepted' },
    });
    if (!ownsAccepted) throw new ForbiddenError('Annonce non autorisée');
  }

  const rows = await prisma.shuttleStopConfirmation.findMany({
    where: { advertisementId: advertisement.id },
    orderBy: [{ stopOrder: 'asc' }, { confirmedAt: 'asc' }],
  });
  return ok(res, {
    message: 'Confirmations d\'arrêt',
    data: {
      advertisementId: advertisement.id,
      confirmations: rows.map(serializeStopConfirmation),
    },
  });
});

// Phase 1 — Manifeste de trajet navette : offres acceptées regroupées par arrêt.
// À chaque arrêt, `picked` liste les colis à embarquer, `dropOffs` ceux à remettre.
// Permissions : driver de l'annonce, super_admin, ou clients ayant une offre
// acceptée sur ce trajet (destinataire futur du colis).
export const advertisementManifest = handle('advertisements.manifest', async (req, res) => {
  const advertisement = await prisma.advertisement.findUnique({
    where: { id: req.params.advertisementId },
    include: { transitLine: { include: { stops: { orderBy: { order: 'asc' } } } } }
  });
  if (!advertisement) throw new NotFoundError('Annonce introuvable');

  const isDriver = advertisement.driverId === req.user.id;
  const isAdmin = req.user.role === 'super_admin';
  if (!isDriver && !isAdmin) {
    const ownsAccepted = await prisma.advertisementOffer.count({
      where: { advertisementId: advertisement.id, clientId: req.user.id, status: 'accepted' }
    });
    if (!ownsAccepted) throw new ForbiddenError('Annonce non autorisee');
  }

  const offers = await prisma.advertisementOffer.findMany({
    where: { advertisementId: advertisement.id, status: 'accepted' },
    include: { client: true, parcel: { include: { media: true } }, advertisement: { include: { transitLine: { include: { stops: { orderBy: { order: 'asc' } } } } } } },
    orderBy: { createdAt: 'asc' }
  });

  // Les cars et taxis sans ligne officielle utilisent les zones du départ publié.
  const customStops = advertisement.transitLine ? null : advertisement.metadata?.itinerary?.stops;
  const stops = (advertisement.transitLine?.stops ?? customStops?.map((s, order) => ({ ...s, order, label: s.name })) ?? []).map((stop) => ({
    order: stop.order,
    label: stop.label,
    zoneId: stop.zoneId,
    picked: [],
    dropOffs: []
  }));
  const stopByOrder = new Map(stops.map((s) => [s.order, s]));

  const unassigned = [];
  for (const offer of offers) {
    const serialized = serializeAdvertisementOffer(offer, { viewer: req.user });
    const boarding = customStops ? customStops.findIndex(s => s.zoneId === offer.parcel?.departureZoneId) : offer.boardingStopOrder;
    const dropOff = customStops ? customStops.findIndex(s => s.zoneId === offer.parcel?.arrivalZoneId) : offer.dropOffStopOrder;
    let placed = false;
    if (stopByOrder.has(boarding)) {
      stopByOrder.get(boarding).picked.push(serialized);
      placed = true;
    }
    if (stopByOrder.has(dropOff)) {
      stopByOrder.get(dropOff).dropOffs.push(serialized);
      placed = true;
    }
    if (!placed) unassigned.push(serialized);
  }

  return ok(res, {
    message: 'Manifeste annonce',
    data: {
      advertisementId: advertisement.id,
      transitLineId: advertisement.transitLineId,
      totalOffers: offers.length,
      stops,
      unassigned
    }
  });
});

export const acceptAdvertisementOffer = handle('advertisements.offerAccept', async (req, res) => {
  const result = await prisma.$transaction(async (tx) => {
    // Sérialiser les réservations d’un même départ pour éviter la surcapacité.
    await tx.$queryRaw`SELECT id FROM advertisements WHERE id = ${req.params.advertisementId}::uuid FOR UPDATE`;
    const advertisement = await tx.advertisement.findUnique({
      where: { id: req.params.advertisementId },
      select: { id: true, driverId: true, status: true, metadata: true, availableWeight: true }
    });
    if (!advertisement) throw new NotFoundError('Annonce introuvable');

    if (req.user.role !== 'super_admin' && advertisement.driverId !== req.user.id) {
      throw new ForbiddenError('Vous ne pouvez accepter que les offres de vos propres annonces');
    }

    // Acceptation d'une offre = nouvelle mission pour le chauffeur propriétaire
    // de l'annonce : bloquée tant qu'il possède une dette de commission.
    await assertCanAcceptNewDelivery(tx, advertisement.driverId);

    const currentOffer = await tx.advertisementOffer.findFirst({
      where: {
        id: req.params.offerId,
        advertisementId: advertisement.id
      },
      include: {
        client: true,
        parcel: { include: parcelInclude }
      }
    });
    if (!currentOffer) {
      throw new NotFoundError('Offre introuvable pour cette annonce');
    }
    if (!currentOffer.parcel) {
      throw new ValidationError(
        [{ path: 'offer.parcelId', message: 'Un colis doit etre associe a l\'offre avant son acceptation' }],
        'Offre sans colis'
      );
    }

    const parcel = currentOffer.parcel;
    if (parcel.senderId !== currentOffer.clientId) {
      throw new ForbiddenError('Le colis associe n\'appartient pas au client ayant emis l\'offre');
    }
    if (currentOffer.status === 'rejected') {
      throw new ConflictError('Cette offre a deja ete refusee');
    }
    // Anti self-validation : si le driver (propriétaire de l'annonce) a posé
    // la dernière contre-offre, il doit attendre la réponse du client avant
    // de pouvoir l'accepter. Le NULL historique est traité comme 'client' pour
    // préserver le flow des offres pré-migration (créées par un client).
    const effectiveLastOffer = currentOffer.lastOfferBy ?? 'client';
    if (effectiveLastOffer === 'driver') {
      throw new ConflictError('Votre contre-offre est déjà envoyée : attendez la réponse du client');
    }
    if (advertisement.status !== 'open' && currentOffer.status !== 'accepted') {
      throw new ConflictError('Cette annonce n\'accepte plus de nouvelles offres');
    }
    if (parcel.assignedDriverId && parcel.assignedDriverId !== advertisement.driverId) {
      throw new ConflictError('Ce colis est deja assigne a un autre chauffeur');
    }
    const competingAcceptance = await tx.advertisementOffer.findFirst({
      where: {
        parcelId: parcel.id,
        id: { not: currentOffer.id },
        status: 'accepted'
      },
      select: { id: true }
    });
    if (competingAcceptance) {
      throw new ConflictError('Une autre offre est deja acceptee pour ce colis');
    }

    const alreadyApplied =
      currentOffer.status === 'accepted' &&
      parcel.assignedDriverId === advertisement.driverId &&
      !['pending', 'free'].includes(parcel.status);
    if (alreadyApplied) {
      return { offer: currentOffer, parcel, event: null };
    }

    if (!['pending', 'free'].includes(parcel.status)) {
      throw new ConflictError('Le statut actuel du colis ne permet plus cette acceptation');
    }

    const reservations = advertisement.metadata?.itinerary ? await tx.advertisementOffer.findMany({
      where: { advertisementId: advertisement.id, status: 'accepted' }, include: { parcel: true }
    }) : [];
    const segment = assertSegmentCapacity(advertisement, parcel, reservations);

    const respondedAt = new Date();
    const parcelClaim = await tx.parcel.updateMany({
      where: {
        id: parcel.id,
        senderId: currentOffer.clientId,
        status: { in: ['pending', 'free'] },
        OR: [
          { assignedDriverId: null },
          { assignedDriverId: advertisement.driverId }
        ]
      },
      data: {
        assignedDriverId: advertisement.driverId,
        status: 'confirmed',
        negotiatedPrice: currentOffer.price,
        totalAmount: currentOffer.price,
        isFreeForBidding: false
      }
    });
    if (parcelClaim.count !== 1) {
      throw new ConflictError('Ce colis vient d\'etre assigne ou son statut a change');
    }

    const updatedParcel = await tx.parcel.findUnique({
      where: { id: parcel.id },
      include: parcelInclude
    });

    const event = await tx.parcelEvent.create({
      data: {
        parcelId: parcel.id,
        status: 'confirmed',
        description: segment ? `Trajet réservé : retrait à ${segment.pickup.name}, remise à ${segment.dropoff.name}` : 'Offre de trajet acceptee et chauffeur assigne',
        userId: req.user.id,
        userName: req.user.fullName,
        userRole: req.user.role,
        metadata: {
          advertisementId: advertisement.id,
          offerId: currentOffer.id,
          ...(segment ? { journeySegment: segment, serviceType: advertisement.metadata.itinerary.serviceType, lineNumber: advertisement.metadata.itinerary.lineNumber } : {}),
          negotiatedPrice: Number(currentOffer.price)
        }
      }
    });

    const updatedOffer = await tx.advertisementOffer.update({
      where: { id: currentOffer.id },
      data: {
        status: 'accepted',
        responseMessage: req.body.responseMessage,
        respondedAt
      },
      include: {
        client: true,
        advertisement: true,
        parcel: { include: parcelInclude }
      }
    });

    await tx.advertisementOffer.updateMany({
      where: {
        parcelId: parcel.id,
        id: { not: currentOffer.id },
        status: { in: ['pending', 'countered'] }
      },
      data: {
        status: 'rejected',
        responseMessage: 'Une autre offre a ete acceptee pour ce colis',
        respondedAt
      }
    });

    await audit(tx, req, {
      action: 'advertisement.offer.accept',
      entityType: 'advertisement_offer',
      entityId: updatedOffer.id,
      beforeData: {
        offerStatus: currentOffer.status,
        parcelStatus: parcel.status,
        parcelDriverId: parcel.assignedDriverId
      },
      afterData: {
        offerStatus: 'accepted',
        parcelStatus: 'confirmed',
        parcelDriverId: advertisement.driverId,
        negotiatedPrice: Number(currentOffer.price)
      }
    });

    await notify(tx, {
      userId: updatedOffer.clientId,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'ad_offer_accepted',
      title: 'Offre acceptee',
      body: `Votre offre de ${Number(updatedOffer.price)} FCFA pour le colis ${updatedParcel.trackingNumber} a ete acceptee.`,
      data: {
        advertisementId: updatedOffer.advertisementId,
        offerId: updatedOffer.id,
        parcelId: updatedParcel.id,
        driverId: advertisement.driverId,
        price: Number(updatedOffer.price)
      },
      priority: 'high'
    });

    return { offer: updatedOffer, parcel: updatedParcel, event };
  });

  await notifyBusinessStatus(result.parcel);
  return ok(res, {
    message: 'Offre acceptee et colis assigne au chauffeur',
    data: {
      offer: serializeAdvertisementOffer(result.offer, { viewer: req.user }),
      parcel: serializeParcel(result.parcel),
      event: serializeParcelEvent(result.event)
    }
  });
});

export const rejectAdvertisementOffer = handle('advertisements.offerReject', async (req, res) => {
  const advertisement = await findOwnedAdvertisement(req.user, req.params.advertisementId);

  const offer = await prisma.$transaction(async (tx) => {
    const current = await tx.advertisementOffer.findFirst({
      where: { id: req.params.offerId, advertisementId: advertisement.id },
      include: { advertisement: true, client: true }
    });
    if (!current) throw new NotFoundError('Offre introuvable pour cette annonce');
    if (current.status === 'accepted') {
      throw new ConflictError(
        'Cette offre est deja acceptee : annulez le colis pour revenir en arriere'
      );
    }
    if (current.status === 'rejected') return current;

    const updated = await tx.advertisementOffer.update({
      where: { id: current.id },
      data: { status: 'rejected', responseMessage: req.body.responseMessage, respondedAt: new Date() },
      include: { advertisement: true, client: true }
    });

    await notify(tx, {
      userId: updated.clientId,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'ad_offer_rejected',
      title: 'Offre refusee',
      body: `Votre offre pour l'annonce a ete refusee.`,
      data: { advertisementId: updated.advertisementId, offerId: updated.id }
    });

    await audit(tx, req, {
      action: 'advertisement.offer.reject',
      entityType: 'advertisement_offer',
      entityId: updated.id,
      beforeData: { status: current.status },
      afterData: { status: 'rejected' }
    });

    return updated;
  });
  return ok(res, { message: 'Offre traitee', data: { offer: serializeAdvertisementOffer(offer, { viewer: req.user }) } });
});

// Les prix successifs sont déjà tracés dans le journal d'audit de l'offre :
// il suffit à reconstituer le fil, du premier prix au dernier.
export const advertisementOfferNegotiations = handle('advertisements.offerNegotiations', async (req, res) => {
  const offer = await prisma.advertisementOffer.findFirst({
    where: { id: req.params.offerId, advertisementId: req.params.advertisementId },
    include: { advertisement: { select: { driverId: true } } }
  });
  const driverId = offer?.advertisement.driverId;
  if (!offer || (!isStaff(req.user) && ![offer.clientId, driverId].includes(req.user.id))) {
    throw new NotFoundError('Offre introuvable');
  }
  const steps = await prisma.auditLog.findMany({
    where: { entityType: 'advertisement_offer', entityId: offer.id, action: 'advertisement.offer.negotiate' },
    orderBy: { createdAt: 'asc' }
  });
  const line = (id, userId, price, message, createdAt) => ({
    id, fromUserId: userId, fromUserRole: userId === driverId ? 'driver' : 'client', price: Number(price), message, createdAt
  });
  const last = steps.length - 1;
  return ok(res, { message: 'Négociation', data: { negotiations: [
    line(offer.id, offer.clientId, steps[0]?.beforeData?.price ?? offer.price, offer.message, offer.createdAt),
    ...steps.map((step, i) => line(step.id, step.actorId, step.afterData?.price ?? offer.price,
      i === last ? offer.responseMessage : null, step.createdAt))
  ] } });
});

export const negotiateAdvertisementOffer = handle('advertisements.offerNegotiate', async (req, res) => {
  const price = positiveDecimal(req.body.price, 'price');
  if (price === null || Number(price) <= 0) {
    throw new ValidationError([{ path: 'price', message: 'Prix superieur a zero requis' }]);
  }

  const offer = await prisma.$transaction(async (tx) => {
    // Même verrou que l'acceptation : le prix ne change plus pendant l'accord.
    await tx.$queryRaw`SELECT id FROM advertisements WHERE id = ${req.params.advertisementId}::uuid FOR UPDATE`;
    const current = await tx.advertisementOffer.findFirst({
      where: { id: req.params.offerId, advertisementId: req.params.advertisementId },
      include: { advertisement: { select: { driverId: true, status: true } } }
    });
    if (!current) throw new NotFoundError('Offre introuvable pour cette annonce');

    const isDriver = current.advertisement.driverId === req.user.id;
    const isClient = current.clientId === req.user.id;
    if (!isDriver && !isClient && req.user.role !== 'super_admin') {
      throw new ForbiddenError('Negociation non autorisee');
    }

    if (current.status === 'accepted') {
      throw new ConflictError('Cette offre est deja acceptee : son prix est fige');
    }
    if (current.status === 'rejected') {
      throw new ConflictError('Cette offre a ete refusee : elle ne peut plus etre negociee');
    }
    if (current.advertisement.status !== 'open') {
      throw new ConflictError('Cette annonce n\'est plus ouverte a la negociation');
    }

    // Anti self-counter : celui qui a posé la dernière offre ne peut pas
    // immédiatement en reposer une autre — il doit attendre la réponse de
    // l'autre partie. NULL historique est traité comme 'client' (création).
    const viewerRole = isDriver ? 'driver' : 'client';
    const effectiveLastOffer = current.lastOfferBy ?? 'client';
    if (!isDriver && !isClient && req.user.role === 'super_admin') {
      // Un super_admin peut arbitrer sans restriction métier.
    } else if (effectiveLastOffer === viewerRole) {
      throw new ConflictError('Votre contre-offre est déjà envoyée : attendez la réponse de l\'autre partie');
    }

    const updated = await tx.advertisementOffer.update({
      where: { id: current.id },
      data: {
        price,
        responseMessage: req.body.message,
        status: 'countered',
        lastOfferBy: viewerRole,
        respondedAt: new Date()
      },
      include: { advertisement: true, client: true, parcel: { include: { media: true } } }
    });

    await notify(tx, {
      userId: isDriver ? current.clientId : current.advertisement.driverId,
      senderId: req.user.id,
      senderName: req.user.fullName,
      type: 'ad_offer_countered',
      title: 'Contre-proposition de prix',
      body: `${req.user.fullName} propose ${Number(price)} FCFA.`,
      data: { advertisementId: req.params.advertisementId, offerId: updated.id, price: Number(price) },
      priority: 'high'
    });

    await audit(tx, req, {
      action: 'advertisement.offer.negotiate',
      entityType: 'advertisement_offer',
      entityId: updated.id,
      beforeData: { status: current.status, price: String(current.price) },
      afterData: { status: 'countered', price: String(price) }
    });

    return updated;
  });

  return ok(res, { message: 'Prix negocie', data: { offer: serializeAdvertisementOffer(offer, { viewer: req.user }) } });
});

export const advertisementStats = handle('advertisements.stats', async (req, res) => {
  const where = req.user.role === 'driver' ? { driverId: req.user.id } : {};
  const [total, open, closed] = await Promise.all([
    prisma.advertisement.count({ where }),
    prisma.advertisement.count({ where: { ...where, status: 'open' } }),
    prisma.advertisement.count({ where: { ...where, status: 'closed' } })
  ]);
  return ok(res, { message: 'Stats annonces', data: { stats: { total, open, closed } } });
});

// ============================================================
// VEHICLES - Véhicules
// ============================================================

export const createVehicle = handle('vehicles.create', async (req, res) => {
  const garageId = req.user.role === 'admin' ? req.user.garageId : req.body.garageId;
  const vehicle = await prisma.vehicle.create({
    data: { plateNumber: req.body.plateNumber, model: req.body.model, type: normalizeVehicleType(req.body.type), capacity: Number(req.body.capacity || 0), garageId, driverId: req.body.driverId }
  });
  return ok(res, { status: 201, message: 'Vehicule cree', data: { vehicle } });
});

export const listVehicles = handle('vehicles.list', async (req, res) => {
  const where = req.user.role === 'admin' ? { garageId: req.user.garageId, deletedAt: null } : { deletedAt: null };
  const vehicles = await prisma.vehicle.findMany({ where, include: { garage: true, driver: true }, orderBy: { createdAt: 'desc' } });
  return ok(res, { message: 'Vehicules', data: { vehicles: vehicles.map(v => ({ ...v, driver: serializeUser(v.driver) })) } });
});

export const updateVehicleStatus = handle('vehicles.status', async (req, res) => {
  const vehicle = await prisma.vehicle.update({ where: { id: req.params.vehicleId }, data: { isAvailable: Boolean(req.body.isAvailable) } });
  return ok(res, { message: 'Vehicule mis a jour', data: { vehicle } });
});

export const deleteVehicle = handle('vehicles.delete', async (req, res) => {
  await prisma.vehicle.update({ where: { id: req.params.vehicleId }, data: { deletedAt: new Date() } });
  return ok(res, { message: 'Vehicule supprime' });
});

export const getDriverVehicle = handle('driver.vehicle.get', async (req, res) => {
  const vehicle = await prisma.vehicle.findFirst({
    where: { driverId: req.user.id, deletedAt: null },
    orderBy: { createdAt: 'desc' }
  });
  return ok(res, { message: 'Vehicule du chauffeur', data: { vehicle: vehicle || null } });
});

export const upsertDriverVehicle = handle('driver.vehicle.upsert', async (req, res) => {
  const plateNumber = (req.body.plateNumber || '').trim();
  const model = (req.body.model || '').trim();
  const type = normalizeVehicleType(req.body.type);
  const errors = [];
  if (plateNumber.length < 2) errors.push({ path: 'body.plateNumber', message: "Plaque d'immatriculation requise" });
  if (model.length < 1) errors.push({ path: 'body.model', message: 'Modele requis' });
  if (type.length < 1) errors.push({ path: 'body.type', message: 'Type de vehicule requis' });
  if (errors.length) throw new ValidationError(errors);

  const data = { plateNumber, model, type, capacity: Number(req.body.capacity || 0), garageId: req.user.garageId || null, driverId: req.user.id };
  const existing = await prisma.vehicle.findFirst({ where: { driverId: req.user.id, deletedAt: null } });

  try {
    const vehicle = existing
      ? await prisma.vehicle.update({ where: { id: existing.id }, data })
      : await prisma.vehicle.create({ data });
    return ok(res, { status: existing ? 200 : 201, message: 'Vehicule enregistre', data: { vehicle } });
  } catch (error) {
    if (error && error.code === 'P2002') {
      throw new ConflictError('Cette plaque est deja enregistree');
    }
    throw error;
  }
});

// ============================================================
// GARAGE - Zone
// ============================================================

export const garageDrivers = handle('garage.drivers', async (req, res) => {
  const drivers = await prisma.user.findMany({ where: { role: 'driver', garageId: garageOf(req.user), deletedAt: null, status: 'active' }, include: driverInclude });
  return ok(res, { message: 'Chauffeurs zone', data: { drivers: drivers.map(serializeUser) } });
});

export const garageStats = handle('garage.stats', async (req, res) => {
  const garageId = garageOf(req.user);
  const baseWhere = { OR: [{ departureGarageId: garageId }, { arrivalGarageId: garageId }], deletedAt: null };
  const [totalParcels, activeParcels, deliveredToday, activeDrivers, revenue, grouped] = await Promise.all([
    prisma.parcel.count({ where: baseWhere }),
    prisma.parcel.count({ where: { ...baseWhere, status: { in: ACTIVE_PARCEL_STATUSES } } }),
    prisma.parcel.count({ where: { ...baseWhere, status: 'delivered', deliveryDate: { gte: new Date(new Date().toDateString()) } } }),
    prisma.user.count({ where: { garageId, role: 'driver', status: 'active', deletedAt: null, driverStatus: 'available' } }),
    prisma.payment.aggregate({ where: { parcel: baseWhere, status: 'completed' }, _sum: { amount: true } }),
    prisma.parcel.groupBy({ by: ['status'], where: baseWhere, _count: { status: true } })
  ]);
  const parcelsByStatus = Object.fromEntries(grouped.map((row) => [row.status, row._count.status]));
  return ok(res, { message: 'Stats zone', data: { stats: { garageId, totalParcels, activeParcels, deliveredToday, activeDrivers, revenue: revenue._sum.amount?.toString() || '0', parcelsByStatus } } });
});

// ============================================================
// RAPPORTS - Agregation par periode
// ============================================================

function isoDate(date) {
  return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}

function dayRange(value) {
  const parsed = value ? new Date(value) : new Date();
  const day = Number.isNaN(parsed.getTime()) ? new Date() : parsed;
  const from = new Date(day.getFullYear(), day.getMonth(), day.getDate());
  const to = new Date(from);
  to.setDate(to.getDate() + 1);
  return { from, to, bucket: 'hour', date: isoDate(from) };
}

function monthRange(yearValue, monthValue) {
  const now = new Date();
  const year = Number(yearValue) || now.getFullYear();
  const month = Number(monthValue) || now.getMonth() + 1;
  const from = new Date(year, month - 1, 1);
  const to = new Date(year, month, 1);
  return { from, to, bucket: 'day', year, month };
}

function bucketKey(date, bucket) {
  const value = new Date(date);
  if (bucket === 'hour') return String(value.getHours()).padStart(2, '0');
  return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`;
}

function emptySeries(from, to, bucket) {
  const keys = [];
  if (bucket === 'hour') {
    for (let hour = 0; hour < 24; hour += 1) keys.push(String(hour).padStart(2, '0'));
  } else {
    const cursor = new Date(from);
    while (cursor < to) {
      keys.push(bucketKey(cursor, 'day'));
      cursor.setDate(cursor.getDate() + 1);
    }
  }
  return keys.map((key) => ({ key, created: 0, delivered: 0, revenue: 0 }));
}

async function buildPeriodReport({ scope, from, to, bucket }) {
  const createdWhere = { ...scope, deletedAt: null, createdAt: { gte: from, lt: to } };
  const deliveredWhere = { ...scope, deletedAt: null, status: 'delivered', deliveryDate: { gte: from, lt: to } };

  const [created, delivered, cancelled, grouped, payments, topDrivers] = await Promise.all([
    prisma.parcel.findMany({ where: createdWhere, select: { createdAt: true } }),
    prisma.parcel.findMany({
      where: deliveredWhere,
      select: { deliveryDate: true, totalAmount: true, price: true, assignedDriverId: true }
    }),
    prisma.parcel.count({ where: { ...scope, deletedAt: null, status: 'cancelled', updatedAt: { gte: from, lt: to } } }),
    prisma.parcel.groupBy({ by: ['status'], where: createdWhere, _count: { status: true } }),
    prisma.payment.aggregate({
      where: {
        ...(Object.keys(scope).length ? { parcel: scope } : {}),
        status: 'completed',
        createdAt: { gte: from, lt: to }
      },
      _sum: { amount: true }
    }),
    prisma.parcel.groupBy({
      by: ['assignedDriverId'],
      where: { ...deliveredWhere, assignedDriverId: { not: null } },
      _count: { assignedDriverId: true },
      orderBy: { _count: { assignedDriverId: 'desc' } },
      take: 5
    })
  ]);

  const series = emptySeries(from, to, bucket);
  const index = new Map(series.map((point) => [point.key, point]));

  for (const parcel of created) {
    const point = index.get(bucketKey(parcel.createdAt, bucket));
    if (point) point.created += 1;
  }
  for (const parcel of delivered) {
    const point = index.get(bucketKey(parcel.deliveryDate, bucket));
    if (!point) continue;
    point.delivered += 1;
    point.revenue += Number(parcel.totalAmount ?? parcel.price ?? 0);
  }

  const driverNames = topDrivers.length
    ? await prisma.user.findMany({
        where: { id: { in: topDrivers.map((row) => row.assignedDriverId) } },
        select: { id: true, fullName: true }
      })
    : [];
  const nameById = new Map(driverNames.map((driver) => [driver.id, driver.fullName]));

  const totalCreated = created.length;
  const totalDelivered = delivered.length;

  return {
    from: from.toISOString(),
    to: to.toISOString(),
    bucket,
    totals: {
      created: totalCreated,
      delivered: totalDelivered,
      cancelled,
      deliveryRate: totalCreated ? Math.round((totalDelivered / totalCreated) * 100) : 0,
      revenue: Number(payments._sum.amount || 0),
      deliveredAmount: delivered.reduce((sum, parcel) => sum + Number(parcel.totalAmount ?? parcel.price ?? 0), 0)
    },
    parcelsByStatus: Object.fromEntries(grouped.map((row) => [row.status, row._count.status])),
    series,
    topDrivers: topDrivers.map((row) => ({
      driverId: row.assignedDriverId,
      fullName: nameById.get(row.assignedDriverId) ?? null,
      delivered: row._count.assignedDriverId
    }))
  };
}

// ============================================================
// STATS - Statistiques globales
// ============================================================

async function globalStats() {
  const now = new Date();
  const startOfDay = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
  const [totalUsers, totalDrivers, totalClients, totalGarages, totalZones, totalVehicles,
    grouped, parcelsDeliveredToday, availableDrivers, totalRevenue, monthly] =
    await Promise.all([
      prisma.user.count({ where: { status: { not: 'deleted' } } }),
      prisma.user.count({ where: { role: 'driver', status: 'active' } }),
      prisma.user.count({ where: { role: 'client', status: 'active' } }),
      prisma.garage.count({ where: { deletedAt: null } }),
      prisma.zone.count(),
      prisma.vehicle.count({ where: { deletedAt: null } }),
      prisma.parcel.groupBy({ by: ['status'], where: { deletedAt: null }, _count: { status: true } }),
      prisma.parcel.count({ where: { deletedAt: null, status: 'delivered', deliveryDate: { gte: startOfDay } } }),
      prisma.user.count({ where: { role: 'driver', driverStatus: 'available', status: 'active', deletedAt: null } }),
      prisma.payment.aggregate({ where: { status: 'completed' }, _sum: { amount: true } }),
      monthlyActivity(prisma, now)
    ]);
  const parcelsByStatus = Object.fromEntries(grouped.map(row => [row.status, row._count.status]));
  return {
    totalUsers,
    totalDrivers,
    totalClients,
    totalGarages,
    totalZones,
    totalVehicles,
    totalParcels: grouped.reduce((total, row) => total + row._count.status, 0),
    parcelsByStatus,
    parcelsInTransit: parcelsByStatus.in_transit ?? 0,
    parcelsDeliveredToday,
    parcelsPending: parcelsByStatus.pending ?? 0,
    availableDrivers,
    totalRevenue: Number(totalRevenue._sum.amount || 0),
    monthly,
    revenueThisMonth: monthly.at(-1).amount,
    revenueLastMonth: monthly.at(-2).amount,
    parcelsByRegion: {},
    dailyStats: [],
    garagePerformance: []
  };
}

export const superAdminStats = handle('super.stats', async (_req, res) => {
  return ok(res, { message: 'Stats globales', data: { stats: await globalStats() } });
});

// ============================================================
// STATS - Statistiques globales
// ============================================================

// ... (le reste du code)

export const driverStats = handle('driver.stats', async (req, res) => {
  // ✅ On utilise req.user.id directement, pas besoin de driverId
  const driverId = req.user.id;

  const [assignedParcels, activeParcels, completedDeliveries, score, pendingBids, openAdvertisements, wallet, debtLimit] = await Promise.all([
    prisma.parcel.count({ where: { assignedDriverId: driverId } }),
    prisma.parcel.count({ where: { assignedDriverId: driverId, status: { in: ACTIVE_PARCEL_STATUSES } } }),
    prisma.parcel.count({ where: { assignedDriverId: driverId, status: 'delivered' } }),
    prisma.score.findUnique({ where: { userId: driverId } }),
    prisma.bid.count({ where: { driverId: driverId, status: 'pending' } }),
    prisma.advertisement.count({ where: { driverId: driverId, status: 'open' } }),
    prisma.wallet.findUnique({ where: { userId: driverId } }),
    getDebtLimit(prisma)
  ]);

  // Récupérer le véhicule du chauffeur
  const vehicle = await prisma.vehicle.findFirst({
    where: { driverId: driverId, deletedAt: null },
    orderBy: { createdAt: 'desc' }
  });

  // Récupérer les offres reçues (propositions directes)
  const proposals = await prisma.parcel.count({
    where: {
      proposedDriverId: driverId,
      proposalStatus: { in: ['pending', 'countered'] },
      deletedAt: null
    }
  });

  return ok(res, {
    message: 'Stats chauffeur',
    data: {
      stats: {
        assignedParcels,
        activeParcels,
        completedDeliveries,
        rating: Number(req.user.rating || 0),
        scoreBalance: score?.points || 0,
        commissionDebt: number(wallet?.commissionDebt),
        debtLimit,
        canAcceptNewDeliveries: canAcceptNewDeliveries(wallet?.commissionDebt, debtLimit),
        pendingBids,
        openAdvertisements,
        proposals,
        vehicle: vehicle ? {
          id: vehicle.id,
          plateNumber: vehicle.plateNumber,
          model: vehicle.model,
          type: vehicle.type,
          capacity: vehicle.capacity
        } : null
      }
    }
  });
});

// ============================================================
// REPORTS - Rapports
// ============================================================

export const garageDailyReport = handle('garage.reportDaily', async (req, res) => {
  const range = dayRange(req.query.date);
  const report = await buildPeriodReport({ scope: staffScope(req.user), ...range });
  return ok(res, { message: 'Rapport journalier', data: { report: { date: range.date, ...report } } });
});

export const garageMonthlyReport = handle('garage.reportMonthly', async (req, res) => {
  const range = monthRange(req.query.year, req.query.month);
  const report = await buildPeriodReport({ scope: staffScope(req.user), ...range });
  return ok(res, {
    message: 'Rapport mensuel',
    data: { report: { year: range.year, month: range.month, ...report } }
  });
});

export const garageExport = handle('garage.export', async (req, res) => {
  const parcels = await prisma.parcel.findMany({ where: { ...staffScope(req.user), deletedAt: null }, include: parcelInclude });
  return ok(res, { message: 'Export zone', data: { data: parcels.map(serializeParcel) } });
});

export const superAdminDailyReport = handle('super.reportDaily', async (req, res) => {
  const range = dayRange(req.query.date);
  const report = await buildPeriodReport({ scope: {}, ...range });
  return ok(res, { message: 'Rapport journalier', data: { report: { date: range.date, ...report } } });
});

export const superAdminMonthlyReport = handle('super.reportMonthly', async (req, res) => {
  const range = monthRange(req.query.year, req.query.month);
  const report = await buildPeriodReport({ scope: {}, ...range });
  return ok(res, {
    message: 'Rapport mensuel',
    data: { report: { year: range.year, month: range.month, ...report } }
  });
});

export const superAdminExport = handle('super.export', async (req, res) => {
  const type = req.query.type || 'parcels';
  const data = type === 'users'
    ? (await prisma.user.findMany({ include: { garage: true } })).map(serializeUser)
    : (await prisma.parcel.findMany({ include: parcelInclude })).map(serializeParcel);
  return ok(res, { message: 'Export', data: { data } });
});

// ============================================================
// SUPER ADMIN - Utilisateurs
// ============================================================

export const superAdminUsers = handle('super.users', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = {
    ...cleanUndefined({ role: req.query.role, status: req.query.status }),
    ...userSearchWhere(req.query.search ?? req.query.q)
  };
  const [total, users] = await Promise.all([
    prisma.user.count({ where }),
    prisma.user.findMany({ where, include: { ...driverInclude, score: true }, orderBy: { createdAt: 'desc' }, skip, take: limit })
  ]);
  return ok(res, { message: 'Utilisateurs', data: { users: users.map(serializeUser) }, meta: paginationMeta({ page, limit, total }) });
});

export const superAdminCreateUser = handle('super.userCreate', async (req, res) => {
  const role = req.body.role;
  // Whitelist stricte des rôles attribuables, alignée sur superAdminUpdateUserRole.
  if (!ASSIGNABLE_ROLES.includes(role)) {
    throw new ValidationError([{ path: 'body.role', message: 'Role inconnu' }]);
  }
  // Seul un super admin crée des comptes staff ; un support ne peut créer que
  // des comptes publics (client/driver), jamais un admin/super_admin/support.
  const isStaffRole = !['client', 'driver'].includes(role);
  if (isStaffRole && req.user.role !== 'super_admin') {
    throw new ForbiddenError('Seul un super admin peut créer un compte avec ce rôle');
  }

  await validateGarageLink(prisma, req.body.garageId);
  const pinHash = req.body.pin ? await bcrypt.hash(req.body.pin, 12) : null;
  const passwordHash = req.body.password ? await bcrypt.hash(req.body.password, 12) : null;
  const user = await prisma.$transaction(async (tx) => {
    const created = await tx.user.create({
      data: {
        email: req.body.email,
        phone: req.body.phone,
        fullName: req.body.fullName,
        passwordHash,
        pinHash,
        role,
        status: req.body.status || 'active',
        garageId: req.body.garageId,
        city: req.body.city,
        region: req.body.region,
        address: req.body.address,
        isProfileComplete: true
      },
      include: driverInclude
    });
    await tx.score.create({ data: { userId: created.id } });
    if (created.role === 'driver') {
      await syncDriverVehicle(tx, created, req.body);
    }
    await audit(tx, req, { action: 'user.create', entityType: 'user', entityId: created.id, afterData: { role: created.role } });
    return created;
  });

  const created = await prisma.user.findUnique({ where: { id: user.id }, include: driverInclude });
  return ok(res, { status: 201, message: 'Utilisateur cree', data: { user: serializeUser(created) } });
});

export const superAdminUserDetail = handle('super.userDetail', async (req, res) => {
  const user = await prisma.user.findUnique({ where: { id: req.params.userId }, include: { ...driverInclude, score: true } });
  if (!user) throw new NotFoundError('Utilisateur introuvable');
  const stats = {
    parcels: await prisma.parcel.count({ where: { OR: [{ senderId: user.id }, { assignedDriverId: user.id }] } }),
    payments: await prisma.payment.count({ where: { userId: user.id } })
  };
  return ok(res, { message: 'Detail utilisateur', data: { user: { ...serializeUser(user), score: user.score, garage: serializeGarage(user.garage), stats } } });
});

// Le support général gère les comptes publics. Le filtre de rôle fait
// partie de l'écriture pour résister à une promotion concurrente du compte.
async function managedUserWhere(req, changeStatus = false) {
  const id = req.params.userId;
  const target = await prisma.user.findFirst({ where: { id, deletedAt: null }, select: { role: true, status: true } });
  if (!target || target.status === 'deleted') throw new NotFoundError('Compte introuvable.');
  if (req.user.role !== 'super_admin' && !['driver', 'client'].includes(target.role)) throw new ForbiddenError();
  if (changeStatus && (req.user.id === id || target.role === 'super_admin')) throw new ForbiddenError();
  return { id, role: target.role, deletedAt: null };
}

export const superAdminUpdateUser = handle('super.userUpdate', async (req, res) => {
  const allowed = ['fullName', 'email', 'phone', 'garageId', 'city', 'region', 'address', 'driverStatus'];
  const where = await managedUserWhere(req);
  await validateGarageLink(prisma, req.body.garageId);
  const user = await prisma.user.update({
    where,
    data: cleanUndefined(Object.fromEntries(allowed.map((key) => [key, req.body[key]]))),
    include: driverInclude
  });

  if (user.role === 'driver') {
    await syncDriverVehicle(prisma, user, req.body);
  }

  const updated = await prisma.user.findUnique({ where: { id: user.id }, include: driverInclude });
  return ok(res, { message: 'Utilisateur mis a jour', data: { user: serializeUser(updated) } });
});

const ASSIGNABLE_ROLES = [
  'client',
  'driver',
  'admin',
  'super_admin',
  'support',
  'support_technique',
  'support_commercial',
  // SCP-060 — opérateur de transport collectif.
  'shuttle_operator'
];

export const superAdminUpdateUserRole = handle('super.userRole', async (req, res) => {
  const role = req.body.role;
  if (!ASSIGNABLE_ROLES.includes(role)) {
    throw new ValidationError([{ path: 'body.role', message: 'Role inconnu' }]);
  }
  if (req.params.userId === req.user.id && role !== req.user.role) {
    throw new ForbiddenError('Impossible de modifier son propre role');
  }

  const existing = await prisma.user.findUnique({ where: { id: req.params.userId } });
  if (!existing || existing.status === 'deleted') throw new NotFoundError('Utilisateur introuvable');

  const user = await prisma.$transaction(async (tx) => {
    const updated = await tx.user.update({
      where: { id: existing.id },
      data: { role },
      include: { garage: true }
    });

    await audit(tx, req, {
      action: 'user.role.update',
      entityType: 'user',
      entityId: updated.id,
      beforeData: { role: existing.role },
      afterData: { role: updated.role }
    });

    return updated;
  });

  return ok(res, { message: 'Role mis a jour', data: { user: serializeUser(user) } });
});

export const superAdminUpdateUserStatus = handle('super.userStatus', async (req, res) => {
  if (!['active', 'suspended'].includes(req.body.status)) throw new ValidationError([], 'Statut invalide.');
  const user = await prisma.user.update({ where: await managedUserWhere(req, true), data: { status: req.body.status }, include: { garage: true } });
  return ok(res, { message: 'Statut mis a jour', data: { user: serializeUser(user) } });
});

export const superAdminDeleteUser = handle('super.userDelete', async (req, res) => {
  const user = await prisma.user.update({ where: await managedUserWhere(req, true), data: { status: 'deleted', deletedAt: new Date() }, include: { garage: true } });
  return ok(res, { message: 'Utilisateur supprime', data: { user: serializeUser(user) } });
});

export const superAdminResetUserPin = handle('super.userResetPin', async (req, res) => {
  const { userId } = req.params;
  const where = await managedUserWhere(req);

  const user = await prisma.user.findUnique({ where: { id: userId } });
  if (!user || user.status === 'deleted') throw new NotFoundError('Utilisateur introuvable');

  const pin = String(randomInt(100000, 1000000));
  const pinHash = await bcrypt.hash(pin, 12);

  await prisma.$transaction(async (tx) => {
    await tx.user.update({ where, data: { pinHash } });

    await tx.notification.create({
      data: {
        userId,
        type: 'pin_reset',
        title: 'Code PIN reinitialise',
        body: 'Votre code PIN a ete reinitialise par un administrateur. Utilisez le nouveau code qui vous a ete communique pour vous connecter.',
        data: { resetBy: req.user.id },
        priority: 'high'
      }
    });

    await audit(tx, req, {
      action: 'user.resetPin',
      entityType: 'user',
      entityId: userId,
      afterData: { resetBy: req.user.id }
    });
  });

  if (isBrevoConfigured()) {
    if (user.phone) {
      sendNotificationSms({
        phone: user.phone,
        message: `[PRO COLIS] Votre code PIN a ete reinitialise. Nouveau code : ${pin}. Ne le partagez avec personne.`,
        tag: 'pin_reset'
      }).catch(() => { });
    }
    if (user.email) {
      sendNotificationEmail({
        email: user.email,
        subject: '[PRO COLIS] Votre code PIN a ete reinitialise',
        message: `Votre code PIN a ete reinitialise par un administrateur. Nouveau code : ${pin}. Ne le partagez avec personne.`
      }).catch(() => { });
    }
  }

  return ok(res, { message: 'PIN reinitialise', data: { pin, newPin: pin } });
});

// ============================================================
// SUPER ADMIN - Garages
// ============================================================

export const superAdminGarages = handle('super.garages', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const where = cleanUndefined({ city: req.query.city, deletedAt: null });
  const [total, garages] = await Promise.all([
    prisma.garage.count({ where }),
    prisma.garage.findMany({ where, orderBy: { createdAt: 'desc' }, skip, take: limit })
  ]);
  return ok(res, { message: 'Zones', data: { garages: garages.map(serializeGarage) }, meta: paginationMeta({ page, limit, total }) });
});

export const superAdminCreateGarage = handle('super.garageCreate', async (req, res) => {
  const garage = await prisma.garage.create({
    data: {
      name: req.body.name,
      city: req.body.city,
      region: req.body.region,
      address: req.body.address,
      phone: req.body.phone,
      latitude: decimal(req.body.latitude),
      longitude: decimal(req.body.longitude),
      isActive: req.body.isActive ?? true
    }
  });
  return ok(res, { status: 201, message: 'Zone creee', data: { garage: serializeGarage(garage) } });
});

export const superAdminGarageDetail = handle('super.garageDetail', async (req, res) => {
  const garage = await prisma.garage.findUnique({
    where: { id: req.params.garageId },
    include: { users: true, vehicles: true }
  });
  if (!garage) throw new NotFoundError('Zone introuvable');
  return ok(res, { message: 'Detail zone', data: { garage: { ...serializeGarage(garage), drivers: garage.users.filter((user) => user.role === 'driver').map(serializeUser), vehicles: garage.vehicles, stats: { drivers: garage.users.length, vehicles: garage.vehicles.length } } } });
});

export const superAdminUpdateGarage = handle('super.garageUpdate', async (req, res) => {
  const garage = await prisma.garage.update({
    where: { id: req.params.garageId },
    data: cleanUndefined({
      name: req.body.name,
      city: req.body.city,
      region: req.body.region,
      address: req.body.address,
      phone: req.body.phone,
      latitude: decimal(req.body.latitude),
      longitude: decimal(req.body.longitude),
      isActive: req.body.isActive
    })
  });
  return ok(res, { message: 'Zone mise a jour', data: { garage: serializeGarage(garage) } });
});

export const superAdminDeleteGarage = handle('super.garageDelete', async (req, res) => {
  const garage = await prisma.garage.update({ where: { id: req.params.garageId }, data: { deletedAt: new Date(), isActive: false } });
  return ok(res, { message: 'Zone supprimee', data: { garage: serializeGarage(garage) } });
});

// ============================================================
// SUPER ADMIN - Parcels
// ============================================================

// Même circuit de modification, de verrouillage et d'audit que le garage.
export const superAdminUpdateParcel = updateParcel;

// ============================================================
// AUDIT LOGS - Journaux d'audit
// ============================================================

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function auditUuidFilter(value, path) {
  if (value === undefined || value === '') return undefined;
  if (!UUID_PATTERN.test(String(value))) {
    throw new ValidationError([{ path, message: 'Identifiant invalide' }], 'Filtre d audit invalide');
  }
  return String(value);
}

function auditDateFilter(from, to) {
  // Une date de fin sans heure designe toute la journee UTC, pas minuit.
  const dateOnlyEnd = typeof to === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(to);
  const range = cleanUndefined({
    gte: from ? new Date(from) : undefined,
    lte: to ? new Date(dateOnlyEnd ? `${to}T23:59:59.999Z` : to) : undefined
  });
  if (Object.values(range).some((date) => Number.isNaN(date.getTime()))) {
    throw new ValidationError([{ path: 'query.from', message: 'Date ISO invalide' }], 'Filtre d audit invalide');
  }
  if (range.gte && range.lte && range.gte > range.lte) {
    throw new ValidationError([{ path: 'query.from', message: 'La date de debut doit preceder la date de fin' }], 'Filtre d audit invalide');
  }
  return Object.keys(range).length ? range : undefined;
}

export const auditLogs = handle('super.auditLogs', async (req, res) => {
  const { page, limit, skip } = getPagination(req.query);
  const search = String(req.query.search || '').trim();

  const where = cleanUndefined({
    actorId: auditUuidFilter(req.query.actorId, 'query.actorId'),
    actorRole: req.query.actorRole || undefined,
    action: req.query.action || undefined,
    entityType: req.query.entityType || undefined,
    entityId: auditUuidFilter(req.query.entityId, 'query.entityId'),
    // Accepter les noms documentes et ceux deja utilises par le web/mobile.
    createdAt: auditDateFilter(req.query.from || req.query.dateFrom, req.query.to || req.query.dateTo),
    OR: search
      ? [
        { action: { contains: search, mode: 'insensitive' } },
        { entityType: { contains: search, mode: 'insensitive' } },
        { actor: { is: { fullName: { contains: search, mode: 'insensitive' } } } },
        { requestId: { contains: search, mode: 'insensitive' } },
        ...(UUID_PATTERN.test(search) ? [{ entityId: search }, { actorId: search }] : [])
      ]
      : undefined
  });

  const [total, auditLogsRows] = await Promise.all([
    prisma.auditLog.count({ where }),
    prisma.auditLog.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      skip,
      take: limit,
      include: { actor: { select: { id: true, fullName: true, phone: true, role: true } } }
    })
  ]);

  const detailed = req.user.role === 'super_admin';

  return ok(res, {
    message: 'Audit logs',
    data: { auditLogs: auditLogsRows.map((row) => serializeAuditLog(row, { detailed })) },
    meta: paginationMeta({ page, limit, total })
  });
});

// ============================================================
// SYSTEM CONFIG - Configuration système
// ============================================================

export const getSystemConfig = handle('super.configGet', async (_req, res) => {
  const rows = await prisma.systemConfig.findMany();

  // Whitelist de sortie : aucune clé sensible (PayDunya, Brevo, secrets) ne
  // transite par cette réponse. Les clés sont filtrées par préfixe/nom et par
  // indice (secret/token/key/password) pour ne jamais réintroduire un credential.
  const sensitivePatterns = [/^paydunya\./, /^brevo$/];
  const sensitiveHints = /(secret|token|password|apikey|api_key|private_key|master_key)/i;

  const config = {};
  for (const row of rows) {
    if (sensitivePatterns.some((p) => p.test(row.key))) continue;
    if (sensitiveHints.test(row.key) || /^(site|social|business)\./.test(row.key)) continue;
    config[row.key] = row.value;
  }

  // Statuts non sensibles uniquement (configured true/false), jamais les secrets.
  const dbValue = (key) => rows.find((r) => r.key === key)?.value;
  config.paydunya = {
    configured: Boolean(
      (dbValue('paydunya.masterKey') || env.PAYDUNYA_MASTER_KEY) &&
      (dbValue('paydunya.privateKey') || env.PAYDUNYA_PRIVATE_KEY) &&
      (dbValue('paydunya.token') || env.PAYDUNYA_TOKEN)
    )
  };
  config.brevo = { configured: isBrevoConfigured() };

  return ok(res, { message: 'Configuration', data: { config } });
});

export const getPublicBroadcasts = handle('config.broadcasts', async (_req, res) => {
  const row = await prisma.systemConfig.findUnique({ where: { key: 'broadcasts' } });
  const broadcasts = Array.isArray(row?.value) ? row.value : [];
  return ok(res, { message: 'Annonces', data: { broadcasts } });
});

// Configuration publique consommée par le mobile (client et chauffeur).
// Ne contient aucune valeur sensible (clés PayDunya, secrets…) : uniquement
// les paramètres métier nécessaires à l'affichage et aux calculs côté app.
async function readPublicConfig() {
  const keys = [
    ...SITE_KEYS,
    'score.deliveryCompleted',
    'score.signupBonus',
    'score.cfaPerPoint',
    'score.commitmentFee',
    'score.packs',
    'withdrawal.minAmount',
    'withdrawal.maxAmount',
    'withdrawal.maxPerDay',
    'commission.insufficient_rule',
    'commission.debtLimit',
    'support.phone',
    'support.email',
    'support.technicalEmail',
    'support.technicalPhone',
    'support.responseTime',
    'support.availability',
    'help.topics',
    'help.faqs',
    'help.guides',
    'cancellation.reasons',
    // Identité légale affichée dans les pages « Mentions légales »,
    // « Confidentialité » et « CGU ». Vide tant que l'administrateur ne l'a pas
    // renseignée : les clients affichent alors un libellé « à compléter ».
    'legal.companyName',
    'legal.address',
    'legal.registrationNumber',
    'legal.cdpAuthorization',
    'legal.privacyEmail',
    'legal.publisherName',
    'legal.hostName',
    'legal.directorName',
    'legal.directorEmail',
    'legal.technicalDirectorName',
    'legal.technicalDirectorEmail',
    // Phase 1 externalisation : règles métier critiques déplacées hors `.env`.
    'auth.otpExpiryMinutes',
    'auth.otpMaxAttempts',
    'international.maxWeightKg',
    'international.countryPairs',
    'international.requiredDocuments',
    'international.customsSurchargeXof',
    'international.exchangeRates',
    'currency.default',
    'currency.supported'
  ];

  const [rows, commissionConfigs, timings, limits, paydunyaCfg, brandingCfg] = await Promise.all([
    prisma.systemConfig.findMany({ where: { key: { in: keys } } }),
    prisma.commissionConfig.findMany({ where: { isActive: true } }),
    readTimingsConfig(),
    readLimitsConfig(),
    loadPaydunyaConfig(),
    // Phase 6 : branding (nom, couleurs, logo) + notifications fallback.
    // Lu via son propre cache 60 s pour ne pas pénaliser `/public/config`.
    readBrandingConfig()
  ]);

  const map = Object.fromEntries(rows.map((row) => [row.key, row.value]));
  const value = (key, fallback) => {
    const raw = map[key];
    if (raw === undefined || raw === null) return fallback;
    return typeof raw === 'object' ? raw.value ?? fallback : raw;
  };

  // Contenu d'aide stocké en JSON dans `systemConfig` (`help.topics` /
  // `help.faqs`). Une configuration absente renvoie une liste vide : l'API ne
  // doit jamais inventer des coordonnées de support ou du contenu éditorial.
  const listValue = (key, fallback) => {
    const raw = map[key];
    if (Array.isArray(raw)) return raw.length ? raw : fallback;
    if (Array.isArray(raw?.value)) return raw.value.length ? raw.value : fallback;
    return fallback;
  };

  const commissionCfg = commissionConfigs.find((c) => c.profile === 'local') || commissionConfigs[0];

  const packsRaw = map['score.packs'];
  const packs = Array.isArray(packsRaw)
    ? packsRaw.map(Number).filter((n) => Number.isFinite(n) && n > 0)
    : Array.isArray(packsRaw?.value)
      ? packsRaw.value.map(Number).filter((n) => Number.isFinite(n) && n > 0)
      : [];

  return {
    commission: commissionCfg
      ? {
          percentage: Number(commissionCfg.percentage),
          minAmount: Number(commissionCfg.minAmount),
          maxAmount: Number(commissionCfg.maxAmount)
        }
      : { percentage: 0, minAmount: 0, maxAmount: 0 },
    points: {
      deliveryCompleted: Number(value('score.deliveryCompleted', 0)),
      signupBonus: Number(value('score.signupBonus', 0)),
      cfaPerPoint: Number(value('score.cfaPerPoint', 1)),
      commitmentFee: Number(value('score.commitmentFee', 0)),
      packs
    },
    withdrawal: {
      minAmount: Number(value('withdrawal.minAmount', paydunyaCfg.minWithdrawal)),
      maxAmount: Number(value('withdrawal.maxAmount', 0)),
      maxPerDay: Number(value('withdrawal.maxPerDay', 0))
    },
    insufficientPolicy: String(value('commission.insufficient_rule', 'block')),
    debtLimit: Number(value('commission.debtLimit', 0)),
    support: {
      phone: String(value('support.phone', '')),
      email: String(value('support.email', '')),
      technicalEmail: String(value('support.technicalEmail', '')),
      technicalPhone: String(value('support.technicalPhone', '')),
      responseTime: String(value('support.responseTime', '')),
      availability: String(value('support.availability', ''))
    },
    help: {
      topics: listValue('help.topics', []),
      faqs: listValue('help.faqs', []),
      guides: listValue('help.guides', []).filter(g => g?.published === true && ['fr', 'wo'].includes(g.language) && typeof g.title === 'string' && typeof g.text === 'string').map(g => ({ id: String(g.id ?? ''), language: g.language, title: g.title, text: g.text, audioUrl: typeof g.audioUrl === 'string' && (/^https:\/\//.test(g.audioUrl) || g.audioUrl.startsWith('/api/v1/public/help-audio/')) ? g.audioUrl : null }))
    },
    // Motifs d'annulation : value/label + scope (client / driver / both) pour
    // que le client/chauffeur ne voie que les motifs qui le concernent. Les
    // règles financières (pénalité, exemption) restent côté serveur ; le scope
    // dérive de `responsibility` ('client'→client, 'driver'→driver, 'shared'→
    // both). Les motifs `exempt` (staff only) sont retirés — `/public/config`
    // est consommé par client + driver, jamais par le support.
    cancellation: {
      reasons: listValue('cancellation.reasons', [])
        .filter((r) => r?.responsibility !== 'exempt' && r?.exempt !== true)
        .map((r) => {
          const scopeFromResp = r?.responsibility === 'client'
            ? 'client'
            : r?.responsibility === 'driver'
              ? 'driver'
              : 'both';
          return {
            value: String(r?.value ?? '').trim(),
            label: String(r?.label ?? r?.value ?? '').trim(),
            scope: scopeFromResp
          };
        })
        .filter((r) => r.value && r.label)
    },
    // Identité légale configurée par l'administrateur. Les champs vides sont
    // renvoyés tels quels : le client affiche alors « [À COMPLÉTER] ».
    legal: {
      companyName: String(value('legal.companyName', '')),
      address: String(value('legal.address', '')),
      registrationNumber: String(value('legal.registrationNumber', '')),
      cdpAuthorization: String(value('legal.cdpAuthorization', '')),
      privacyEmail: String(value('legal.privacyEmail', '')),
      publisherName: String(value('legal.publisherName', '')),
      hostName: String(value('legal.hostName', '')),
      directorName: String(value('legal.directorName', '')),
      directorEmail: String(value('legal.directorEmail', '')),
      technicalDirectorName: String(value('legal.technicalDirectorName', '')),
      technicalDirectorEmail: String(value('legal.technicalDirectorEmail', ''))
    },
    // Timings de polling / timeouts / fenêtres métier exposés aux clients
    // (Web + Mobile). Contrat : objet plat de nombres > 0, clés stables.
    // Les clients conservent des fallbacks locaux si la clé manque (défaut
    // null-safe : `?? kFallback`).
    timings: { ...timings },
    // Phase 4 externalisation : limites de formulaires et imports (CSV,
    // longueurs max, dimensions photo, pagination). Les clients conservent
    // un fallback compile-time sur les hot paths — cf. `DEFAULT_LIMITS`
    // côté web et `kLimitsFallback` côté mobile.
    limits: { ...limits },
    // Phase 1 externalisation : paramètres authentification (durée OTP et
    // nombre max de tentatives). Permet au mobile de borner la saisie sans
    // valeur magique côté client (`attempts < 5` historique).
    auth: {
      otpExpiryMinutes: Number(value('auth.otpExpiryMinutes', env.OTP_EXPIRES_MINUTES)),
      otpMaxAttempts: Number(value('auth.otpMaxAttempts', 5))
    },
    // Tarification internationale CEDEAO. Les clients l'utilisent pour
    // afficher les paires desservies / la limite de poids avant de demander
    // un devis. Les fallbacks viennent de `international-pricing.js`.
    international: {
      maxWeightKg: Number(value('international.maxWeightKg', 50)),
      countryPairs: (() => {
        const raw = value('international.countryPairs', null);
        if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
          return Object.keys(raw);
        }
        return [];
      })(),
      requiredDocuments: (() => {
        const raw = value('international.requiredDocuments', null);
        return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
      })()
    },
    // Devise d'affichage par défaut + liste autorisée. Permet au mobile de
    // remplacer les `currency = 'XOF'` codés en dur par la config admin.
    currency: {
      default: String(value('currency.default', 'XOF')),
      supported: (() => {
        const raw = value('currency.supported', null);
        if (Array.isArray(raw) && raw.length) return raw.map(String);
        return ['XOF', 'EUR', 'USD', 'GHS', 'NGN', 'MRU', 'GMD'];
      })()
    },
    // Phase 6 externalisation : branding PWA / Web (nom, couleurs, logo,
    // favicon, icônes notification). Consommé par `applyBranding()` côté web
    // (CSS vars + meta theme-color + favicon) et par `GET /manifest.webmanifest`.
    // Mobile ne consomme pas ce bloc (branding natif compilé, hors scope).
    ...publicSiteConfig(map),
    branding: { ...brandingCfg.branding },
    // Phase 6 externalisation : fallbacks de notifications (titre/corps quand
    // le push backend n'en transporte pas) + icône/badge par défaut + liste
    // de priorités qui déclenchent `requireInteraction`. Consommé par
    // `pwa/sw.js` via le pont IndexedDB (`BrandingBridge`).
    notifications: { ...brandingCfg.notifications }
  };
}

export const getPublicConfig = handle('config.public', async (_req, res) => {
  return ok(res, { message: 'Configuration publique', data: { config: await readPublicConfig() } });
});

/**
 * Devis international CEDEAO. Query params : originCountry, destinationCountry,
 * weightKg, displayCurrency, declareValue.
 */
export const getInternationalEstimate = handle('parcel.internationalEstimate', async (req, res) => {
  const q = req.query ?? {};
  const weight = q.weightKg != null ? Number(q.weightKg) : NaN;
  // La tarification internationale est administrée via `SystemConfig` : on
  // recharge à chaque requête pour refléter immédiatement un changement
  // d'admin. L'opération est O(une poignée de clés) et reste indolore.
  const config = await loadInternationalPricingConfig();
  const result = quoteInternationalShipment(
    {
      originCountry: typeof q.originCountry === 'string' ? q.originCountry : null,
      destinationCountry: typeof q.destinationCountry === 'string' ? q.destinationCountry : null,
      weightKg: Number.isFinite(weight) ? weight : null,
      displayCurrency: typeof q.displayCurrency === 'string' ? q.displayCurrency : 'XOF',
      declareValue: q.declareValue === 'true' || q.declareValue === true
    },
    { config }
  );
  res.set('Cache-Control', 'no-store');
  return ok(res, { message: 'Devis international', data: { quote: result } });
});

/**
 * Souscrit une assurance pour un colis donné. Le devis est recalculé
 * côté serveur à partir des paramètres : jamais confiance au client pour
 * la prime finale. Idempotent via l'index unique sur `parcel_id`.
 */
export const subscribeInsurance = handle('parcel.insurance.subscribe', async (req, res) => {
  const parcelId = req.params.parcelId;
  const body = req.body ?? {};
  const value = body.declaredValueXof != null ? Number(body.declaredValueXof) : NaN;
  const parcelType = typeof body.parcelType === 'string' ? body.parcelType : null;
  const crossBorder = body.crossBorder === true;

  // Vérifie que le colis appartient à l'utilisateur authentifié (ou qu'il est
  // admin). `findReadableParcel` existe déjà et applique la politique.
  const parcel = await findReadableParcel(req.user, parcelId);

  const quote = quoteInsurance({
    declaredValueXof: Number.isFinite(value) ? value : null,
    parcelType,
    crossBorder
  });

  const existing = await prisma.insuranceSubscription.findUnique({ where: { parcelId: parcel.id } });

  const plan = planInsuranceSubscription({
    quote,
    parcelId: parcel.id,
    parcelType,
    declaredValueXof: value,
    existingSubscription: existing
  });

  if (!plan.shouldCreate) {
    return ok(res, {
      message: 'Souscription refusée',
      data: { ok: false, reason: plan.reason, existing: existing ? { id: existing.id, status: existing.status } : null }
    });
  }

  const created = await prisma.insuranceSubscription.create({ data: plan.payload });
  return ok(res, {
    status: 201,
    message: 'Assurance souscrite',
    data: {
      ok: true,
      subscription: {
        id: created.id,
        parcelId: created.parcelId,
        premiumXof: Number(created.premiumXof),
        coverageXof: Number(created.coverageXof),
        status: created.status,
        subscribedAt: created.subscribedAt.toISOString()
      }
    }
  });
});

/**
 * Devis d'assurance colis. Body : { declaredValueXof, parcelType, crossBorder? }.
 */
export const getInsuranceQuote = handle('parcel.insuranceQuote', async (req, res) => {
  const body = req.body ?? {};
  const value = body.declaredValueXof != null ? Number(body.declaredValueXof) : NaN;
  const result = quoteInsurance({
    declaredValueXof: Number.isFinite(value) ? value : null,
    parcelType: typeof body.parcelType === 'string' ? body.parcelType : null,
    crossBorder: body.crossBorder === true
  });
  res.set('Cache-Control', 'no-store');
  return ok(res, { message: 'Devis assurance', data: { quote: result } });
});

// ─────────────────────────────────────────────────────────────────────
// Admin : clés API partenaires e-commerce.
// Le secret est AFFICHÉ UNE SEULE FOIS à la création ; on ne stocke que
// le hash SHA-256. La rotation régénère un nouveau secret et invalide
// l'ancien. Toutes les mutations sont journalisées dans `audit_logs`
// (actorId, before/after) pour auditabilité.
// ─────────────────────────────────────────────────────────────────────

function serializeApiKey(row, { includeSecret = null } = {}) {
  if (!row) return null;
  return {
    id: row.id,
    keyId: row.keyId,
    partnerName: row.partnerName,
    scopes: Array.isArray(row.scopes) ? row.scopes : [],
    active: row.active,
    webhookUrl: row.webhookUrl ?? null,
    hasWebhookSecret: Boolean(row.webhookSecret),
    lastUsedAt: row.lastUsedAt ? row.lastUsedAt.toISOString() : null,
    rotatedAt: row.rotatedAt ? row.rotatedAt.toISOString() : null,
    createdAt: row.createdAt ? row.createdAt.toISOString() : null,
    // Secret en clair UNIQUEMENT quand le caller vient de le générer.
    ...(includeSecret ? { secretOnce: includeSecret } : {})
  };
}

export const listApiKeys = handle('admin.apiKeys.list', async (req, res) => {
  const rows = await prisma.apiKey.findMany({
    orderBy: { createdAt: 'desc' }
  });
  return ok(res, {
    message: 'Clés API partenaires',
    // Les URL peuvent contenir des paramètres privés du partenaire.
    // Le support vérifie l'état de l'intégration sans recevoir sa destination.
    data: { keys: rows.map(row => {
      const key = serializeApiKey(row);
      if (req.user.role !== 'super_admin') key.webhookUrl = null;
      return key;
    }) }
  });
});

export const createApiKey = handle('admin.apiKeys.create', async (req, res) => {
  const partnerName = typeof req.body?.partnerName === 'string' ? req.body.partnerName.trim() : '';
  if (partnerName.length === 0) {
    throw new ValidationError([{ path: 'body.partnerName', message: 'Nom du partenaire requis' }]);
  }
  const scopes = Array.isArray(req.body?.scopes)
    ? req.body.scopes.filter((s) => typeof s === 'string' && s.length > 0)
    : [];
  const webhookUrl = typeof req.body?.webhookUrl === 'string' ? req.body.webhookUrl.trim() : null;

  if (webhookUrl) checkedUrl(webhookUrl);
  const { keyId, secret } = generateApiKey();
  const keyHash = hashApiSecret(secret);
  // Si aucun webhookSecret fourni, on en génère un aussi (secret de signature
  // distinct du secret d'authentification).
  const webhookSecret = typeof req.body?.webhookSecret === 'string' && req.body.webhookSecret.length >= 16
    ? req.body.webhookSecret
    : generateApiKey().secret;

  const row = await prisma.apiKey.create({
    data: {
      keyId,
      keyHash,
      partnerName,
      scopes,
      webhookUrl: webhookUrl || null,
      webhookSecret,
      active: true
    }
  });

  // Invalide le cache du dispatcher pour que le nouveau partenaire soit
  // immédiatement pris en compte si une migration ultérieure déplace la
  // source des partenaires de SystemConfig vers la table ApiKey.
  invalidatePartnersCache();

  return ok(res, {
    status: 201,
    message: 'Clé API créée',
    data: {
      key: serializeApiKey(row, {
        includeSecret: `${keyId}.${secret}`
      }),
      webhookSecretOnce: webhookSecret
    }
  });
});

export const rotateApiKey = handle('admin.apiKeys.rotate', async (req, res) => {
  const row = await prisma.apiKey.findUnique({ where: { keyId: req.params.keyId } });
  if (!row) throw new NotFoundError('Clé introuvable');

  const { secret } = generateApiKey();
  const keyHash = hashApiSecret(secret);
  const updated = await prisma.apiKey.update({
    where: { id: row.id },
    data: { keyHash, rotatedAt: new Date() }
  });

  invalidatePartnersCache();

  return ok(res, {
    message: 'Clé API tournée',
    data: {
      key: serializeApiKey(updated, {
        includeSecret: `${row.keyId}.${secret}`
      })
    }
  });
});

export const updateApiKey = handle('admin.apiKeys.update', async (req, res) => {
  const row = await prisma.apiKey.findUnique({ where: { keyId: req.params.keyId } });
  if (!row) throw new NotFoundError('Clé introuvable');

  const data = {};
  if (typeof req.body?.partnerName === 'string') data.partnerName = req.body.partnerName.trim();
  if (Array.isArray(req.body?.scopes)) {
    data.scopes = req.body.scopes.filter((s) => typeof s === 'string' && s.length > 0);
  }
  // Les anciennes versions Flutter envoient null pour retirer un webhook.
  // Un champ absent doit au contraire laisser l'adresse existante intacte.
  if (req.body?.webhookUrl === null) data.webhookUrl = null;
  if (typeof req.body?.webhookUrl === 'string') data.webhookUrl = req.body.webhookUrl.trim() || null;
  if (data.webhookUrl) checkedUrl(data.webhookUrl);
  if (typeof req.body?.active === 'boolean') data.active = req.body.active;

  const updated = await prisma.apiKey.update({
    where: { id: row.id },
    data
  });

  invalidatePartnersCache();

  return ok(res, { message: 'Clé API mise à jour', data: { key: serializeApiKey(updated) } });
});

export const deactivateApiKey = handle('admin.apiKeys.deactivate', async (req, res) => {
  const row = await prisma.apiKey.findUnique({ where: { keyId: req.params.keyId } });
  if (!row) throw new NotFoundError('Clé introuvable');
  const updated = await prisma.apiKey.update({
    where: { id: row.id },
    data: { active: false }
  });
  invalidatePartnersCache();
  return ok(res, { message: 'Clé API désactivée', data: { key: serializeApiKey(updated) } });
});

// ─────────────────────────────────────────────────────────────────────
// Business shipper : self-service des clés API scopées au compte.
// Les clés créées ici portent `createdById = req.user.id` ; les 5
// handlers filtrent systématiquement par cet owner — un shipper ne voit
// jamais les clés partenaires (createdById null) ni celles d'un autre
// compte. Même garantie côté mutations : un `findFirst` sur
// `{ keyId, createdById }` renvoie 404 au premier violation, pas 403,
// pour ne rien laisser fuiter sur l'existence d'une clé tierce.
// ─────────────────────────────────────────────────────────────────────

/** Scopes qu'un business shipper peut s'auto-attribuer. Volontairement
 * étroit : pas d'escalade possible via l'endpoint self-service. */
const BUSINESS_SHIPPER_ALLOWED_SCOPES = new Set([
  'parcel.read',
  'parcel.write',
  'webhook.receive'
]);

function sanitizeShipperScopes(input) {
  if (!Array.isArray(input)) return [];
  return [...new Set(
    input
      .filter((s) => typeof s === 'string' && s.length > 0)
      .filter((s) => BUSINESS_SHIPPER_ALLOWED_SCOPES.has(s))
  )];
}

export const listBusinessShipperApiKeys = handle('businessShipper.apiKeys.list', async (req, res) => {
  const rows = await prisma.apiKey.findMany({
    where: { createdById: req.user.id },
    orderBy: { createdAt: 'desc' }
  });
  return ok(res, {
    message: 'Mes clés API',
    data: { keys: rows.map((r) => serializeApiKey(r)) }
  });
});

export const createBusinessShipperApiKey = handle('businessShipper.apiKeys.create', async (req, res) => {
  const partnerName = typeof req.body?.partnerName === 'string' ? req.body.partnerName.trim() : '';
  if (partnerName.length === 0) {
    throw new ValidationError([{ path: 'body.partnerName', message: 'Libellé de la clé requis' }]);
  }
  const scopes = sanitizeShipperScopes(req.body?.scopes);
  const webhookUrl = typeof req.body?.webhookUrl === 'string' ? req.body.webhookUrl.trim() : null;

  if (webhookUrl) checkedUrl(webhookUrl);
  const { keyId, secret } = generateApiKey();
  const keyHash = hashApiSecret(secret);
  const webhookSecret = typeof req.body?.webhookSecret === 'string' && req.body.webhookSecret.length >= 16
    ? req.body.webhookSecret
    : generateApiKey().secret;

  const row = await prisma.apiKey.create({
    data: {
      keyId,
      keyHash,
      partnerName,
      scopes,
      webhookUrl: webhookUrl || null,
      webhookSecret,
      active: true,
      createdById: req.user.id
    }
  });

  invalidatePartnersCache();

  return ok(res, {
    status: 201,
    message: 'Clé API créée',
    data: {
      key: serializeApiKey(row, { includeSecret: `${keyId}.${secret}` }),
      webhookSecretOnce: webhookSecret
    }
  });
});

export const rotateBusinessShipperApiKey = handle('businessShipper.apiKeys.rotate', async (req, res) => {
  const row = await prisma.apiKey.findFirst({
    where: { keyId: req.params.keyId, createdById: req.user.id }
  });
  if (!row) throw new NotFoundError('Clé introuvable');

  const { secret } = generateApiKey();
  const keyHash = hashApiSecret(secret);
  const updated = await prisma.apiKey.update({
    where: { id: row.id },
    data: { keyHash, rotatedAt: new Date() }
  });

  invalidatePartnersCache();

  return ok(res, {
    message: 'Clé API tournée',
    data: { key: serializeApiKey(updated, { includeSecret: `${row.keyId}.${secret}` }) }
  });
});

export const updateBusinessShipperApiKey = handle('businessShipper.apiKeys.update', async (req, res) => {
  const row = await prisma.apiKey.findFirst({
    where: { keyId: req.params.keyId, createdById: req.user.id }
  });
  if (!row) throw new NotFoundError('Clé introuvable');

  const data = {};
  if (typeof req.body?.partnerName === 'string') data.partnerName = req.body.partnerName.trim();
  if (Array.isArray(req.body?.scopes)) data.scopes = sanitizeShipperScopes(req.body.scopes);
  if (typeof req.body?.webhookUrl === 'string') data.webhookUrl = req.body.webhookUrl.trim() || null;
  if (req.body?.webhookUrl === null) data.webhookUrl = null;
  if (data.partnerName !== undefined && !data.partnerName) throw new ValidationError([], 'Libellé requis.');
  if (req.body?.active === false) data.active = false;
  if (!row.active) throw new ConflictError('Cette clé a été désactivée. Créez une nouvelle clé.');

  if (data.webhookUrl) checkedUrl(data.webhookUrl);
  // Ne pas partager le secret de l'ancienne destination avec le nouveau serveur.
  // Une livraison en attente est également liée à ce secret dans la file.
  const hooks = (data.scopes ?? row.scopes).includes('webhook.receive');
  const nextUrl = data.webhookUrl === undefined ? row.webhookUrl : data.webhookUrl;
  if (hooks && nextUrl && (nextUrl !== row.webhookUrl || !row.scopes.includes('webhook.receive'))) {
    data.webhookSecret = generateApiKey().secret;
  }
  const updated = await prisma.apiKey.update({ where: { id: row.id }, data });
  invalidatePartnersCache();
  return ok(res, { message: 'Clé API mise à jour', data: { key: serializeApiKey(updated), webhookSecretOnce: data.webhookSecret } });
});

export const deactivateBusinessShipperApiKey = handle('businessShipper.apiKeys.deactivate', async (req, res) => {
  const row = await prisma.apiKey.findFirst({
    where: { keyId: req.params.keyId, createdById: req.user.id }
  });
  if (!row) throw new NotFoundError('Clé introuvable');
  const updated = await prisma.apiKey.update({
    where: { id: row.id },
    data: { active: false }
  });
  invalidatePartnersCache();
  return ok(res, { message: 'Clé API désactivée', data: { key: serializeApiKey(updated) } });
});

/**
 * Snapshot métriques pilote pour le dashboard super-admin. Compte les
 * entités créées / actives sur les tables P3 (referrals, insurance,
 * api_keys) + compteurs métier dérivés (anomalies via logs d'audit — V2).
 */
export const getPilotMetrics = handle('admin.pilotMetrics', async (req, res) => {
  // Fenêtre glissante par défaut : 30 derniers jours. Autorise `?since=ISO`
  // pour un reporting ad-hoc (ex. mois civil, période pilote).
  const sinceRaw = req.query?.since;
  const since = (() => {
    if (typeof sinceRaw === 'string' && sinceRaw.length > 0) {
      const d = new Date(sinceRaw);
      if (Number.isFinite(d.getTime())) return d;
    }
    return new Date(Date.now() - 30 * 24 * 3600 * 1000);
  })();

  const [
    referralsTotal,
    referralsPending,
    referralsTriggered,
    insuranceActive,
    insuranceClaimed,
    insuranceCancelled,
    apiKeysActive,
    apiKeysTotal,
    whatsappCounters,
    anomaliesCounters,
    slaCounters
  ] = await Promise.all([
    prisma.referral.count().catch(() => 0),
    prisma.referral.count({ where: { status: 'pending' } }).catch(() => 0),
    prisma.referral.count({ where: { status: 'triggered' } }).catch(() => 0),
    prisma.insuranceSubscription.count({ where: { status: 'active' } }).catch(() => 0),
    prisma.insuranceSubscription.count({ where: { status: 'claimed' } }).catch(() => 0),
    prisma.insuranceSubscription.count({ where: { status: 'cancelled' } }).catch(() => 0),
    prisma.apiKey.count({ where: { active: true } }).catch(() => 0),
    prisma.apiKey.count().catch(() => 0),
    countWhatsAppStatuses(since).catch(() => null),
    countAnomaliesSince(since).catch(() => null),
    countSlaSince(since).catch(() => null)
  ]);

  const metrics = buildPilotMetrics({
    referrals: { total: referralsTotal, pending: referralsPending, triggered: referralsTriggered },
    insurance: { active: insuranceActive, claimed: insuranceClaimed, cancelled: insuranceCancelled },
    apiKeys: { active: apiKeysActive, total: apiKeysTotal },
    whatsapp: whatsappCounters,
    anomalies: anomaliesCounters,
    sla: slaCounters
  });

  return ok(res, {
    message: 'Métriques pilote',
    data: { metrics, since: since.toISOString() }
  });
});

/**
 * Compte les colis livrés sur la fenêtre et combien l'ont été dans la
 * fenêtre promise (`deliveryDate <= estimatedDeliveryDate`). Retourne
 * `null` si la requête échoue — `buildPilotMetrics` laissera la section
 * `sla` à `null`.
 */
async function countSlaSince(since) {
  try {
    const delivered = await prisma.parcel.count({
      where: {
        status: 'delivered',
        deliveredAt: { gte: since },
        deletedAt: null,
        estimatedDeliveryDate: { not: null },
        deliveryDate: { not: null }
      }
    });
    // Prisma ne supporte pas une comparaison colonne-à-colonne dans `where`,
    // d'où la requête raw pour compter précisément les livraisons dans la
    // fenêtre promise (`delivery_date <= estimated_delivery_date`).
    const rows = await prisma.$queryRaw`
      SELECT COUNT(*)::int AS on_time
      FROM parcels
      WHERE status = 'delivered'
        AND delivered_at >= ${since}
        AND deleted_at IS NULL
        AND estimated_delivery_date IS NOT NULL
        AND delivery_date IS NOT NULL
        AND delivery_date <= estimated_delivery_date
    `;
    const deliveredOnTime = Array.isArray(rows) && rows[0]?.on_time
      ? Number(rows[0].on_time)
      : 0;
    return { delivered, deliveredOnTime };
  } catch (_error) {
    return null;
  }
}

/**
 * Webhook Meta pour les transitions d'état WhatsApp (delivered/read).
 *
 * Meta appelle ce endpoint à chaque mise à jour. Pas d'auth JWT (c'est un
 * endpoint public côté Meta) ; la vérification repose sur le token
 * `META_WHATSAPP_VERIFY_TOKEN` (GET de setup) et sur la signature HMAC
 * (POST — vérifiée si `META_WHATSAPP_APP_SECRET` est posé).
 */
export const whatsappCallbackVerify = handle('whatsapp.callback.verify', async (req, res) => {
  const mode = req.query?.['hub.mode'];
  const token = req.query?.['hub.verify_token'];
  const challenge = req.query?.['hub.challenge'];
  const expected = process.env.META_WHATSAPP_VERIFY_TOKEN;
  if (mode === 'subscribe' && expected && token === expected) {
    return res.status(200).type('text/plain').send(String(challenge ?? ''));
  }
  return res.status(403).json({ success: false, message: 'Verification refused' });
});

export const whatsappCallbackReceive = handle('whatsapp.callback.receive', async (req, res) => {
  try {
    await applyWhatsAppCallback(req.body ?? {});
  } catch (_error) {
    // Jamais de 5xx vers Meta : sinon leur politique de retry est agressive.
  }
  return res.status(200).json({ success: true });
});

/**
 * Dashboard B2B pour un expéditeur professionnel. Requête les colis de
 * l'utilisateur authentifié sur une période et agrège via
 * `aggregateShipperStats`. Query optionnels : `from`, `to` (ISO 8601).
 *
 * Par défaut : 30 derniers jours. Expose uniquement les colis dont
 * l'utilisateur est l'expéditeur (`senderId`).
 */
/**
 * Factures de l'expéditeur professionnel. V1 : aucune table Invoice n'est
 * encore matérialisée — on agrège les colis livrés et payés par mois en
 * « factures synthétiques » pour alimenter l'UI mobile. Dès qu'un vrai
 * module de facturation sera introduit, remplacer ce bloc par une lecture
 * de la table `invoices`.
 *
 * Les IDs synthétiques (`synth-YYYY-MM`) sont décodés par les endpoints
 * détail/PDF pour reconstruire l'agrégation à la demande. Idempotent tant
 * que les colis livrés ne sont pas modifiés.
 */
const INVOICE_ID_RE = /^synth-(\d{4})-(\d{2})$/;

function parseInvoiceId(id) {
  const match = INVOICE_ID_RE.exec(id || '');
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  if (!Number.isFinite(year) || !Number.isFinite(month) || month < 1 || month > 12) {
    return null;
  }
  return { year, month, key: `${match[1]}-${match[2]}` };
}

function invoiceMonthRange(year, month) {
  const start = new Date(Date.UTC(year, month - 1, 1));
  const end = new Date(Date.UTC(year, month, 1));
  return { start, end };
}

async function fetchInvoiceParcels(userId, year, month) {
  const { start, end } = invoiceMonthRange(year, month);
  return prisma.parcel.findMany({
    where: {
      senderId: userId,
      deletedAt: null,
      status: 'delivered',
      deliveryDate: { gte: start, lt: end }
    },
    select: {
      id: true,
      totalAmount: true,
      price: true,
      deliveryDate: true,
      trackingNumber: true,
      receiverName: true
    },
    orderBy: { deliveryDate: 'asc' }
  });
}

function summarizeInvoice(key, parcels) {
  let issuedAt = null;
  let amount = 0;
  for (const p of parcels) {
    const v = Number(p.totalAmount ?? p.price ?? 0);
    if (Number.isFinite(v)) amount += v;
    if (p.deliveryDate && (!issuedAt || p.deliveryDate > issuedAt)) {
      issuedAt = p.deliveryDate;
    }
  }
  return {
    id: `synth-${key}`,
    number: `FA-${key}`,
    issuedAt: issuedAt ? issuedAt.toISOString() : null,
    amount,
    currency: 'XOF',
    status: 'generated',
    pdfUrl: `/business-shipper/invoices/synth-${key}/pdf`,
    parcelCount: parcels.length
  };
}

export const getBusinessShipperInvoices = handle('business.shipperInvoices', async (req, res) => {
  const limit = Math.min(Math.max(Number(req.query?.limit) || 12, 1), 60);

  const parcels = await prisma.parcel.findMany({
    where: {
      senderId: req.user.id,
      deletedAt: null,
      status: 'delivered',
      deliveryDate: { not: null }
    },
    select: {
      id: true,
      totalAmount: true,
      price: true,
      deliveryDate: true,
      trackingNumber: true
    },
    orderBy: { deliveryDate: 'desc' }
  });

  const buckets = new Map();
  for (const p of parcels) {
    const d = p.deliveryDate;
    if (!d) continue;
    const key = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}`;
    const existing = buckets.get(key) || { key, issuedAt: d, amount: 0, count: 0 };
    const amount = Number(p.totalAmount ?? p.price ?? 0);
    existing.amount += Number.isFinite(amount) ? amount : 0;
    existing.count += 1;
    if (d > existing.issuedAt) existing.issuedAt = d;
    buckets.set(key, existing);
  }

  const invoices = Array.from(buckets.values())
    .sort((a, b) => b.issuedAt.getTime() - a.issuedAt.getTime())
    .slice(0, limit)
    .map((b) => ({
      id: `synth-${b.key}`,
      number: `FA-${b.key}`,
      issuedAt: b.issuedAt.toISOString(),
      amount: b.amount,
      currency: 'XOF',
      status: 'generated',
      pdfUrl: `/business-shipper/invoices/synth-${b.key}/pdf`,
      parcelCount: b.count
    }));

  return ok(res, {
    message: 'Factures',
    data: { invoices }
  });
});

export const getBusinessShipperInvoice = handle('business.shipperInvoiceDetail', async (req, res) => {
  const parsed = parseInvoiceId(req.params.invoiceId);
  if (!parsed) throw new NotFoundError('Facture introuvable');
  const parcels = await fetchInvoiceParcels(req.user.id, parsed.year, parsed.month);
  if (parcels.length === 0) throw new NotFoundError('Facture introuvable');
  const invoice = summarizeInvoice(parsed.key, parcels);
  return ok(res, {
    message: 'Détail facture',
    data: {
      invoice,
      parcels: parcels.map((p) => ({
        id: p.id,
        trackingNumber: p.trackingNumber,
        receiverName: p.receiverName,
        deliveryDate: p.deliveryDate ? p.deliveryDate.toISOString() : null,
        amount: Number(p.totalAmount ?? p.price ?? 0)
      }))
    }
  });
});

export const getBusinessShipperInvoicePdf = handle('business.shipperInvoicePdf', async (req, res) => {
  const parsed = parseInvoiceId(req.params.invoiceId);
  if (!parsed) throw new NotFoundError('Facture introuvable');
  const parcels = await fetchInvoiceParcels(req.user.id, parsed.year, parsed.month);
  if (parcels.length === 0) throw new NotFoundError('Facture introuvable');
  const invoice = summarizeInvoice(parsed.key, parcels);

  const lines = [
    req.business.companyName,
    `Numéro : ${invoice.number}`,
    `Émise le : ${invoice.issuedAt ? invoice.issuedAt.slice(0, 10) : '—'}`,
    `Nombre de colis : ${invoice.parcelCount}`,
    `Total : ${Math.round(invoice.amount).toLocaleString('fr-FR')} ${invoice.currency}`,
    '',
    '— Détail des envois —'
  ];
  for (const p of parcels) {
    const date = p.deliveryDate ? p.deliveryDate.toISOString().slice(0, 10) : '—';
    const amount = Math.round(Number(p.totalAmount ?? p.price ?? 0)).toLocaleString('fr-FR');
    const label = suggestTruncate(
      `${date}  ${p.trackingNumber ?? p.id}  →  ${p.receiverName ?? '—'}`,
      380,
      11
    );
    lines.push(`${label}   ${amount} XOF`);
  }

  const pdf = buildTextPdf({
    title: `Relevé mensuel ${parsed.key}`,
    lines
  });

  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader(
    'Content-Disposition',
    `inline; filename="${invoice.number}.pdf"`
  );
  res.setHeader('Content-Length', pdf.length.toString());
  res.status(200).end(pdf);
});

export const getBusinessShipperDashboard = handle('business.shipperDashboard', async (req, res) => {
  const now = new Date();
  const defaultFrom = new Date(now.getTime() - 30 * 24 * 3600 * 1000);
  const parseDate = (raw, fallback) => {
    if (typeof raw !== 'string' || raw.length === 0) return fallback;
    const d = new Date(raw);
    return Number.isFinite(d.getTime()) ? d : fallback;
  };
  const from = parseDate(req.query?.from, defaultFrom);
  const to = parseDate(req.query?.to, now);

  const parcels = await prisma.parcel.findMany({
    where: {
      senderId: req.user.id,
      deletedAt: null,
      createdAt: { gte: from, lte: to }
    },
    select: {
      status: true,
      totalAmount: true,
      price: true,
      arrivalZoneId: true,
      arrivalZone: { select: { name: true } },
      createdAt: true,
      deliveryDate: true,
      estimatedDeliveryDate: true
    }
  });

  const stats = aggregateShipperStats(
    parcels.map((p) => ({
      status: p.status,
      totalAmount: p.totalAmount != null ? Number(p.totalAmount) : null,
      price: p.price != null ? Number(p.price) : null,
      arrivalZoneId: p.arrivalZoneId,
      arrivalZoneName: p.arrivalZone?.name ?? null,
      createdAt: p.createdAt,
      deliveryDate: p.deliveryDate,
      estimatedDeliveryDate: p.estimatedDeliveryDate
    }))
  );

  return ok(res, {
    message: 'Dashboard expediteur',
    data: {
      period: { from: from.toISOString(), to: to.toISOString() },
      stats
    }
  });
});

/**
 * Code de parrainage de l'utilisateur authentifié. Déterministe pour un
 * userId donné — la persistence des claims est à faire côté module dédié.
 */
export const getMyReferralCode = handle('me.referralCode', async (req, res) => {
  const code = generateReferralCode(req.user?.id);
  return ok(res, { message: 'Code de parrainage', data: { referralCode: code } });
});

/**
 * Récompenses de parrainage accumulées pour l'utilisateur courant.
 * Les compteurs sont dérivés des lignes `Referral` dont il est parrain.
 * V1 : `bonusAvailable` est égal à `bonusEarned` tant qu'aucune table de
 * consommation n'existe — la différence apparaîtra naturellement lorsque
 * le mécanisme de dépense sera introduit.
 */
export const getMyReferralRewards = handle('me.referralRewards', async (req, res) => {
  const userId = req.user?.id;
  const referrals = await prisma.referral.findMany({
    where: { referrerId: userId },
    select: {
      status: true,
      referrerBonusXof: true,
      triggeredAt: true
    }
  });
  const totalInvites = referrals.length;
  const confirmedInvites = referrals.filter(r => r.status === 'triggered').length;
  const toNumber = v => (v == null ? 0 : Number(v));
  const bonusEarned = referrals.reduce((sum, r) => sum + toNumber(r.referrerBonusXof), 0);
  const bonusAvailable = bonusEarned;
  return ok(res, {
    message: 'Récompenses de parrainage',
    data: {
      totalInvites,
      confirmedInvites,
      bonusEarned,
      bonusAvailable,
      currency: 'XOF'
    }
  });
});

/**
 * Enregistre une revendication de parrainage. Le filleul (user courant)
 * fournit le code de son parrain ; on crée une ligne `Referral` en statut
 * `pending`. Le bonus est crédité plus tard, à la première livraison du
 * filleul (hook futur ou cron dédié).
 *
 * Idempotent : si le user est déjà parrainé, on retourne l'existante
 * sans erreur. Jamais d'exception pour un user non autorisé ; on refuse
 * avec un `reason` structuré.
 */
export const claimReferral = handle('me.referral.claim', async (req, res) => {
  const code = typeof req.body?.code === 'string' ? req.body.code.trim() : '';
  if (code.length === 0) {
    throw new ValidationError([{ path: 'body.code', message: 'Code de parrainage requis' }]);
  }
  const referreeId = req.user.id;

  const [referrer, existing] = await Promise.all([
    prisma.user.findUnique({
      where: { referralCode: code },
      select: { id: true, fullName: true }
    }),
    prisma.referral.findUnique({ where: { referreeId } })
  ]);
  const referrerSuccessfulReferrals = referrer
    ? await prisma.referral.count({
        where: { referrerId: referrer.id, status: 'triggered' }
      })
    : 0;

  const plan = planReferralClaim({
    code,
    referrer,
    referreeId,
    existingReferral: existing,
    referrerSuccessfulReferrals
  });

  if (!plan.shouldCreate) {
    return ok(res, {
      message: 'Parrainage refusé',
      data: { ok: false, reason: plan.reason, existing: existing ? { id: existing.id, status: existing.status } : null }
    });
  }

  const created = await prisma.referral.create({ data: plan.payload });
  return ok(res, {
    status: 201,
    message: 'Parrainage enregistré',
    data: {
      ok: true,
      referral: {
        id: created.id,
        status: created.status,
        referrerName: referrer.fullName ?? null,
        createdAt: created.createdAt.toISOString()
      }
    }
  });
});

/**
 * Créneaux de livraison proposés par la plateforme (promise-time windows).
 * Query params optionnels : `estimatedTripHours` (nombre).
 */
export const getPromiseSlots = handle('parcel.promiseSlots', async (req, res) => {
  const raw = req.query?.estimatedTripHours;
  const estimated = raw != null ? Number(raw) : null;
  const slots = computePromiseSlots({
    now: new Date(),
    estimatedTripHours: Number.isFinite(estimated) ? estimated : null
  });
  res.set('Cache-Control', 'no-store');
  return ok(res, { message: 'Creneaux proposes', data: { slots } });
});

/**
 * Assistant IA — proxy vers Claude API. La clé n'est jamais exposée au
 * mobile. Rate-limit : par utilisateur (une requête à la fois côté app).
 * Pour V1 on ne logge pas les prompts en clair ; on log juste l'action.
 */
export const aiAssistantGetConfig = handle('ai.assistant.config', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  const config = await readAiAssistantConfig();
  return res.json({
    ok: true,
    data: { configured: isAiAssistantConfigured() && config.enabled }
  });
});

export const aiAssistantAsk = handle('ai.assistant.ask', async (req, res) => {
  const message = typeof req.body?.message === 'string' ? req.body.message : '';
  const config = await readAiAssistantConfig();
  const result = await askAssistant({
    userMessage: message,
    userContext: {
      city: typeof req.body?.city === 'string' ? req.body.city : undefined
    },
    config
  });
  res.set('Cache-Control', 'no-store');
  return ok(res, {
    message: 'Reponse assistant',
    data: { result, configured: isAiAssistantConfigured() && config.enabled }
  });
});

/**
 * Stub transcription vocale. V1 : pas de moteur STT branché, on renvoie
 * `text: null` pour que le mobile affiche son message d'indisponibilité.
 * Le point de montage existe pour que la feature flag mobile (micro) n'ait
 * pas à être masquée côté UI — elle dégrade naturellement sur ce no-op.
 *
 * Quand un fournisseur STT sera branché (OpenAI Whisper, Google STT, etc.),
 * remplacer `text: null` par le résultat de la transcription.
 */
export const aiAssistantTranscribe = handle('ai.assistant.transcribe', async (req, res) => {
  const audioUrl = typeof req.body?.audioUrl === 'string' ? req.body.audioUrl.trim() : '';
  if (!audioUrl) {
    throw new ValidationError([{ path: 'body.audioUrl', message: 'audioUrl requise' }]);
  }
  res.set('Cache-Control', 'no-store');
  return ok(res, {
    message: 'Transcription indisponible',
    data: { text: null, configured: false }
  });
});

// Independante de la BD et des sessions : meme un appareil deconnecte doit
// pouvoir connaitre la version requise. Le wrapper handle journalise les erreurs.
export const getAppUpdate = handle('config.appUpdate', async (_req, res) => {
  res.set('Cache-Control', 'no-store');
  return ok(res, { data: { android: publicAndroidUpdatePolicy(env) } });
});

export const updateSystemConfig = handle('super.configUpdate', async (req, res) => {
  const entries = Object.entries(req.body);
  if (entries.length === 0) throw new ValidationError([{ path: 'body', message: 'Au moins un parametre requis' }]);

  // L'ancien endpoint est aussi accessible au support. Toutes les écritures
  // du site passent par le contrôleur validé et audité réservé au super admin.
  if (entries.some(([key]) => /^(site|social|business)\./.test(key))) {
    throw new ValidationError([{ path: 'body', message: 'Utilisez la configuration système du super administrateur.' }]);
  }
  // Les secrets ont leurs écrans dédiés, qui les masquent et les tracent.
  const secret = entries.find(([key]) => PROTECTED_WRITE_KEYS.has(key));
  if (secret) throw new ValidationError([{ path: secret[0], message: 'Clé protégée : utilisez son écran dédié.' }]);

  // Validation des clés `cancellation.*` avant toute écriture : le serveur est
  // la source de vérité et refuse une configuration incohérente (motif mal
  // formé, responsabilité hors enum, pourcentage hors bornes, clé inconnue…).
  const cancellationEntries = entries.filter(([key]) => key.startsWith('cancellation.'));
  for (const [key, value] of cancellationEntries) {
    validateCancellationConfigValue(key, value);
  }

  // Cohérence transversale : on fusionne l'existant avec les valeurs à écrire.
  if (cancellationEntries.length > 0) {
    const existing = await prisma.systemConfig.findMany({ where: { key: { startsWith: 'cancellation.' } } });
    const existingMap = Object.fromEntries(existing.map((row) => [row.key, row.value]));
    const incoming = Object.fromEntries(cancellationEntries);
    validateCancellationConfigCoherence({
      penaltyMinAmount: incoming['cancellation.penalty.minAmount'] ?? existingMap['cancellation.penalty.minAmount'],
      penaltyMaxAmount: incoming['cancellation.penalty.maxAmount'] ?? existingMap['cancellation.penalty.maxAmount'],
      clientSharePercent: incoming['cancellation.penalty.clientSharePercent'] ?? existingMap['cancellation.penalty.clientSharePercent'],
      reasons: incoming['cancellation.reasons'] ?? existingMap['cancellation.reasons']
    });
  }

  // Tout ou rien : une coupure ne laisse pas une configuration à moitié écrite.
  await prisma.$transaction(async (tx) => {
    for (const [key, value] of entries) {
      await tx.systemConfig.upsert({
        where: { key },
        update: { value, updatedBy: req.user.id, updatedAt: new Date() },
        create: { key, value, updatedBy: req.user.id }
      });
    }
    await audit(tx, req, {
      action: 'systemConfig.update', entityType: 'system_config', entityId: null, afterData: { keys: entries.map(([key]) => key) }
    });
  });

  // Invalidation ciblée des caches des readers impactés : le TTL est de 10 s
  // mais un super-admin qui vient de modifier une valeur doit voir l'effet
  // immédiatement sur le prochain appel.
  const touchedPrefixes = new Set(entries.map(([key]) => key.split('.')[0]));
  if (touchedPrefixes.has('ai')) invalidateAiAssistantConfigCache();
  if (touchedPrefixes.has('consolidation')) invalidateConsolidationConfigCache();
  if (touchedPrefixes.has('fraud')) invalidateFraudConfigCache();

  return ok(res, { message: 'Configuration mise a jour' });
});

// ============================================================
// WEBHOOKS - Webhooks
// ============================================================

function serializeWebhook(webhook) {
  if (!webhook) return null;
  return {
    id: webhook.id,
    url: webhook.url,
    events: webhook.events,
    hasSecret: Boolean(webhook.secret),
    isActive: webhook.isActive,
    createdAt: webhook.createdAt,
    updatedAt: webhook.updatedAt
  };
}

export const listWebhooks = handle('webhooks.list', async (_req, res) => {
  const webhooks = await prisma.webhook.findMany({ orderBy: { createdAt: 'desc' } });
  return ok(res, { message: 'Webhooks', data: { webhooks: webhooks.map(serializeWebhook) } });
});

export const createWebhook = handle('webhooks.create', async (req, res) => {
  const url = typeof req.body.url === 'string' ? req.body.url.trim() : '';
  if (!URL.canParse(url) || !['http:', 'https:'].includes(new URL(url).protocol)) {
    throw new ValidationError([{ path: 'body.url', message: 'URL http(s) valide requise' }]);
  }
  if (!Array.isArray(req.body.events) || req.body.events.length === 0
    || req.body.events.some((event) => typeof event !== 'string' || !event.trim())) {
    throw new ValidationError([{ path: 'body.events', message: 'Au moins un evenement est requis' }]);
  }
  if (req.body.isActive !== undefined && typeof req.body.isActive !== 'boolean') {
    throw new ValidationError([{ path: 'body.isActive', message: 'Booleen requis' }]);
  }
  if (req.body.secret != null && typeof req.body.secret !== 'string') {
    throw new ValidationError([{ path: 'body.secret', message: 'Chaine de caracteres requise' }]);
  }
  const events = [...new Set(req.body.events.map((event) => event.trim()))];
  const secret = req.body.secret?.trim() ? req.body.secret : null;

  // L'abonnement et sa trace sont atomiques. Le secret ne doit jamais etre
  // copie dans l'audit ; seule sa presence est utile au diagnostic.
  const webhook = await prisma.$transaction(async (tx) => {
    const created = await tx.webhook.create({
      data: { url, events, secret, isActive: req.body.isActive ?? true, createdBy: req.user.id }
    });
    await audit(tx, req, {
      action: 'webhook.create', entityType: 'webhook', entityId: created.id,
      afterData: { url: created.url, events: created.events, isActive: created.isActive, hasSecret: Boolean(created.secret) }
    });
    return created;
  });
  return ok(res, { status: 201, message: 'Webhook cree', data: { webhook: serializeWebhook(webhook) } });
});

export const deleteWebhook = handle('webhooks.delete', async (req, res) => {
  const id = auditUuidFilter(req.params.webhookId, 'params.webhookId');
  await prisma.$transaction(async (tx) => {
    const removed = await tx.webhook.delete({ where: { id } });
    await audit(tx, req, {
      action: 'webhook.delete', entityType: 'webhook', entityId: removed.id,
      beforeData: { url: removed.url, events: removed.events, isActive: removed.isActive, hasSecret: Boolean(removed.secret) }
    });
  });
  return ok(res, { message: 'Webhook supprime' });
});

// ============================================================
// SYSTEM HEALTH - Santé du système
// ============================================================

export const systemHealth = handle('system.health', async (req, res) => {
  try {
    await prisma.$queryRaw`SELECT 1`;
    return ok(res, {
      message: 'Systeme operationnel',
      data: {
        status: 'healthy',
        database: 'connected',
        uptime: process.uptime(),
        timestamp: new Date().toISOString()
      }
    });
  } catch (error) {
    req.log.error({ error, action: 'system.health', requestId: req.requestId }, 'System health database probe failed');
    // Conserver les memes champs de diagnostic que la reponse saine. `fail`
    // n'accepte pas de data : les valeurs etaient auparavant perdues.
    return res.status(503).json({
      success: false,
      message: 'Systeme degrade',
      error: { code: 'SERVICE_UNAVAILABLE', details: [] },
      status: 'degraded',
      database: 'disconnected',
      uptime: process.uptime(),
      timestamp: new Date().toISOString()
    });
  }
});

// ============================================================
// COMMISSIONS - Commissions
// ============================================================

async function activeCommissionConfig(profile = 'local') {
  const configs = await prisma.commissionConfig.findMany({ where: { isActive: true } });
  const cfg = configs.find((c) => c.profile === profile) || configs[0];
  if (!cfg) {
    // Aucune `CommissionConfig` active : on refuse de masquer l'omission
    // par un barème codé en dur. Les appelants doivent gérer `null` (laisser
    // l'écran afficher « commission non configurée ») plutôt que d'appliquer
    // un prélèvement muet qui ne reflète pas l'administration réelle.
    console.warn(
      `[commission] Aucune CommissionConfig active pour le profil "${profile}". ` +
      'L\'administrateur doit configurer une commission explicite (percentage/minAmount/maxAmount).'
    );
    return null;
  }
  return {
    profile: cfg.profile,
    percentage: Number(cfg.percentage),
    minAmount: Number(cfg.minAmount),
    maxAmount: Number(cfg.maxAmount)
  };
}

function commissionBreakdown(amount, cfg) {
  const commission = calculateCommissionSync(amount, cfg.percentage, cfg.minAmount, cfg.maxAmount);
  return {
    amount,
    commission,
    netAmount: amount - commission,
    percentage: cfg.percentage,
    minAmount: cfg.minAmount,
    maxAmount: cfg.maxAmount,
    profile: cfg.profile
  };
}

export const estimateCommission = handle('commission.estimate', async (req, res) => {
  const amount = number(req.body.amount);
  if (amount <= 0) {
    throw new ValidationError([{ path: 'body.amount', message: 'Le montant doit etre positif' }]);
  }

  const cfg = await activeCommissionConfig(req.body.profile || 'local');
  if (!cfg) {
    throw new ValidationError([{ path: 'body.profile', message: 'Commission non configurée pour ce profil. Contactez le support.' }]);
  }
  return ok(res, {
    message: 'Estimation commission',
    data: { commission: commissionBreakdown(amount, cfg) }
  });
});

export const driverParcelCommission = handle('driver.parcelCommission', async (req, res) => {
  const parcel = await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  const amount = Number(parcel.price || parcel.totalAmount || 0);
  const cfg = await activeCommissionConfig('local');
  if (!cfg) {
    throw new ValidationError([{ path: 'params.parcelId', message: 'Commission non configurée. L\'administrateur doit définir CommissionConfig.' }]);
  }
  const breakdown = amount > 0
    ? commissionBreakdown(amount, cfg)
    : { amount: 0, commission: 0, netAmount: 0, percentage: cfg.percentage, minAmount: cfg.minAmount, maxAmount: cfg.maxAmount, profile: cfg.profile };

  const alreadyPaid = await prisma.walletTransaction.findFirst({
    where: { parcelId: parcel.id, walletUserId: req.user.id, type: 'commission', status: 'completed' }
  });
  const paidWithPoints = alreadyPaid
    ? null
    : await prisma.scoreTransaction.findFirst({
      where: { parcelId: parcel.id, userId: req.user.id, type: 'commission_deduction' }
    });

  return ok(res, {
    message: 'Commission du colis',
    data: {
      commission: {
        parcelId: parcel.id,
        trackingNumber: parcel.trackingNumber,
        deliveryAmount: breakdown.amount,
        ...breakdown,
        alreadyPaid: Boolean(alreadyPaid || paidWithPoints)
      }
    }
  });
});

// Les anciennes applications pouvaient déclencher un second débit à la
// livraison. La validation des espèces constitue désormais la seule créance.
export const driverPayCommission = handle('driver.payCommission', async (req) => {
  await findAccessibleParcelForDriver(req.user, req.params.parcelId);
  throw new ConflictError('Après validation des espèces, réglez la commission par PayDunya dans Mes dettes.');
});

// ============================================================
// ADMIN SUPPORT FUNCTIONS - Support admin
// ============================================================

export const adminSupportConversations = async (req, res) => {
  try {
    console.log('📨 adminSupportConversations - Début');

    const supportRoles = ['admin', 'super_admin', 'support', 'support_technique', 'support_commercial'];

    const supportMessages = await prisma.message.findMany({
      where: {
        parcelId: null,
        OR: [
          { sender: { role: { in: supportRoles } } },
          { receiver: { role: { in: supportRoles } } }
        ]
      },
      include: {
        sender: {
          select: {
            id: true,
            fullName: true,
            profilePhoto: true,
            role: true,
            email: true,
            phone: true
          }
        },
        receiver: {
          select: {
            id: true,
            fullName: true,
            profilePhoto: true,
            role: true,
            email: true,
            phone: true
          }
        },
        handledBy: {
          select: { id: true, fullName: true, role: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    console.log(`📨 ${supportMessages.length} messages de support trouvés`);

    const conversationMap = new Map();

    for (const msg of supportMessages) {
      const isSupportSender = supportRoles.includes(msg.sender.role);
      const isSupportReceiver = supportRoles.includes(msg.receiver.role);
      const isSupport = isSupportSender || isSupportReceiver;

      if (!isSupport) continue;

      const user = isSupportSender ? msg.receiver : msg.sender;
      const supportUser = isSupportSender ? msg.sender : msg.receiver;

      if (!conversationMap.has(user.id)) {
        conversationMap.set(user.id, {
          id: user.id,
          body: msg.body,
          createdAt: msg.createdAt,
          senderId: msg.senderId,
          receiverId: msg.receiverId,
          user: {
            id: user.id,
            fullName: user.fullName,
            profilePhoto: user.profilePhoto,
            role: user.role,
            email: user.email,
            phone: user.phone
          },
          supportUser: {
            id: supportUser.id,
            fullName: supportUser.fullName,
            profilePhoto: supportUser.profilePhoto,
            role: supportUser.role,
            email: supportUser.email,
            phone: supportUser.phone
          },
          lastMessage: msg.body,
          lastMessageDate: msg.createdAt,
          messageCount: 1,
          agents: [],
          lastAgent: null
        });
      } else {
        const existing = conversationMap.get(user.id);
        existing.messageCount += 1;
        if (new Date(msg.createdAt) > new Date(existing.lastMessageDate)) {
          existing.lastMessage = msg.body;
          existing.lastMessageDate = msg.createdAt;
          existing.body = msg.body;
          existing.createdAt = msg.createdAt;
        }
      }

      if (isSupportSender && msg.handledBy) {
        const entry = conversationMap.get(user.id);
        const agent = { id: msg.handledBy.id, fullName: msg.handledBy.fullName };
        if (!entry.lastAgent) entry.lastAgent = agent;
        if (!entry.agents.some((a) => a.id === agent.id)) entry.agents.push(agent);
      }
    }

    const result = Array.from(conversationMap.values())
      .sort((a, b) => new Date(b.lastMessageDate) - new Date(a.lastMessageDate));

    console.log(`📨 ${result.length} conversations trouvées`);

    return res.status(200).json({
      success: true,
      message: 'Conversations support',
      data: result
    });
  } catch (error) {
    console.error('❌ Erreur adminSupportConversations:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur lors de la récupération des conversations',
      error: {
        code: 'INTERNAL_ERROR',
        details: [{ message: error.message }]
      }
    });
  }
};

export const adminSupportThread = async (req, res) => {
  try {
    const { supportUserId, userId } = req.params;

    console.log('📨 adminSupportThread - supportUserId:', supportUserId);
    console.log('📨 adminSupportThread - userId:', userId);

    if (!supportUserId || !userId) {
      return res.status(400).json({
        success: false,
        message: 'Paramètres manquants',
        error: {
          code: 'VALIDATION_ERROR',
          details: [
            !supportUserId ? { path: 'supportUserId', message: 'supportUserId est requis' } : null,
            !userId ? { path: 'userId', message: 'userId est requis' } : null
          ].filter(Boolean)
        }
      });
    }

    const support = await prisma.user.findUnique({
      where: { id: supportUserId },
      select: {
        id: true,
        fullName: true,
        role: true,
        profilePhoto: true,
        email: true,
        phone: true
      }
    });

    if (!support) {
      return res.status(404).json({
        success: false,
        message: 'Support utilisateur introuvable',
        error: {
          code: 'NOT_FOUND',
          details: [{ path: 'supportUserId', message: `Utilisateur ${supportUserId} non trouvé` }]
        }
      });
    }

    if (!['admin', 'super_admin', 'support'].includes(support.role)) {
      return res.status(403).json({
        success: false,
        message: 'L\'utilisateur n\'est pas un support valide',
        error: {
          code: 'FORBIDDEN',
          details: [{ path: 'supportUserId', message: `Rôle: ${support.role}` }]
        }
      });
    }

    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: {
        id: true,
        email: true,
        fullName: true,
        phone: true,
        profilePhoto: true,
        role: true
      }
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'Utilisateur introuvable',
        error: {
          code: 'NOT_FOUND',
          details: [{ path: 'userId', message: `Utilisateur ${userId} non trouvé` }]
        }
      });
    }

    console.log('✅ Support trouvé:', support.fullName);
    console.log('✅ Utilisateur trouvé:', user.fullName);

    const messages = await prisma.message.findMany({
      where: {
        parcelId: null,
        OR: [
          { senderId: userId, receiverId: supportUserId },
          { senderId: supportUserId, receiverId: userId }
        ]
      },
      include: {
        sender: {
          select: {
            id: true,
            fullName: true,
            profilePhoto: true,
            role: true,
            email: true,
            phone: true
          }
        },
        receiver: {
          select: {
            id: true,
            fullName: true,
            profilePhoto: true,
            role: true,
            email: true,
            phone: true
          }
        },
        handledBy: {
          select: {
            id: true,
            fullName: true,
            role: true
          }
        }
      },
      orderBy: { createdAt: 'asc' }
    });

    console.log('📨 Messages trouvés:', messages.length);

    if (messages.length > 0) {
      await prisma.message.updateMany({
        where: {
          receiverId: supportUserId,
          senderId: userId,
          parcelId: null,
          isRead: false
        },
        data: {
          isRead: true,
          readAt: new Date()
        }
      });
    }

    return res.status(200).json({
      success: true,
      message: 'Conversation support',
      data: {
        user: {
          id: user.id,
          fullName: user.fullName,
          profilePhoto: user.profilePhoto,
          role: user.role,
          email: user.email,
          phone: user.phone
        },
        support: {
          id: support.id,
          fullName: support.fullName,
          profilePhoto: support.profilePhoto,
          role: support.role,
          email: support.email,
          phone: support.phone
        },
        messages: messages.map(m => ({
          id: m.id,
          body: m.body,
          isRead: m.isRead,
          readAt: m.readAt,
          createdAt: m.createdAt,
          senderId: m.senderId,
          receiverId: m.receiverId,
          parcelId: m.parcelId,
          audioUrl: m.audioUrl,
          photoUrl: m.photoUrl,
          videoUrl: m.videoUrl,
          handledById: m.handledById,
          handledBy: m.handledBy
            ? { id: m.handledBy.id, fullName: m.handledBy.fullName, role: m.handledBy.role }
            : null,
          sender: m.sender ? {
            id: m.sender.id,
            fullName: m.sender.fullName,
            profilePhoto: m.sender.profilePhoto,
            role: m.sender.role,
            email: m.sender.email,
            phone: m.sender.phone
          } : null,
          receiver: m.receiver ? {
            id: m.receiver.id,
            fullName: m.receiver.fullName,
            profilePhoto: m.receiver.profilePhoto,
            role: m.receiver.role,
            email: m.receiver.email,
            phone: m.receiver.phone
          } : null
        }))
      }
    });
  } catch (error) {
    console.error('❌ Erreur adminSupportThread:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur interne du serveur',
      error: {
        code: 'INTERNAL_ERROR',
        details: [{ message: error.message }]
      }
    });
  }
};

export const adminSupportReply = async (req, res) => {
  try {
    const { supportUserId, receiverId, body, audioUrl, photoUrl, videoUrl } = req.body;

    console.log('📨 adminSupportReply - supportUserId:', supportUserId);
    console.log('📨 adminSupportReply - receiverId:', receiverId);

    const hasContent = Boolean(body || audioUrl || photoUrl || videoUrl);
    if (!supportUserId || !receiverId || !hasContent) {
      return res.status(400).json({
        success: false,
        message: 'Données manquantes',
        error: {
          code: 'VALIDATION_ERROR',
          details: [
            !supportUserId ? { path: 'supportUserId', message: 'supportUserId est requis' } : null,
            !receiverId ? { path: 'receiverId', message: 'receiverId est requis' } : null,
            !hasContent ? { path: 'body', message: 'Message vide (texte ou pièce jointe requis)' } : null
          ].filter(Boolean)
        }
      });
    }

    const support = await prisma.user.findUnique({
      where: { id: supportUserId },
      select: { id: true, fullName: true, role: true }
    });

    if (!support) {
      return res.status(404).json({
        success: false,
        message: 'Support utilisateur introuvable',
        error: {
          code: 'NOT_FOUND',
          details: [{ path: 'supportUserId', message: `Utilisateur ${supportUserId} non trouvé` }]
        }
      });
    }

    if (!['admin', 'super_admin', 'support', 'support_technique', 'support_commercial'].includes(support.role)) {
      return res.status(403).json({
        success: false,
        message: 'L\'utilisateur n\'est pas un support valide',
        error: {
          code: 'FORBIDDEN',
          details: [{ path: 'supportUserId', message: `Rôle: ${support.role}` }]
        }
      });
    }

    const receiver = await prisma.user.findUnique({
      where: { id: receiverId },
      select: { id: true, fullName: true, phone: true, email: true }
    });

    if (!receiver) {
      return res.status(404).json({
        success: false,
        message: 'Destinataire introuvable',
        error: {
          code: 'NOT_FOUND',
          details: [{ path: 'receiverId', message: `Utilisateur ${receiverId} non trouvé` }]
        }
      });
    }

    const supportUsers = await prisma.user.findMany({
      where: {
        role: { 
          in: ['admin', 'super_admin', 'support', 'support_technique', 'support_commercial'] 
        },
        status: 'active'
      },
      select: { id: true, fullName: true, phone: true, email: true }
    });

    const message = await prisma.message.create({
      data: {
        senderId: supportUserId,
        receiverId: receiverId,
        body: body || '',
        audioUrl: audioUrl || null,
        photoUrl: photoUrl || null,
        videoUrl: videoUrl || null,
        handledById: req.user?.id || null,
        parcelId: null,
        isRead: false
      },
      select: {
        id: true,
        body: true,
        senderId: true,
        receiverId: true,
        isRead: true,
        createdAt: true,
        audioUrl: true,
        photoUrl: true,
        videoUrl: true,
        handledById: true,
        handledBy: { select: { id: true, fullName: true, role: true } }
      }
    });

    console.log('✅ Message créé:', message.id);

    await prisma.notification.create({
      data: {
        userId: receiverId,
        type: 'support_reply',
        title: 'Nouvelle réponse du support',
        body: body
          ? `Le support vous a répondu: ${body.substring(0, 100)}${body.length > 100 ? '...' : ''}`
          : photoUrl
            ? 'Le support vous a envoyé une photo'
            : videoUrl
              ? 'Le support vous a envoyé une vidéo'
              : 'Le support vous a envoyé un message vocal',
        data: { supportUserId, messageId: message.id },
        priority: 'high'
      }
    });

    const supportNotifs = supportUsers
      .filter(u => u.id !== supportUserId && u.id !== receiverId)
      .map((user) =>
        prisma.notification.create({
          data: {
            userId: user.id,
            type: 'support_reply_to_team',
            title: `Réponse support de ${support.fullName}`,
            body: body
              ? `Le support a répondu à ${receiver.fullName}: ${body.substring(0, 100)}${body.length > 100 ? '...' : ''}`
              : 'Le support a répondu à un utilisateur',
            data: { 
              supportUserId, 
              receiverId, 
              messageId: message.id,
              repliedTo: receiver.fullName
            },
            priority: 'normal'
          }
        })
      );
    await Promise.all(supportNotifs);

    return res.status(200).json({
      success: true,
      message: 'Réponse envoyée',
      data: message
    });
  } catch (error) {
    console.error('❌ Erreur adminSupportReply:', error);
    return res.status(500).json({
      success: false,
      message: 'Erreur interne du serveur',
      error: {
        code: 'INTERNAL_ERROR',
        details: [{ message: error.message }]
      }
    });
  }
};

// ============================================================
// Récupérer le colis depuis une annonce
// GET /advertisements/:advertisementId/parcel
// ============================================================

export const getParcelFromAdvertisement = handle('advertisements.getParcel', async (req, res) => {
  const { advertisementId } = req.params;

  const advertisement = await prisma.advertisement.findUnique({
    where: { id: advertisementId },
    include: {
      offers: {
        include: {
          parcel: {
            include: parcelInclude
          }
        }
      }
    }
  });

  if (!advertisement) {
    throw new NotFoundError('Annonce introuvable');
  }

  if (req.user.role === 'driver' && advertisement.driverId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas autorisé à voir cette annonce');
  }

  const acceptedOffer = advertisement.offers.find(o => o.status === 'accepted');
  const targetOffer = acceptedOffer || advertisement.offers[0];

  if (!targetOffer || !targetOffer.parcel) {
    throw new NotFoundError('Aucun colis associé à cette annonce');
  }

  const parcel = targetOffer.parcel;
  if (req.user.role === 'client' && parcel.senderId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas autorisé à voir ce colis');
  }
  if (req.user.role === 'driver' && parcel.assignedDriverId !== req.user.id) {
    throw new ForbiddenError('Vous n\'êtes pas autorisé à voir ce colis');
  }

  return ok(res, {
    message: 'Colis récupéré',
    data: { parcel: serializeParcel(parcel, { viewer: req.user }) }
  });
});

// Les erreurs de validation, de concurrence et de BD sont traitées et loguées
// par handle, comme les autres contrôleurs critiques de ce module.
export const startLiveJourney = handle('journey.live.start', async (req, res) => {
  const session = await startJourneyLive(req.params.advertisementId, req.user, req.body);
  return ok(res, { data: { sessionId: session.id, advertisementId: session.advertisementId } });
});
export const updateLiveJourney = handle('journey.live.update', async (req, res) => {
  await updateJourneyLive(req.params.advertisementId, req.user, req.body);
  return ok(res, { data: { updated: true } });
});
export const stopLiveJourney = handle('journey.live.stop', async (req, res) => {
  await stopJourneyLive(req.params.advertisementId, req.user, req.body.sessionId);
  return ok(res, { data: { stopped: true } });
});
export const listLiveJourneys = handle('journey.live.list', async (req, res) => {
  return ok(res, { data: { journeys: await liveJourneys(req.query, req.user) } });
});

// Chaque accès au carnet est limité au chauffeur connecté. handle centralise
// le try/catch, la réponse d’erreur et les logs des traitements transactionnels.
export const listRouteTemplates = handle('route.templates.list', async (req, res) => {
  const templates = await prisma.routeTemplate.findMany({ where: { driverId: req.user.id, archivedAt: null }, orderBy: { lastUsedAt: 'desc' } });
  return ok(res, { data: { templates } });
});
export const saveRouteTemplate = handle('route.templates.save', async (req, res) => {
  const template = await saveExistingRoute(req.user, req.body.advertisementId);
  return ok(res, { data: { template } });
});
export const renameRouteTemplate = handle('route.templates.rename', async (req, res) => {
  const name = typeof req.body.name === 'string' ? req.body.name.trim() : '';
  if (!name || name.length > 160) throw new ValidationError([{ path: 'name', message: 'Nom requis, 160 caractères maximum' }]);
  const result = await prisma.routeTemplate.updateMany({ where: { id: req.params.templateId, driverId: req.user.id, archivedAt: null }, data: { name } });
  if (!result.count) throw new NotFoundError('Trajet habituel introuvable');
  return ok(res, { message: 'Trajet renommé' });
});
export const archiveRouteTemplate = handle('route.templates.archive', async (req, res) => {
  const result = await prisma.routeTemplate.updateMany({ where: { id: req.params.templateId, driverId: req.user.id }, data: { archivedAt: new Date() } });
  if (!result.count) throw new NotFoundError('Trajet habituel introuvable');
  return ok(res, { message: 'Trajet retiré du carnet' });
});
export const scheduleRouteDepartures = handle('route.templates.schedule', async (req, res) => {
  await assertDriverVerified(req);
  const result = await scheduleRoute(req.user, req.params.templateId, req.body);
  return ok(res, { status: result.replayed ? 200 : 201, data: { ...result, count: result.advertisementIds.length } });
});
