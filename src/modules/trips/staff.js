import { z } from 'zod';
import { ForbiddenError, NotFoundError, ValidationError } from '../../utils/errors.js';
import { garageOf, requireWriter } from '../parcels/staff.js';
import { VEHICLE_TYPES, normalizeVehicleType } from '../../utils/vehicle-types.js';
import { serviceForVehicle } from './live.service.js';

function driverScope(actor) {
  requireWriter(actor);
  return { role: 'driver', status: 'active', deletedAt: null,
    ...(actor.role === 'admin' && { garageId: garageOf(actor) }) };
}

// Une ancienne désignation libre ne doit pas bloquer toute la recherche.
const available = { isAvailable: true, deletedAt: null,
  type: { in: VEHICLE_TYPES.flatMap(t => [t.value, ...t.aliases]), mode: 'insensitive' } };

// Recherche et écriture partagent le même périmètre. Les données des offres,
// les pièces d'identité et les plaques ne sont pas utiles au sélecteur.
export async function departureDrivers(db, actor, query, verifiedOnly) {
  const q = String(query.q ?? '').trim().slice(0, 100);
  const drivers = await db.user.findMany({
    where: { ...driverScope(actor), ...(verifiedOnly && { isVerified: true }),
      vehicles: { some: available },
      ...(q && { OR: ['fullName', 'phone'].map(key => ({ [key]: { contains: q, mode: 'insensitive' } })) }) },
    orderBy: [{ fullName: 'asc' }, { id: 'asc' }], take: 30,
    select: { id: true, fullName: true, phone: true, garage: { select: { name: true } },
      vehicles: { where: available, orderBy: { createdAt: 'desc' },
        select: { id: true, type: true, model: true, capacity: true } } }
  });
  return drivers.flatMap(driver => driver.vehicles.map(vehicle => {
    const type = normalizeVehicleType(vehicle.type);
    return { id: driver.id, fullName: driver.fullName, phone: driver.phone, garageName: driver.garage?.name,
      vehicle: { ...vehicle, type, serviceType: serviceForVehicle(type) } };
  }));
}

export async function delegatedDriver(tx, actor, body, verifiedOnly) {
  const scope = driverScope(actor);
  if (!z.string().uuid().safeParse(body.driverId).success ||
      !z.string().uuid().safeParse(body.vehicleId).success || !body.itinerary) {
    throw new ValidationError([], 'Choisissez un chauffeur, un véhicule et un trajet.');
  }
  // Réexaminer le rattachement sous verrou, même si la recherche vient
  // d'aboutir. Une mutation de garage peut intervenir entre les deux appels.
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${body.driverId}::uuid FOR UPDATE`;
  const driver = await tx.user.findFirst({ where: { ...scope, id: body.driverId },
    select: { id: true, garageId: true, isVerified: true } });
  if (!driver) throw new NotFoundError('Chauffeur actif introuvable dans ce périmètre.');
  if (verifiedOnly && !driver.isVerified) throw new ForbiddenError('Identité du chauffeur à vérifier.');
  if (body.arrivalGarageId || (body.departureGarageId && body.departureGarageId !== driver.garageId)) {
    throw new ForbiddenError('Sélectionnez les zones de trajet du chauffeur.');
  }
  return driver;
}
