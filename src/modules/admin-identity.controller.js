import { z } from 'zod';
import { prisma } from '../config/prisma.js';
import { ok } from '../utils/api-response.js';
import { getPagination, paginationMeta } from '../utils/pagination.js';
import { ConflictError, ValidationError } from '../utils/errors.js';
import { handle, parse } from '../utils/checked-endpoint.js';
import { checkImages } from './identity/files.js';
import { catalogue, driverScope, mutate, order, ownerSelect, present } from './identity/service.js';

const filters = z.object({
  status: z.enum(['pending', 'approved', 'rejected']).optional(),
  search: z.string().trim().max(100).optional(),
  page: z.coerce.number().int().positive().max(1000000).optional(),
  limit: z.coerce.number().int().positive().optional()
});

// handle intercepte les exceptions, journalise l'action et neutralise le cache.
export const listIdentityVerifications = handle('identity.adminList', async (req, res) => {
  const params = parse(filters, req.query);
  const { page, limit, skip } = getPagination(params);
  const user = driverScope(req.user);
  if (params.search) user.OR = ['fullName', 'phone'].map(key => ({
    [key]: { contains: params.search, mode: 'insensitive' }
  }));
  // Les compteurs portent sur la recherche, la pagination sur l'onglet courant.
  const [types, counts, rows] = await prisma.$transaction([
    catalogue(prisma),
    prisma.identityVerification.groupBy({ by: ['status'], where: { user }, _count: true }),
    prisma.identityVerification.findMany({
      where: { user, status: params.status }, skip, take: limit,
      include: { user: { select: ownerSelect }, reviewer: { select: { fullName: true } } },
      orderBy: [{ updatedAt: 'desc' }, ...order]
    })
  ], { isolationLevel: 'RepeatableRead' });
  const summary = { total: 0, pending: 0, approved: 0, rejected: 0 };
  for (const group of counts) {
    summary[group.status] = group._count;
    summary.total += group._count;
  }
  const total = params.status ? summary[params.status] : summary.total;
  return ok(res, {
    data: {
      verifications: rows.map(row => present(row, types)), summary,
      canReview: ['admin', 'super_admin', 'support'].includes(req.user.role),
      canDelete: ['super_admin', 'support'].includes(req.user.role)
    },
    meta: paginationMeta({ page, limit, total })
  });
});

function review(action, status) {
  return handle('identity.' + action, async (req, res) => {
    const field = status === 'rejected' ? 'reason' : 'message';
    const feedback = status === 'approved' ? null : parse(
      z.string().trim().min(status === 'pending' ? 5 : 1).max(1000), req.body?.[field]
    );
    const result = await mutate(req, action, async (tx, existing, types) => {
      const item = present(existing, types);
      // Une demande de complément attend une nouvelle image. Une deuxième
      // décision sur la même version doit échouer, même depuis un autre poste.
      if (existing.status !== 'pending' || item.needsInfo) {
        throw new ConflictError('Pièce déjà traitée. Attendez un nouvel envoi.');
      }
      if (status === 'approved' && !item.canApprove) {
        throw new ValidationError([], 'Seule une pièce active et complète peut être approuvée.');
      }
      if (status === 'approved') await checkImages(existing);
      const row = await tx.identityVerification.update({
        where: { id: existing.id },
        data: {
          status, rejectionReason: feedback, reviewedBy: req.user.id, reviewedAt: new Date(),
          updatedAt: new Date(Math.max(Date.now(), existing.updatedAt.getTime() + 1))
        }
      });
      return { row, notify: (doc, justVerified) => {
        if (status === 'approved') return {
          type: 'identity_approved', title: justVerified ? 'Dossier validé' : 'Pièce approuvée',
          body: 'Pièce approuvée — ' + doc.label + '.' + (justVerified ? ' Toutes les pièces obligatoires sont validées.' : '')
        };
        return {
          type: status === 'rejected' ? 'identity_rejected' : 'identity_request_info',
          title: status === 'rejected' ? 'Pièce refusée' : 'Complément demandé',
          body: doc.label + ' — ' + feedback
        };
      } };
    });
    return ok(res, { message: 'Décision enregistrée.', data: { verification: result.item, isVerified: result.isVerified } });
  });
}

export const approveIdentity = review('approve', 'approved');
export const rejectIdentity = review('reject', 'rejected');
export const requestInfoIdentity = review('requestInfo', 'pending');
