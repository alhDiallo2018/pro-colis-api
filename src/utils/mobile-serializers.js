import { availablePointAction, managedByPoint } from '../modules/parcels/point.js';
import { transportWords } from './transport-search.js';
import { pickupPlan } from '../modules/trips/pickup.js';
import { meaningfulLocationLabel } from './location-label.js';
import { snapshotToCancellation } from './cancellation.js';

function decimalToString(value) {
  if (value === null || value === undefined) {
    return value;
  }

  // Prisma Decimal expose une conversion string fiable, mais l'app mobile
  // consomme ces champs comme des nombres Dart (`num`/`double`).
  const numericValue = Number(value);
  return Number.isNaN(numericValue) ? value.toString() : numericValue;
}

function dateToIso(value) {
  return value ? value.toISOString() : value;
}

export function serializeGarage(garage) {
  if (!garage) return null;
  return {
    id: garage.id,
    name: garage.name,
    city: garage.city,
    region: garage.region,
    address: garage.address,
    phone: garage.phone,
    latitude: decimalToString(garage.latitude),
    longitude: decimalToString(garage.longitude),
    isActive: garage.isActive,
    deletedAt: dateToIso(garage.deletedAt),
    createdAt: dateToIso(garage.createdAt),
    updatedAt: dateToIso(garage.updatedAt)
  };
}

export function serializeUser(user) {
  if (!user) return null;

  // Le vehicule est une relation (table `vehicles`), pas des colonnes de
  // `users`. On l'aplatit ici pour que les clients disposent de la plaque et
  // du modele sans requete supplementaire — a condition que l'appelant ait
  // inclus la relation. Sans include, on n'invente rien : les champs restent
  // absents plutot que faussement vides.
  const vehicle = Array.isArray(user.vehicles) ? user.vehicles[0] : user.vehicle;

  // Meme regle pour la zone de rattachement, qui vit dans `zone_drivers` : sans
  // include le champ reste absent plutot que de repondre "aucune zone". Le lien
  // principal prime, sinon le premier rattachement.
  const zoneLinks = Array.isArray(user.driverZones) ? user.driverZones : null;
  const zoneLink = zoneLinks ? (zoneLinks.find((link) => link.isPrimary) ?? zoneLinks[0]) : null;

  return {
    id: user.id,
    email: user.email,
    phone: user.phone,
    fullName: user.fullName,
    role: user.role,
    status: user.status,
    profilePhoto: user.profilePhoto,
    address: user.address,
    city: user.city,
    region: user.region,
    gender: user.gender,
    garageId: user.garageId,
    garageName: user.garage?.name,
    zoneId: zoneLinks ? (zoneLink?.zoneId ?? null) : undefined,
    zoneName: zoneLink?.zone?.name,
    vehicleId: vehicle?.id,
    vehiclePlate: vehicle?.plateNumber,
    vehicleModel: vehicle?.model,
    vehicleType: vehicle?.type,
    vehicleCapacity: vehicle?.capacity,
    driverStatus: user.driverStatus,
    rating: decimalToString(user.rating),
    totalDeliveries: user.totalDeliveries,
    completedDeliveries: user.completedDeliveries,
    cancelledDeliveries: user.cancelledDeliveries,
    isEmailVerified: user.isEmailVerified,
    isPhoneVerified: user.isPhoneVerified,
    isVerified: user.isVerified ?? false,
    isProfileComplete: user.isProfileComplete,
    lastLogin: dateToIso(user.lastLogin),
    lastActiveAt: dateToIso(user.lastActiveAt),
    createdAt: dateToIso(user.createdAt),
    updatedAt: dateToIso(user.updatedAt)
  };
}

/**
 * Fiche d'une personne avec qui l'accord n'est pas conclu : aucun moyen de la
 * joindre hors de la messagerie, sinon la course se conclut sans la plateforme.
 */
export function serializeUserWithoutContact(user) {
  if (!user) return null;
  const { phone, email, address, gender, lastLogin, lastActiveAt, vehiclePlate, ...visible } = serializeUser(user);
  return visible;
}

const OUTSIDE_ROLES = ['client', 'driver', 'shuttle_operator'];
export const isStaff = viewer => Boolean(viewer?.role) && !OUTSIDE_ROLES.includes(viewer.role);

/**
 * DTO public d'un chauffeur (WHITELIST stricte).
 *
 * Concu pour les endpoints publics (`/public/drivers/*`). N'expose jamais les
 * donnees personnelles du chauffeur : pas d'email, de telephone, d'adresse, de
 * genre, de `lastLogin` / `lastActiveAt`, ni aucune donnee de compte, de
 * paiement, de wallet ou de KYC. Seuls les champs necessaires a la mise en
 * relation publique sont presents.
 *
 * `detailed` ajoute les statistiques et la description publique du vehicule
 * (modele / type) pour la fiche publique. La plaque n'est jamais exposee : elle
 * identifie personnellement le chauffeur et ne doit transiter que via un
 * endpoint authentifie une fois la mission engagee.
 */
export function serializePublicDriver(driver, { detailed = false } = {}) {
  if (!driver) return null;

  const base = {
    id: driver.id,
    fullName: driver.fullName,
    profilePhoto: driver.profilePhoto ?? null,
    city: driver.city ?? null,
    region: driver.region ?? null,
    driverStatus: driver.driverStatus ?? null,
    // Le statut de vérification est public et permet aux clients de privilégier
    // les chauffeurs dont l'identité a été validée, sans exposer le KYC.
    isVerified: driver.isVerified === true,
    rating: decimalToString(driver.rating),
    completedDeliveries: driver.completedDeliveries ?? 0
  };

  if (!detailed) return base;

  const vehicle = Array.isArray(driver.vehicles) ? driver.vehicles[0] : driver.vehicle;

  return {
    ...base,
    totalDeliveries: driver.totalDeliveries ?? 0,
    vehicleModel: vehicle?.model ?? null,
    vehicleType: vehicle?.type ?? null,
    vehicleCapacity: vehicle?.capacity ?? null
  };
}

/** Le numéro du chauffeur ne sort qu'avec l'offre acceptée (ou pour l'équipe). */
export function serializeBid(bid, { viewer } = {}) {
  if (!bid) return null;

  // L'historique est optionnel car toutes les requetes Prisma ne chargent pas
  // cette relation. Lorsqu'il est present, on fournit le meme contrat ordonne
  // aux clients web et mobile.
  const negotiationHistory = Array.isArray(bid.negotiationMessages)
    ? bid.negotiationMessages.map((entry) => ({
        id: entry.id,
        fromUserId: entry.fromUserId,
        fromUserRole: entry.fromUserRole,
        price: decimalToString(entry.price),
        message: entry.message,
        createdAt: dateToIso(entry.createdAt)
      }))
    : undefined;

  // Dernier echange de la negociation : les listes affichent le prix courant
  // avec le commentaire qui l'accompagne, sans charger tout l'historique.
  const lastEntry = Array.isArray(bid.negotiationMessages) && bid.negotiationMessages.length
    ? bid.negotiationMessages[bid.negotiationMessages.length - 1]
    : null;

  // `lastOfferBy` dit qui a pose le dernier prix : seul l'autre camp peut
  // accepter. Les encheres anterieures a la colonne partent de l'offre
  // initiale, toujours emise par le chauffeur.
  const lastOfferBy = bid.lastOfferBy || lastEntry?.fromUserRole || 'driver';
  const isOpen = bid.status === 'pending' || bid.status === 'countered';

  return {
    id: bid.id,
    parcelId: bid.parcelId,
    driverId: bid.driverId,
    driverName: bid.driver?.fullName,
    driverPhone: bid.status === 'accepted' || isStaff(viewer) ? bid.driver?.phone : undefined,
    driverRating: decimalToString(bid.driver?.rating ?? null),
    driverCity: bid.driver?.city ?? null,
    driverZoneName: bid.driver?.garage?.name ?? null,
    driverVehicleType: bid.driver?.vehicles?.[0]?.type ?? null,
    driverAvailability: bid.driver?.driverStatus ?? null,
    price: decimalToString(bid.price),
    message: bid.message,
    status: bid.status,
    responseMessage: bid.responseMessage,
    audioUrl: bid.audioUrl,
    respondedAt: dateToIso(bid.respondedAt),
    createdAt: dateToIso(bid.createdAt),
    updatedAt: dateToIso(bid.updatedAt),
    lastOfferBy,
    lastPrice: decimalToString(lastEntry?.price ?? bid.price),
    lastMessage: lastEntry?.message ?? bid.responseMessage ?? bid.message ?? null,
    lastMessageAt: dateToIso(lastEntry?.createdAt ?? bid.respondedAt ?? bid.createdAt),
    canClientAccept: isOpen && lastOfferBy === 'driver',
    canDriverAccept: isOpen && lastOfferBy === 'client',
    ...(negotiationHistory ? { negotiationHistory } : {})
  };
}

/**
 * Representation publique d'une offre (GET /public/parcels/:id/bids).
 *
 * Variante de `serializeBid` dediee aux reponses publiques : elle n'expose
 * jamais `driverPhone` (ni telephone, email ou adresse du chauffeur), ni la
 * ville / zone du chauffeur, ni l'historique de negociation. Le chauffeur ne
 * remonte que sous forme minimale `{ driverId, driverName, driverRating }`.
 */
export function serializePublicBid(bid) {
  if (!bid) return null;

  const lastEntry = Array.isArray(bid.negotiationMessages) && bid.negotiationMessages.length
    ? bid.negotiationMessages[bid.negotiationMessages.length - 1]
    : null;

  const lastOfferBy = bid.lastOfferBy || lastEntry?.fromUserRole || 'driver';
  const isOpen = bid.status === 'pending' || bid.status === 'countered';

  return {
    id: bid.id,
    parcelId: bid.parcelId,
    driverId: bid.driverId,
    driverName: bid.driver?.fullName,
    driverRating: decimalToString(bid.driver?.rating ?? null),
    price: decimalToString(bid.price),
    message: bid.message,
    status: bid.status,
    responseMessage: bid.responseMessage,
    audioUrl: bid.audioUrl,
    respondedAt: dateToIso(bid.respondedAt),
    createdAt: dateToIso(bid.createdAt),
    updatedAt: dateToIso(bid.updatedAt),
    lastOfferBy,
    lastPrice: decimalToString(lastEntry?.price ?? bid.price),
    lastMessage: lastEntry?.message ?? bid.responseMessage ?? bid.message ?? null,
    lastMessageAt: dateToIso(lastEntry?.createdAt ?? bid.respondedAt ?? bid.createdAt),
    canClientAccept: isOpen && lastOfferBy === 'driver',
    canDriverAccept: isOpen && lastOfferBy === 'client'
  };
}

export function serializeDriverLocation(location) {
  if (!location) return null;
  return {
    id: location.id,
    driverId: location.driverId,
    parcelId: location.parcelId,
    latitude: decimalToString(location.latitude),
    longitude: decimalToString(location.longitude),
    accuracy: decimalToString(location.accuracy),
    createdAt: dateToIso(location.createdAt)
  };
}

export function serializeParcelEvent(event) {
  if (!event) return null;
  return {
    id: event.id,
    parcelId: event.parcelId,
    status: event.status,
    description: event.description,
    location: event.location,
    locationLat: decimalToString(event.locationLat),
    locationLng: decimalToString(event.locationLng),
    userId: event.userId,
    userName: event.userName,
    userRole: event.userRole,
    photoUrl: event.photoUrl,
    metadata: event.metadata,
    timestamp: dateToIso(event.createdAt),
    createdAt: dateToIso(event.createdAt)
  };
}

/** Suivi par numéro, sans connexion : ni notes internes, ni preuves, ni compte. */
export function serializePublicParcelEvent(event) {
  if (!event) return null;
  const { userId, photoUrl, metadata, ...publicEvent } = serializeParcelEvent(event);
  return publicEvent;
}

/**
 * Normalise un mouvement pour le contrat Flutter. Les montants sont stockes
 * positifs en base, y compris pour certains debits ; le signe est donc derive
 * du solde avant/apres, avec le type comme repli pour les retraits deja geles.
 */
export function serializeDriverWalletTransaction(transaction) {
  if (!transaction) return null;

  const rawAmount = Math.abs(Number(transaction.amount));
  const balanceBefore = Number(transaction.balanceBefore);
  const balanceAfter = Number(transaction.balanceAfter);
  const balanceDelta = balanceAfter - balanceBefore;
  const debitTypes = new Set(['commission', 'penalty', 'withdrawal']);
  const signedAmount = balanceDelta < 0 || (balanceDelta === 0 && debitTypes.has(transaction.type))
    ? -rawAmount
    : rawAmount;

  return {
    id: transaction.id,
    userId: transaction.walletUserId,
    walletId: transaction.walletUserId,
    amount: signedAmount,
    rawAmount,
    type: transaction.type,
    parcelId: transaction.parcelId,
    trackingNumber: transaction.parcel?.trackingNumber || null,
    description: transaction.description || '',
    origin: transaction.origin,
    status: transaction.status,
    balanceBefore,
    balanceAfter,
    performedBy: transaction.performedBy,
    metadata: {
      origin: transaction.origin,
      status: transaction.status,
      balanceBefore,
      balanceAfter
    },
    createdAt: dateToIso(transaction.createdAt)
  };
}

export function serializeMedia(media) {
  if (!media) return null;
  return {
    id: media.id,
    parcelId: media.parcelId,
    uploadedBy: media.uploadedBy,
    mediaType: media.mediaType,
    url: media.url,
    filename: media.filename,
    mimeType: media.mimeType,
    sizeBytes: media.sizeBytes?.toString(),
    durationSeconds: media.durationSeconds,
    metadata: media.metadata,
    createdAt: dateToIso(media.createdAt)
  };
}

// Proposition directe (le client choisit son chauffeur) : le colis n'est pas
// assigne tant que le chauffeur n'a pas accepte. On expose l'etat, le dernier
// prix et le dernier commentaire pour que les deux camps voient la meme chose.
function serializeParcelProposal(parcel) {
  if (!parcel.proposalStatus && !parcel.proposedDriverId) {
    return { proposal: null };
  }

  const messages = Array.isArray(parcel.negotiationMessages) ? parcel.negotiationMessages : null;
  const lastEntry = messages && messages.length ? messages[messages.length - 1] : null;

  // Sans colonne renseignee : une proposition en attente vient du client, une
  // contre-offre du chauffeur.
  const lastOfferBy =
    parcel.lastOfferBy || lastEntry?.fromUserRole || (parcel.proposalStatus === 'countered' ? 'driver' : 'client');
  const isOpen = parcel.proposalStatus === 'pending' || parcel.proposalStatus === 'countered';

  return {
    proposal: {
      status: parcel.proposalStatus,
      driverId: parcel.proposedDriverId,
      driverName: parcel.proposedDriver?.fullName,
      price: decimalToString(parcel.proposalPrice),
      lastCounterPrice: decimalToString(parcel.lastCounterPrice),
      lastMessage: lastEntry?.message ?? null,
      lastMessageAt: dateToIso(lastEntry?.createdAt),
      lastOfferBy,
      negotiationCount: parcel.negotiationCount ?? 0,
      canClientAccept: isOpen && lastOfferBy === 'driver',
      canDriverAccept: isOpen && lastOfferBy === 'client',
      history: messages
        ? messages.map((entry) => ({
            id: entry.id,
            fromUserId: entry.fromUserId,
            fromUserRole: entry.fromUserRole,
            price: decimalToString(entry.price),
            message: entry.message,
            createdAt: dateToIso(entry.createdAt)
          }))
        : undefined
    },
    proposalStatus: parcel.proposalStatus,
    proposalPrice: decimalToString(parcel.proposalPrice),
    lastCounterPrice: decimalToString(parcel.lastCounterPrice),
    negotiationCount: parcel.negotiationCount ?? 0,
    lastOfferBy
  };
}

export function serializeParcel(parcel, options = {}) {
  if (!parcel) return null;

  // Le chauffeur n'a pas à connaître l'état du paiement du client (ex.
  // « Payé ») ni les coordonnées de paiement qui ne concernent pas sa mission.
  // Ces champs sont donc omis quand la sérialisation cible un chauffeur. Le
  // prix et le canal (espèces / plateforme) restent exposés : ils déterminent
  // la commission et le mode d'encaissement de la mission.
  const redactPayment = options.redactPayment === true;

  // Un chauffeur qui consulte, négocie ou a perdu la course ne reçoit aucun
  // contact : seul le chauffeur retenu (ou l'auteur du colis) les obtient.
  const { viewer } = options;
  const hideContacts = viewer?.role === 'driver' &&
    parcel.assignedDriverId !== viewer.id && parcel.senderId !== viewer.id;
  const contact = value => (hideContacts ? undefined : value);
  const person = hideContacts ? serializeUserWithoutContact : serializeUser;

  const paymentStatus = redactPayment ? undefined : parcel.paymentStatus;
  const paymentPhoneNumber = redactPayment || hideContacts ? undefined : parcel.paymentPhoneNumber;
  const cashCollectedAmount = redactPayment ? undefined : decimalToString(parcel.cashCollectedAmount);
  const cashCollectedAt = redactPayment ? undefined : dateToIso(parcel.cashCollectedAt);

  return {
    id: parcel.id,
    trackingNumber: parcel.trackingNumber,
    managedByPoint: managedByPoint(parcel),
    pointAction: availablePointAction(viewer, parcel),
    senderId: parcel.senderId,
    senderName: parcel.senderName,
    senderPhone: contact(parcel.senderPhone),
    senderEmail: contact(parcel.senderEmail),
    receiverName: parcel.receiverName,
    receiverPhone: contact(parcel.receiverPhone),
    receiverEmail: contact(parcel.receiverEmail),
    receiverAddress: parcel.receiverAddress,
    description: parcel.description,
    weight: decimalToString(parcel.weight),
    length: decimalToString(parcel.length),
    width: decimalToString(parcel.width),
    height: decimalToString(parcel.height),
    type: parcel.type,
    status: parcel.status,
    departureGarageId: parcel.departureGarageId,
    departureGarageName: parcel.departureGarage?.name,
    arrivalGarageId: parcel.arrivalGarageId,
    arrivalGarageName: parcel.arrivalGarage?.name,
    // Référentiel zones, désormais celui du mobile. Les champs garage restent
    // exposés pour les écrans qui n'ont pas migré.
    departureZoneId: parcel.departureZoneId,
    departureZoneName: parcel.departureZone?.name,
    arrivalZoneId: parcel.arrivalZoneId,
    arrivalZoneName: parcel.arrivalZone?.name,
    // Coordonnées des zones : permettent au mobile de calculer une distance
    // réelle au lieu d'afficher une valeur figée.
    departureLatitude: decimalToString(parcel.departureZone?.latitude),
    departureLongitude: decimalToString(parcel.departureZone?.longitude),
    arrivalLatitude: decimalToString(parcel.arrivalZone?.latitude),
    arrivalLongitude: decimalToString(parcel.arrivalZone?.longitude),
    // La ville vient de la zone quand elle existe, du garage sinon : les colis
    // antérieurs à la migration n'ont pas tous de zone rattachée.
    departureCity: parcel.departureZone?.city ?? parcel.departureGarage?.city,
    arrivalCity: parcel.arrivalZone?.city ?? parcel.arrivalGarage?.city,
    // `driver*` reste le chauffeur retenu : la colonne a ete renommee
    // assigned_driver_id, mais les clients publies lisent encore `driverId`.
    driverId: parcel.assignedDriverId,
    driverName: parcel.assignedDriver?.fullName,
    driverPhone: contact(parcel.assignedDriver?.phone),
    driver: person(parcel.assignedDriver),
    assignedDriverId: parcel.assignedDriverId,
    assignedDriver: person(parcel.assignedDriver),
    proposedDriverId: parcel.proposedDriverId,
    // Après l'accord, ses coordonnées sont dans `assignedDriver`.
    proposedDriver: isStaff(viewer) ? serializeUser(parcel.proposedDriver) : serializeUserWithoutContact(parcel.proposedDriver),
    proposedDriverName: parcel.proposedDriver?.fullName,
    price: decimalToString(parcel.price),
    proposedPrice: decimalToString(parcel.proposedPrice),
    negotiatedPrice: decimalToString(parcel.negotiatedPrice),
    deliveryFees: decimalToString(parcel.deliveryFees),
    totalAmount: decimalToString(parcel.totalAmount),
    isInsured: parcel.isInsured,
    insuranceAmount: decimalToString(parcel.insuranceAmount),
    isUrgent: parcel.isUrgent,
    urgentFee: decimalToString(parcel.urgentFee),
    isFreeForBidding: parcel.isFreeForBidding,
    selectedBidId: parcel.selectedBidId,
    paymentMethod: parcel.paymentMethod,
    paymentChannel: parcel.paymentChannel,
    acceptedPaymentChannels: parcel.acceptedPaymentChannels || [],
    cashCollectionPoint: parcel.cashCollectionPoint,
    cashCollectedAmount,
    // Un chauffeur a seulement besoin de savoir si la déclaration reste
    // possible. Ne pas lui transmettre les données du règlement du client.
    cashCollectionOpen: !parcel.cashCollectedAt && parcel.status !== 'cancelled' &&
      !['processing', 'completed', 'paid', 'refunded'].includes(parcel.paymentStatus) &&
      (parcel.paymentChannel ? parcel.paymentChannel === 'cash' : !parcel.paymentMethod || parcel.paymentMethod === 'cash'),
    cashCollectedAt,
    paymentPhoneNumber,
    paymentStatus,
    signatureUrl: parcel.signatureUrl,
    notes: parcel.notes,
    pickupDate: dateToIso(parcel.pickupDate),
    deliveryDate: dateToIso(parcel.deliveryDate),
    estimatedDeliveryDate: dateToIso(parcel.estimatedDeliveryDate),
    createdBy: parcel.createdBy,
    cancelledBy: parcel.cancelledBy,
    cancellationReason: parcel.cancellationReason,
    cancelledAt: dateToIso(parcel.cancelledAt),
    // Conséquences d'annulation calculées par le backend : ré-exposées depuis
    // l'instantané persisté, sans recalcul. `null` quand aucune donnée n'existe.
    cancellation: snapshotToCancellation(parcel.cancellationData, {
      redactDriverFinancials: options.redactDriverFinancials === true,
      redactClientFinancials: options.redactClientFinancials === true || redactPayment
    }),
    createdAt: dateToIso(parcel.createdAt),
    updatedAt: dateToIso(parcel.updatedAt),
    ...serializeParcelProposal(parcel),
    bids: parcel.bids?.map(bid => serializeBid(hideContacts ? { ...bid, driver: { ...bid.driver, phone: undefined } } : bid, { viewer })) || [],
    events: parcel.events?.map(serializeParcelEvent) || [],
    media: parcel.media?.map(serializeMedia) || [],
    photoUrls: parcel.media?.filter((item) => item.mediaType === 'photo').map((item) => item.url) || [],
    videoUrls: parcel.media?.filter((item) => item.mediaType === 'video').map((item) => item.url) || [],
    audioUrls: parcel.media?.filter((item) => item.mediaType === 'audio').map((item) => item.url) || [],
    // ETA prédictive dynamique, injectée par le controller quand elle est
    // calculable. `null` sinon — le mobile retombe alors sur
    // `estimatedDeliveryDate` (statique).
    eta: options.eta ?? null,
    // Anomalies trajet détectées à partir des positions GPS récentes :
    // gps_silence, prolonged_stop, route_deviation. Tableau vide si aucune.
    anomalies: options.anomalies ?? []
  };
}

/**
 * Representation dediee au suivi public d'un colis (GET /public/parcels/track).
 *
 * Contrairement a `serializeParcel`, ce serializer n'expose jamais les donnees
 * personnelles du chauffeur : pas de `serializeUser` (email, telephone, adresse,
 * genre, lastLogin, etc.), pas de `driverPhone`, pas de donnees de paiement ou de
 * caisse, et pas d'historique de negociation (offres, propositions). Le chauffeur
 * utilise une liste stricte de champs publics : identifiant, nom, photo,
 * note, statut de verification et type de vehicule.
 */
export function serializePublicTrackingParcel(parcel) {
  if (!parcel) return null;

  const vehicle = Array.isArray(parcel.assignedDriver?.vehicles)
    ? parcel.assignedDriver.vehicles[0]
    : null;
  const driver = parcel.assignedDriver
    ? {
        id: parcel.assignedDriver.id,
        name: parcel.assignedDriver.fullName,
        profilePhoto: parcel.assignedDriver.profilePhoto ?? null,
        rating: decimalToString(parcel.assignedDriver.rating),
        isVerified: parcel.assignedDriver.isVerified === true,
        vehicleType: vehicle?.type ?? null
      }
    : null;

  return {
    id: parcel.id,
    trackingNumber: parcel.trackingNumber,
    status: parcel.status,
    senderName: parcel.senderName,
    receiverName: parcel.receiverName,
    receiverAddress: parcel.receiverAddress,
    description: parcel.description,
    type: parcel.type,
    weight: decimalToString(parcel.weight),
    length: decimalToString(parcel.length),
    width: decimalToString(parcel.width),
    height: decimalToString(parcel.height),
    isUrgent: parcel.isUrgent,
    departureGarageId: parcel.departureGarageId,
    departureGarageName: parcel.departureGarage?.name,
    arrivalGarageId: parcel.arrivalGarageId,
    arrivalGarageName: parcel.arrivalGarage?.name,
    departureZoneId: parcel.departureZoneId,
    departureZoneName: parcel.departureZone?.name,
    arrivalZoneId: parcel.arrivalZoneId,
    arrivalZoneName: parcel.arrivalZone?.name,
    departureLatitude: decimalToString(parcel.departureZone?.latitude),
    departureLongitude: decimalToString(parcel.departureZone?.longitude),
    arrivalLatitude: decimalToString(parcel.arrivalZone?.latitude),
    arrivalLongitude: decimalToString(parcel.arrivalZone?.longitude),
    departureCity: parcel.departureZone?.city ?? parcel.departureGarage?.city,
    arrivalCity: parcel.arrivalZone?.city ?? parcel.arrivalGarage?.city,
    driverId: parcel.assignedDriverId,
    driverName: parcel.assignedDriver?.fullName,
    driver,
    assignedDriverId: parcel.assignedDriverId,
    assignedDriver: driver,
    price: decimalToString(parcel.price),
    pickupDate: dateToIso(parcel.pickupDate),
    deliveryDate: dateToIso(parcel.deliveryDate),
    estimatedDeliveryDate: dateToIso(parcel.estimatedDeliveryDate),
    cancellationReason: parcel.cancellationReason,
    cancelledAt: dateToIso(parcel.cancelledAt),
    createdAt: dateToIso(parcel.createdAt),
    updatedAt: dateToIso(parcel.updatedAt),
    events: parcel.events?.map(serializeParcelEvent) || [],
    photoUrls: parcel.media?.filter((item) => item.mediaType === 'photo').map((item) => item.url) || [],
    videoUrls: parcel.media?.filter((item) => item.mediaType === 'video').map((item) => item.url) || [],
    audioUrls: parcel.media?.filter((item) => item.mediaType === 'audio').map((item) => item.url) || []
  };
}

/**
 * Représentation publique d'un colis « libre » (GET /public/parcels/free).
 *
 * Whitelist stricte : aucune donnée permettant de contacter ou d'identifier un
 * utilisateur hors plateforme. Pas de téléphone, d'email, de nom d'expéditeur ou
 * de destinataire, d'adresse, de chauffeur, de paiement ni de négociation. Seuls
 * les champs nécessaires à l'affichage public d'une annonce sont exposés.
 */
export function serializePublicFreeParcel(parcel) {
  if (!parcel) return null;

  return {
    id: parcel.id,
    trackingNumber: parcel.trackingNumber,
    status: parcel.status,
    type: parcel.type,
    description: parcel.description,
    weight: decimalToString(parcel.weight),
    length: decimalToString(parcel.length),
    width: decimalToString(parcel.width),
    height: decimalToString(parcel.height),
    isUrgent: parcel.isUrgent,
    isFreeForBidding: parcel.isFreeForBidding,
    departureGarageId: parcel.departureGarageId,
    departureGarageName: parcel.departureGarage?.name,
    arrivalGarageId: parcel.arrivalGarageId,
    arrivalGarageName: parcel.arrivalGarage?.name,
    departureZoneId: parcel.departureZoneId,
    departureZoneName: parcel.departureZone?.name,
    arrivalZoneId: parcel.arrivalZoneId,
    arrivalZoneName: parcel.arrivalZone?.name,
    departureCity: parcel.departureZone?.city ?? parcel.departureGarage?.city,
    arrivalCity: parcel.arrivalZone?.city ?? parcel.arrivalGarage?.city,
    price: decimalToString(parcel.price),
    pickupDate: dateToIso(parcel.pickupDate),
    estimatedDeliveryDate: dateToIso(parcel.estimatedDeliveryDate),
    createdAt: dateToIso(parcel.createdAt),
    photoUrls: parcel.media?.filter((item) => item.mediaType === 'photo').map((item) => item.url) || [],
    videoUrls: parcel.media?.filter((item) => item.mediaType === 'video').map((item) => item.url) || [],
    audioUrls: parcel.media?.filter((item) => item.mediaType === 'audio').map((item) => item.url) || []
  };
}

export function serializePayment(payment) {
  if (!payment) return null;
  const metadata = payment.metadata && typeof payment.metadata === 'object'
    ? payment.metadata
    : {};

  // Les détails propres à une déclaration cash restent dans metadata en base,
  // mais sont aussi exposés à plat pour un contrat identique sur mobile et web.
  return {
    id: payment.id,
    userId: payment.userId,
    parcelId: payment.parcelId,
    trackingNumber: payment.parcel?.trackingNumber,
    parcel: serializeParcel(payment.parcel),
    amount: decimalToString(payment.amount),
    currency: payment.currency,
    method: payment.method,
    status: payment.status,
    transactionId: payment.transactionId,
    phoneNumber: payment.phoneNumber,
    reference: payment.reference,
    metadata,
    userName: payment.user?.fullName || metadata.declaredByName,
    channel: metadata.channel || (payment.method === 'cash' ? 'cash' : 'platform'),
    cashCollectionPoint: metadata.cashCollectionPoint,
    declaredBy: metadata.declaredBy,
    declaredByName: metadata.declaredByName,
    declaredAt: metadata.declaredAt,
    declarationNote: metadata.declarationNote,
    declarationProofUrl: metadata.declarationProofUrl,
    rejectionReason: metadata.rejectionReason,
    rejectedAt: metadata.rejectedAt,
    rejectedBy: metadata.rejectedBy,
    receiptUrl: payment.receiptUrl,
    validatedBy: payment.validatedBy,
    validatedAt: dateToIso(payment.validatedAt),
    completedAt: dateToIso(payment.completedAt),
    createdAt: dateToIso(payment.createdAt),
    updatedAt: dateToIso(payment.updatedAt)
  };
}

export function serializeScoreTransaction(transaction) {
  if (!transaction) return null;
  return {
    id: transaction.id,
    userId: transaction.userId,
    amount: transaction.amount,
    type: transaction.type,
    parcelId: transaction.parcelId,
    description: transaction.description,
    status: transaction.status,
    metadata: transaction.metadata,
    timestamp: dateToIso(transaction.createdAt),
    createdAt: dateToIso(transaction.createdAt)
  };
}

/**
 * Une annonce se consulte sans compte : par défaut, ni contact du chauffeur ni
 * détail des offres. `viewer` ouvre le détail au chauffeur de l'annonce, à
 * l'équipe, et à chaque client pour sa propre offre.
 */
export function serializeAdvertisement(advertisement, { viewer } = {}) {
  if (!advertisement) return null;
  // Un libellé vide en base ne doit pas masquer la zone chargée ; les anciennes
  // annonces utilisent les garages, les annonces libres seulement la ville.
  const location = (side) => {
    const zone = advertisement[`${side}Zone`];
    const garage = advertisement[`${side}Garage`];
    const city = [advertisement[`${side}City`], zone?.city, garage?.city,
      zone?.displayName, zone?.name, garage?.name].map(meaningfulLocationLabel).find(Boolean) || null;
    const name = [zone?.displayName, zone?.name, garage?.name, city]
      .map(meaningfulLocationLabel).find(Boolean) || null;
    return { city, name, zone, garage };
  };
  const departure = location('departure');
  const arrival = location('arrival');
  return {
    id: advertisement.id,
    driverId: advertisement.driverId,
    driver: isStaff(viewer) ? serializeUser(advertisement.driver) : serializeUserWithoutContact(advertisement.driver),
    departureGarageId: advertisement.departureGarageId,
    arrivalGarageId: advertisement.arrivalGarageId,
    departureZoneId: advertisement.departureZoneId,
    arrivalZoneId: advertisement.arrivalZoneId,
    departureCity: departure.city,
    arrivalCity: arrival.city,
    departureZoneName: departure.zone?.name ?? null,
    arrivalZoneName: arrival.zone?.name ?? null,
    departureGarageName: departure.garage?.name ?? null,
    arrivalGarageName: arrival.garage?.name ?? null,
    departureName: departure.name,
    arrivalName: arrival.name,
    departureAt: dateToIso(advertisement.departureAt),
    availableWeight: decimalToString(advertisement.availableWeight),
    proposedPrice: decimalToString(advertisement.proposedPrice),
    description: advertisement.description,
    audioUrl: advertisement.audioUrl,
    status: advertisement.status,
    metadata: advertisement.metadata,
    itinerary: advertisement.metadata?.itinerary ?? null,
    transitLineId: advertisement.transitLineId ?? null,
    searchText: transportWords(advertisement).join(' '),
    pickupPlan: pickupPlan(advertisement),
    transport: advertisement.metadata?.transport ?? null,
    offers: advertisement.offers?.map(offer => serializeAdvertisementOffer({ ...offer, advertisement }, { viewer })) || [],
    createdAt: dateToIso(advertisement.createdAt),
    updatedAt: dateToIso(advertisement.updatedAt)
  };
}

/** Contacts seulement pour une offre acceptée ; rien du colis d'un autre client. */
export function serializeAdvertisementOffer(offer, { viewer } = {}) {
  if (!offer) return null;
  const staff = isStaff(viewer);
  const driverId = offer.advertisement?.driverId ?? null;
  const party = staff || (viewer && [driverId, offer.clientId].includes(viewer.id));
  const agreed = staff || (party && (offer.status === 'accepted' || offer.clientId === viewer.id));
  return {
    id: offer.id,
    advertisementId: offer.advertisementId,
    journeySegment: offer.advertisement?.metadata?.itinerary && offer.parcel ? {
      pickup: offer.advertisement.metadata.itinerary.stops.find(s => s.zoneId === offer.parcel.departureZoneId) ?? null,
      dropoff: offer.advertisement.metadata.itinerary.stops.find(s => s.zoneId === offer.parcel.arrivalZoneId) ?? null,
      lineNumber: offer.advertisement.metadata.itinerary.lineNumber,
      serviceType: offer.advertisement.metadata.itinerary.serviceType
    } : null,
    boardingStop: resolveStopInfo(offer, offer.boardingStopOrder),
    dropOffStop: resolveStopInfo(offer, offer.dropOffStopOrder),
    clientId: party ? offer.clientId : null,
    client: !party ? null : agreed ? serializeUser(offer.client) : serializeUserWithoutContact(offer.client),
    parcelId: party ? offer.parcelId : null,
    parcel: party && offer.parcel ? {
      id: offer.parcel.id,
      trackingNumber: offer.parcel.trackingNumber,
      description: offer.parcel.description,
      weight: offer.parcel.weight,
      receiverName: offer.parcel.receiverName,
      receiverPhone: agreed ? offer.parcel.receiverPhone : undefined,
      receiverAddress: offer.parcel.receiverAddress,
      status: offer.parcel.status,
      type: offer.parcel.type,
      photoUrls: offer.parcel.media?.filter((item) => item.mediaType === 'photo').map((item) => item.url) || [],
      videoUrls: offer.parcel.media?.filter((item) => item.mediaType === 'video').map((item) => item.url) || [],
      audioUrls: offer.parcel.media?.filter((item) => item.mediaType === 'audio').map((item) => item.url) || [],
    } : null,
    price: decimalToString(offer.price),
    message: party ? offer.message : null,
    status: offer.status,
    responseMessage: party ? offer.responseMessage : null,
    // Anti self-validation : le mobile masque les boutons côté camp qui a
    // posé la dernière offre. Fallback 'client' pour les offres historiques
    // dont la colonne n'a pas pu être rétro-populée.
    lastOfferBy: offer.lastOfferBy ?? (offer.status === 'pending' ? 'client' : null),
    canDriverAccept:
      (offer.status === 'pending' || offer.status === 'countered') &&
      (offer.lastOfferBy ?? 'client') === 'client',
    canClientAccept: false,
    canDriverCounter:
      (offer.status === 'pending' || offer.status === 'countered') &&
      (offer.lastOfferBy ?? 'client') === 'client',
    canClientCounter:
      offer.status === 'countered' &&
      (offer.lastOfferBy ?? 'client') === 'driver',
    respondedAt: dateToIso(offer.respondedAt),
    createdAt: dateToIso(offer.createdAt),
    updatedAt: dateToIso(offer.updatedAt)
  };
}

function resolveStopInfo(offer, order) {
  if (order === null || order === undefined) return null;
  const stops = offer?.advertisement?.transitLine?.stops;
  if (Array.isArray(stops)) {
    const match = stops.find((stop) => stop.order === order);
    if (match) {
      return { order: match.order, label: match.label ?? null, zoneId: match.zoneId ?? null };
    }
  }
  return { order, label: null, zoneId: null };
}

/**
 * `detailed` gouverne l'exposition des instantanes avant/apres, qui contiennent
 * des valeurs metier completes. Sans lui, la ligne dit qui a fait quoi, quand
 * et depuis ou, mais pas ce qui a change dans le detail.
 */
export function serializeAuditLog(log, { detailed = true } = {}) {
  if (!log) return null;
  return {
    id: log.id,
    actorId: log.actorId,
    actorRole: log.actorRole,
    actor: log.actor
      ? { id: log.actor.id, fullName: log.actor.fullName, phone: log.actor.phone, role: log.actor.role }
      : null,
    action: log.action,
    entityType: log.entityType,
    entityId: log.entityId,
    beforeData: detailed ? log.beforeData : undefined,
    afterData: detailed ? log.afterData : undefined,
    hasChangeSnapshot: Boolean(log.beforeData || log.afterData),
    ipAddress: log.ipAddress,
    userAgent: log.userAgent,
    requestId: log.requestId,
    redacted: !detailed,
    createdAt: dateToIso(log.createdAt)
  };
}
