import { prisma } from '../../config/prisma.js';
import { ConflictError, ForbiddenError, ValidationError } from '../../utils/errors.js';

export function planFor(user) {
  if (user.role === 'driver') return 'driver';
  if (user.role === 'client') return 'business';
  throw new ForbiddenError('Cette offre est réservée aux clients et aux chauffeurs.');
}

export const planLabel = code => code === 'business' ? 'Client professionnel' : 'Chauffeur Plus';

export async function membership(userId, code, db = prisma) {
  const [plan, latest] = await Promise.all([
    db.membershipPlan.findUniqueOrThrow({ where: { code } }),
    db.membershipInvoice.findFirst({
      where: { userId, plan: code, paidAt: { not: null }, expiresAt: { not: null } },
      orderBy: { expiresAt: 'desc' }, select: { expiresAt: true }
    })
  ]);
  const expiresAt = latest?.expiresAt ?? null;
  const paid = Boolean(expiresAt && expiresAt.getTime() > Date.now());
  // Le mode gratuit conserve l'échéance déjà payée. La validation du dossier
  // professionnel reste un contrôle indépendant dans tous les cas.
  return { ...plan, paid, expiresAt, active: !plan.enabled || paid };
}

export async function requireMembership(userId, code) {
  if (!(await membership(userId, code)).active) {
    throw new ForbiddenError('Un abonnement ' + planLabel(code) + ' actif est nécessaire.');
  }
}

export async function offerFor(user, body) {
  const code = planFor(user);
  if (body.plan !== code) throw new ForbiddenError('Cette offre ne correspond pas à votre compte.');
  if (code === 'business') {
    const profile = await prisma.businessProfile.findUnique({ where: { userId: user.id } });
    if (profile?.status !== 'approved') throw new ForbiddenError('Faites valider votre dossier avant de payer.');
  }
  const plan = await prisma.membershipPlan.findUniqueOrThrow({ where: { code } });
  if (!plan.enabled || plan.revision !== body.revision) {
    throw new ConflictError('Le tarif a changé. Actualisez votre espace avant de confirmer.');
  }
  if (body.amount != null || body.durationDays != null) {
    throw new ValidationError([], 'Seul le tarif défini par l’administrateur est accepté.');
  }
  return plan;
}

export async function saveInvoice(userId, offer, invoice) {
  if (!invoice.token || !invoice.paymentUrl) throw new Error('Facture d’abonnement incomplète');
  const { code: plan, priceXof, durationDays, revision } = offer;
  // Deux onglets peuvent revenir de PayDunya en même temps. Publier un seul
  // lien sous verrou, sans garder la transaction ouverte pendant l’appel HTTP.
  return prisma.$transaction(async tx => {
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${userId}::uuid FOR NO KEY UPDATE`;
    const pending = await pendingInvoice(userId, offer, tx);
    if (pending) return pending;
    await tx.membershipInvoice.create({ data: {
      userId, plan, priceXof, durationDays, revision, token: invoice.token, checkoutUrl: invoice.paymentUrl
    } });
    return invoice;
  });
}

export async function pendingInvoice(userId, offer, db = prisma) {
  // Une double validation rapprochée doit reprendre le même checkout.
  const invoice = await db.membershipInvoice.findFirst({
    where: { userId, plan: offer.code, revision: offer.revision, paidAt: null,
      createdAt: { gt: new Date(Date.now() - 60_000) }, checkoutUrl: { not: null } },
    orderBy: { createdAt: 'desc' }
  });
  return invoice ? { token: invoice.token, paymentUrl: invoice.checkoutUrl } : null;
}

export async function settleMembership(tx, token, cd, amount) {
  // Le prix et la durée ont été figés avant la redirection. Ni une modification
  // du tarif ni les champs reçus en retour ne doivent changer la période achetée.
  const invoice = await tx.membershipInvoice.findUnique({ where: { token } });
  if (!invoice || invoice.userId !== cd.userId || invoice.plan !== cd.plan ||
      amount !== invoice.priceXof || !Number.isSafeInteger(amount)) {
    throw new ValidationError([], 'Montant ou référence de l’abonnement incorrect.');
  }
  // Deux renouvellements distincts doivent se cumuler. Le même jeton est
  // dédoublonné par Payment.transactionId dans cette même transaction.
  // NO KEY UPDATE sérialise les paiements sans conflit avec les verrous de
  // clé étrangère que chaque insertion de paiement détient déjà sur users.
  await tx.$queryRaw`SELECT id FROM users WHERE id = ${invoice.userId}::uuid FOR NO KEY UPDATE`;
  const latest = await tx.membershipInvoice.findFirst({
    where: { userId: invoice.userId, plan: invoice.plan, expiresAt: { not: null } },
    orderBy: { expiresAt: 'desc' }, select: { expiresAt: true }
  });
  const paidAt = new Date();
  const start = Math.max(paidAt.getTime(), latest?.expiresAt.getTime() ?? 0);
  const expiresAt = new Date(start + invoice.durationDays * 86400000);
  await tx.membershipInvoice.update({ where: { token }, data: { paidAt, expiresAt, checkoutUrl: null } });
  return tx.notification.create({ data: {
    userId: invoice.userId, type: 'membership_paid', title: 'Abonnement confirmé',
    body: planLabel(invoice.plan) + ' valable jusqu’au ' + expiresAt.toLocaleDateString('fr-FR', { timeZone: 'Africa/Dakar' }) + '.',
    data: { plan: invoice.plan, expiresAt: expiresAt.toISOString() }
  } });
}
