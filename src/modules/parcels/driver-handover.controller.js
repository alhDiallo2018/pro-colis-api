import { z } from 'zod';
import { prisma } from '../../config/prisma.js';
import { phoneSearchVariants } from '../../utils/phone-normalizer.js';
import { ok } from '../../utils/api-response.js';
import { NotFoundError, ConflictError } from '../../utils/errors.js';
import { handle, parse } from '../../utils/checked-endpoint.js';
import { HANDOVERABLE_PARCEL_STATUSES } from './handover.service.js';

// Une mission en cours est requise pour éviter un annuaire de chauffeurs.
async function requireMission(parcelId, driverId) {
  const mission = await prisma.parcel.findFirst({
    where: { id: parcelId, assignedDriverId: driverId, deletedAt: null, status: { in: HANDOVERABLE_PARCEL_STATUSES } },
    select: { id: true }
  });
  if (!mission) throw new ConflictError('Ce colis ne peut plus être transféré.');
}

export const lookup = handle('handover.lookup', async (req, res) => {
  const parcelId = parse(z.string().uuid(), req.body?.parcelId);
  const phone = parse(z.string().trim().max(30).transform(value => value.replace(/[\s()-]/g, ''))
    .pipe(z.string().regex(/^\+?\d{8,15}$/)), req.body?.phone);
  await requireMission(parcelId, req.user.id);
  const phones = [...new Set([phone, ...phoneSearchVariants(phone),
    ...(/^\d{9}$/.test(phone) ? phoneSearchVariants('+221' + phone) : [])])];
  const drivers = await prisma.user.findMany({
    where: { phone: { in: phones }, id: { not: req.user.id }, role: 'driver', status: 'active', deletedAt: null },
    select: { id: true, fullName: true }, take: 2
  });
  if (!drivers.length) throw new NotFoundError('Aucun autre chauffeur actif ne correspond à ce numéro.');
  const [driver] = drivers;
  if (drivers.length > 1) throw new ConflictError('Plusieurs comptes correspondent à ce numéro. Vérifiez l’indicatif.');
  return ok(res, { data: { driver } });
});

// Début du numéro, avec ou sans l'indicatif du Sénégal.
function phoneStarts(digits) {
  const local = digits.replace(/^00/, '').replace(/^221(?=\d)/, '');
  return ['', '+', '221', '+221'].map(prefix => ({ phone: { startsWith: prefix + local } }));
}

/**
 * Propositions pendant la saisie (`q`), ou fiches à jour des favoris (`ids`).
 * Seule la fin du numéro est renvoyée : elle suffit à reconnaître un collègue.
 */
export const search = handle('handover.search', async (req, res) => {
  const { parcelId, q, ids } = parse(z.object({
    parcelId: z.string().uuid(),
    q: z.string().trim().max(60).default(''),
    ids: z.array(z.string().uuid()).max(30).default([])
  }), req.body ?? {});
  await requireMission(parcelId, req.user.id);
  // `%` et `_` sont des jokers SQL : ils ne doivent pas élargir la recherche.
  const text = q.replace(/[%_\\]/g, ' ').trim();
  const digits = text.replace(/\D/g, '');
  const byPhone = digits.length >= 2 && /^[+\d\s().-]+$/.test(text);
  const words = text.split(/\s+/).filter(Boolean).slice(0, 5);
  let match;
  if (ids.length) match = { id: { in: ids } };
  else if (byPhone) match = { OR: phoneStarts(digits) };
  else if (text.length >= 2) match = { AND: words.map(word => ({ fullName: { contains: word, mode: 'insensitive' } })) };
  else return ok(res, { data: { drivers: [] } });
  const drivers = await prisma.user.findMany({
    where: { AND: [match, { id: { not: req.user.id }, role: 'driver', status: 'active', deletedAt: null }] },
    select: { id: true, fullName: true, profilePhoto: true, phone: true, driverStatus: true, isVerified: true,
      vehicles: { where: { deletedAt: null }, orderBy: { createdAt: 'desc' }, take: 1, select: { type: true } } },
    // Les chauffeurs disponibles d'abord.
    orderBy: [{ driverStatus: { sort: 'asc', nulls: 'last' } }, { fullName: 'asc' }],
    take: ids.length ? 30 : 8
  });
  return ok(res, { data: { drivers: drivers.map(({ phone, vehicles, ...driver }) => ({
    ...driver, vehicleType: vehicles[0]?.type ?? null, phoneEnd: phone.slice(-2)
  })) } });
});

export const incoming = handle('handover.incoming', async (req, res) => {
  // Aucun indice sur le PIN ou le jeton QR ne doit être envoyé au destinataire.
  const handovers = await prisma.parcelHandover.findMany({
    where: { toDriverId: req.user.id, status: 'pending_pickup', parcel: { deletedAt: null, status: { in: HANDOVERABLE_PARCEL_STATUSES } } },
    select: { id: true, parcelId: true, initiatedAt: true, fromDriver: { select: { fullName: true } },
      parcel: { select: { trackingNumber: true } } },
    orderBy: { initiatedAt: 'desc' }
  });
  return ok(res, { data: { handovers } });
});
