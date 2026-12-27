import { z } from 'zod';
import { prisma } from '../../config/prisma.js';
import { parse, handle } from '../../utils/checked-endpoint.js';
import { ok } from '../../utils/api-response.js';
import { ConflictError, ValidationError } from '../../utils/errors.js';
import { loadPaydunyaConfig } from '../../utils/paydunya-config.js';
import { membership, planFor } from './service.js';

const codeSchema = z.enum(['business', 'driver']);
const settings = z.object({
  enabled: z.boolean(),
  priceXof: z.number().int().min(0).max(999999999),
  durationDays: z.number().int().min(1).max(3650),
  revision: z.number().int().positive()
}).strict();

// handle fournit le try/catch commun avec journalisation de l'action,
// de l'identifiant de requête et de l'acteur, sans les secrets PayDunya.
export const mine = handle('membership.mine', async (req, res) =>
  ok(res, { data: { membership: await membership(req.user.id, planFor(req.user)) } }));

export const list = handle('membership.plans', async (req, res) => {
  const [plans, config, active] = await Promise.all([
    prisma.membershipPlan.findMany({ orderBy: { code: 'asc' } }),
    loadPaydunyaConfig(),
    prisma.membershipInvoice.findMany({
      where: { expiresAt: { gt: new Date() } }, distinct: ['userId', 'plan'], select: { plan: true, userId: true }
    })
  ]);
  return ok(res, { data: { minAmount: config.minAmount, plans: plans.map(plan => ({
    ...plan, subscribers: active.filter(row => row.plan === plan.code).length
  })) } });
});

export const update = handle('membership.update', async (req, res) => {
  const code = parse(codeSchema, req.params.code);
  const { revision, ...fields } = parse(settings, req.body);
  const config = await loadPaydunyaConfig(true);
  const minimum = Math.max(1, config.minAmount);
  if (fields.enabled && fields.priceXof < minimum) {
    throw new ValidationError([], 'Le minimum PayDunya est de ' + minimum + ' FCFA.');
  }
  // L'administrateur peut préparer un tarif à l'avance. Ne pas fermer les
  // accès gratuits tant que la passerelle d'encaissement n'est pas configurée.
  if (fields.enabled && !(config.masterKey && config.privateKey && config.token)) {
    throw new ValidationError([], 'Configurez PayDunya avant d’activer cette offre.');
  }
  const plan = await prisma.$transaction(async tx => {
    // Refuser un formulaire ancien au lieu d'écraser le tarif d'un autre administrateur.
    const changed = await tx.membershipPlan.updateMany({
      where: { code, revision }, data: { ...fields, revision: { increment: 1 } }
    });
    if (!changed.count) throw new ConflictError('Le tarif a changé. Actualisez la page.');
    const saved = await tx.membershipPlan.findUniqueOrThrow({ where: { code } });
    await tx.auditLog.create({ data: { actorId: req.user.id, actorRole: req.user.role,
      action: 'membership.update', entityType: 'membership_plan', afterData: saved, requestId: req.requestId } });
    return saved;
  });
  return ok(res, { data: { plan } });
});
