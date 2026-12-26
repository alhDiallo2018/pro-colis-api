import { z } from 'zod';
import { prisma } from '../../config/prisma.js';
import { phoneSearchVariants } from '../../utils/phone-normalizer.js';
import { ok } from '../../utils/api-response.js';
import { NotFoundError, ConflictError } from '../../utils/errors.js';
import { handle, parse } from '../../utils/checked-endpoint.js';
import { HANDOVERABLE_PARCEL_STATUSES } from './handover.service.js';

export const lookup = handle('handover.lookup', async (req, res) => {
  const parcelId = parse(z.string().uuid(), req.body?.parcelId);
  const phone = parse(z.string().trim().max(30).transform(value => value.replace(/[\s()-]/g, ''))
    .pipe(z.string().regex(/^\+?\d{8,15}$/)), req.body?.phone);
  // Une mission en cours est requise pour éviter un annuaire de chauffeurs.
  const mission = await prisma.parcel.findFirst({
    where: { id: parcelId, assignedDriverId: req.user.id, deletedAt: null, status: { in: HANDOVERABLE_PARCEL_STATUSES } },
    select: { id: true }
  });
  if (!mission) throw new ConflictError('Ce colis ne peut plus être transféré.');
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
