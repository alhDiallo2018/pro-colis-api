import { offerFor, pendingInvoice, planLabel, saveInvoice, settleMembership } from './memberships/service.js'
import { channelOf, closedStatuses, engagedPayment, lockParcel, parcelAmount, requireOpen, requirePayer } from './parcels/payment.js'
import { createHash } from 'node:crypto'
import { prisma } from '../config/prisma.js'
import { env } from '../config/env.js'
import { ok, fail } from '../utils/api-response.js'
import { ValidationError, ForbiddenError, NotFoundError, ConflictError, normalizeError } from '../utils/errors.js'
import { sendNotificationEmail, sendNotificationSms, isBrevoConfigured } from '../utils/brevo.js'
import { calculateCommission, getCfaPerPoint, repayDebtFromPoints, repayDebtFromWallet } from '../utils/commission.js'
import {
  createInvoice as paydunyaCreateInvoice,
  confirmInvoice as paydunyaConfirmInvoice,
  verifyIpnHash
} from '../utils/paydunya.js'
import { loadPaydunyaConfig } from '../utils/paydunya-config.js'

function handle(action, fn) {
  return async (req, res) => {
    try {
      return await fn(req, res)
    } catch (error) {
      const normalized = normalizeError(error)
      req.log?.error?.(
        { error, action, userId: req.user?.id, requestId: req.requestId },
        `PayDunya endpoint failed: ${action}`
      )
      return fail(res, {
        status: normalized?.statusCode || 500,
        message:
          normalized?.publicMessage ||
          (env.NODE_ENV === 'production' ? 'Erreur paiement' : error.message),
        code: normalized?.code || 'INTERNAL_ERROR',
        details: normalized?.details || []
      })
    }
  }
}

function number(val, fallback = 0) {
  if (val === undefined || val === null || val === '') return fallback
  return Number(val)
}

async function getPaydunyaConfig() {
  // Création, confirmation et vérification IPN doivent toutes utiliser les
  // mêmes identifiants que le client PayDunya, y compris après une rotation.
  // Lire la configuration à jour avant le contrôle d’accès, même si le
  // cache a été rempli avant l’activation de PayDunya par l’administrateur.
  const config = await loadPaydunyaConfig(true)
  return config.masterKey && config.privateKey && config.token ? config : null
}

async function creditScore(tx, userId, points, token) {
  const cfaPerPoint = await getCfaPerPoint(tx)
  // La dette de commission est réglée en priorité sur les points achetés.
  const repayment = await repayDebtFromPoints(tx, { userId, points, cfaPerPoint })
  const netPoints = repayment.netPoints

  await tx.score.upsert({
    where: { userId },
    update: { points: { increment: netPoints }, totalEarned: { increment: netPoints }, lastUpdated: new Date() },
    create: { userId, points: netPoints, totalEarned: netPoints }
  })
  await tx.scoreTransaction.create({
    data: { userId, amount: points, type: 'purchase', source: 'paydunya', description: `Achat points via PayDunya (${token})`, metadata: { pointsRequested: points, netPoints, debtRepaid: repayment.debtRepaid } }
  })
  await tx.notification.create({
    data: {
      userId,
      type: 'score_credited',
      title: 'Points credites',
      body: `${netPoints} points ont ete ajoutes a votre compte via PayDunya.`,
      data: { points: netPoints, requested: points, debtRepaid: repayment.debtRepaid, token, source: 'paydunya' }
    }
  })
}

async function creditWallet(tx, userId, amount, token, type) {
  // 1. Crédit intégral sur le solde (la dette est réglée ensuite depuis le solde).
  const wallet = await tx.wallet.upsert({
    where: { userId },
    update: { balance: { increment: amount }, totalDeposited: { increment: amount }, lastActivityAt: new Date(), lastDepositAt: new Date() },
    create: { userId, balance: amount, totalDeposited: amount, lastDepositAt: new Date(), lastActivityAt: new Date() }
  })
  await tx.walletTransaction.create({
    data: {
      walletUserId: userId,
      type: 'deposit',
      amount,
      balanceBefore: number(wallet.balance) - amount,
      balanceAfter: number(wallet.balance),
      description: `Recharge via PayDunya (${token})`,
      origin: 'paydunya',
      status: 'completed'
    }
  })

  // 2. La dette de commission est réglée en priorité depuis le solde crédité.
  const repayment = await repayDebtFromWallet(tx, { userId, amount })
  const netAmount = repayment.netAmount

  await tx.notification.create({
    data: {
      userId,
      type: type === 'commission_debt' ? 'commission_paid' : 'wallet_recharged',
      title: type === 'commission_debt' ? 'Paiement de commission reçu' : 'Portefeuille rechargé',
      body: type === 'commission_debt'
        ? repayment.debtRepaid + ' FCFA de commissions réglées par PayDunya.' +
          (netAmount > 0 ? ' Surplus crédité au portefeuille · ' + netAmount + ' FCFA.' : '')
        : netAmount + ' FCFA ajoutés au portefeuille via PayDunya.',
      data: { amount: netAmount, requested: amount, debtRepaid: repayment.debtRepaid, token, source: 'paydunya' }
    }
  })
}

async function sendExternalNotification({ userId, type, title, body }) {
  if (isBrevoConfigured()) {
    const user = await prisma.user.findUnique({
      where: { id: userId },
      select: { email: true, phone: true }
    });
    if (user) {
      if (user.email) {
        sendNotificationEmail({ email: user.email, subject: title, message: body }).catch(() => {});
      }
      if (user.phone) {
        const smsContent = body.length > 300 ? `${title}: ${body.substring(0, 300)}...` : `${title}: ${body}`;
        sendNotificationSms({ phone: user.phone, message: smsContent, tag: type }).catch(() => {});
      }
    }
  }
}

async function creditDriverForParcel(tx, parcel, token) {
  const parcelPrice = parcelAmount(parcel)
  if (!parcelPrice || !parcel.assignedDriverId) return

  const commission = await calculateCommission(parcelPrice)
  const driverEarning = Math.max(0, parcelPrice - commission)

  if (driverEarning <= 0) return

  const wallet = await tx.wallet.upsert({
    where: { userId: parcel.assignedDriverId },
    update: { balance: { increment: driverEarning }, totalDeposited: { increment: driverEarning }, lastActivityAt: new Date(), lastDepositAt: new Date() },
    create: { userId: parcel.assignedDriverId, balance: driverEarning, totalDeposited: driverEarning, lastDepositAt: new Date(), lastActivityAt: new Date() }
  })
  await tx.walletTransaction.create({
    data: {
      walletUserId: parcel.assignedDriverId,
      type: 'deposit',
      amount: driverEarning,
      balanceBefore: Number(wallet.balance) - driverEarning,
      balanceAfter: Number(wallet.balance),
      parcelId: parcel.id,
      description: `Gain colis ${parcel.trackingNumber} (${driverEarning} FCFA, comm. ${commission} FCFA)`,
      origin: 'delivery',
      status: 'completed'
    }
  })
  await tx.notification.create({
    data: {
      userId: parcel.assignedDriverId,
      type: 'delivery_paid',
      title: 'Paiement recu',
      body: `+${driverEarning} FCFA pour le colis ${parcel.trackingNumber}. Commission: ${commission} FCFA.`,
      data: { parcelId: parcel.id, earning: driverEarning, commission }
    }
  })
  const admins = await tx.user.findMany({ where: { role: 'super_admin', status: 'active' }, select: { id: true } })
  await Promise.all(admins.map((a) =>
    tx.notification.create({
      data: {
        userId: a.id,
        type: 'admin_driver_credited',
        title: `PayDunya - ${parcel.trackingNumber}`,
        body: `Chauffeur credite (${driverEarning} FCFA). Commission: ${commission} FCFA.`,
        data: { parcelId: parcel.id, driverId: parcel.assignedDriverId, earning: driverEarning, commission }
      }
    })
  ))
}

export const createPaydunyaPayment = handle('paydunya.create', async (req, res) => {
  const config = await getPaydunyaConfig()
  if (!config) {
    throw new ValidationError([{ path: 'paydunya', message: 'PayDunya non configure' }])
  }

  const { type, parcelId, points, amount: rawAmount, debtId } = req.body
  const paymentType = type || 'parcel'
  if (!['parcel', 'score', 'wallet', 'penalty_debt', 'commission_debt', 'membership'].includes(paymentType)) {
    throw new ValidationError([{ path: 'body.type', message: 'Type de paiement invalide' }])
  }

  let amount
  let description = ''
  // Métadonnées renvoyées telles quelles par PayDunya (confirm + IPN) : servent à
  // rattacher le paiement à l'utilisateur/colis et à la réconciliation.
  const customData = {
    type: paymentType,
    userId: req.user.id,
    mode: config.mode || 'test',
    initiatedAt: new Date().toISOString()
  }

  let offer
  if (paymentType === 'membership') {
    offer = await offerFor(req.user, req.body)
    const pending = await pendingInvoice(req.user.id, offer)
    if (pending) return ok(res, { data: pending })
    amount = offer.priceXof
    customData.plan = offer.code
    customData.expectedAmount = amount
    description = planLabel(offer.code) + ' · ' + offer.durationDays + ' jours'
  } else if (paymentType === 'parcel') {
    if (!parcelId) throw new ValidationError([{ path: 'body.parcelId', message: 'Colis requis' }])
    const parcel = await prisma.$transaction(async tx => {
      const current = await lockParcel(tx, parcelId)
      requirePayer(current, req.user)
      await requireOpen(tx, current)
      if (channelOf(current) !== 'platform') throw new ConflictError('Choisissez PayDunya sur le colis avant de payer.')
      if (!current.assignedDriverId) throw new ConflictError('Attendez la confirmation du chauffeur.')
      return current
    })
    amount = parcelAmount(parcel)
    if (!(amount > 0)) {
      throw new ValidationError([{ path: 'body.parcelId', message: 'Montant du colis invalide' }])
    }
    customData.parcelId = parcelId
    customData.expectedAmount = amount
    description = `Paiement colis ${parcel.trackingNumber}`
  } else if (paymentType === 'score') {
    const pts = number(points || 0)
    if (!Number.isSafeInteger(pts) || pts <= 0) throw new ValidationError([{ path: 'body.points', message: 'Points invalides' }])
    // Le prix des points est calculé côté serveur (config `score.cfaPerPoint`) :
    // jamais à partir d'un montant fourni par le client.
    const cfaPerPoint = await getCfaPerPoint(prisma)
    amount = Math.round(pts * cfaPerPoint)
    customData.points = pts
    customData.expectedAmount = amount
    description = `Achat de ${pts} points`
  } else if (paymentType === 'commission_debt') {
    if (req.user.role !== 'driver') throw new ForbiddenError()
    const wallet = await prisma.wallet.findUnique({ where: { userId: req.user.id } })
    const due = Number(wallet?.commissionDebt ?? 0)
    if (due <= 0) throw new ConflictError('Aucune commission à régler.')
    amount = rawAmount == null ? due : Number(rawAmount)
    if (!Number.isSafeInteger(amount) || amount <= 0 || amount > due) {
      throw new ValidationError([], 'Le montant doit être compris entre 1 FCFA et la dette restante.')
    }
    customData.expectedAmount = amount
    description = 'Règlement des commissions chauffeur'
  } else if (paymentType === 'wallet') {
    const amt = number(rawAmount)
    if (!Number.isSafeInteger(amt) || amt <= 0) throw new ValidationError([{ path: 'body.amount', message: 'Montant invalide' }])
    amount = amt
    description = `Recharge portefeuille ${amt} FCFA`
  } else if (paymentType === 'penalty_debt') {
    if (!debtId) throw new ValidationError([{ path: 'body.debtId', message: 'Dette requise' }])
    const debt = await prisma.clientPenaltyDebt.findUnique({ where: { id: debtId } })
    if (!debt) throw new ValidationError([{ path: 'body.debtId', message: 'Dette introuvable' }])
    if (debt.userId !== req.user.id) throw new ForbiddenError('Cette dette ne vous appartient pas')
    const remaining = Number(debt.remaining)
    if (debt.status === 'paid' || remaining <= 0) {
      throw new ValidationError([{ path: 'body.debtId', message: 'Cette dette est déjà réglée' }])
    }
    // Règlement partiel OU intégral : le montant demandé est borné par le
    // reliquat recalculé côté serveur. Le client ne peut jamais dépasser le
    // montant restant, ni fixer un montant arbitraire depuis le frontend.
    const requested = number(rawAmount)
    amount = requested > 0 ? requested : remaining
    if (amount > remaining) {
      throw new ValidationError([{ path: 'body.amount', message: `Le paiement ne peut pas dépasser le montant restant (${remaining} FCFA)` }])
    }
    customData.debtId = debtId
    customData.expectedAmount = amount
    description = `Règlement pénalité d'annulation ${debt.reference} (${amount} FCFA)`
  }

  // Lu depuis SystemConfig (`paydunya.minAmount`), avec repli sur `.env`.
  const paydunyaCfg = await loadPaydunyaConfig()
  const minAmount = paydunyaCfg.minAmount
  if (amount < minAmount) {
    throw new ValidationError([{ path: 'body.amount', message: `Le montant minimum est de ${minAmount} FCFA` }])
  }

  const user = await prisma.user.findUnique({ where: { id: req.user.id } })
  const baseUrl = env.PUBLIC_BASE_URL || `${req.protocol}://${req.get('host')}`

  let result = await paydunyaCreateInvoice({
    amount,
    description,
    customerName: user?.fullName || req.user.fullName,
    customerEmail: user?.email || null,
    customerPhone: user?.phone || req.user.phone,
    returnUrl: `${baseUrl}/api/v1/payments/paydunya/return`,
    cancelUrl: `${baseUrl}/api/v1/payments/paydunya/cancel` +
      (paymentType === 'parcel' ? '?parcelId=' + encodeURIComponent(parcelId) : '?type=' + paymentType + (offer ? '&plan=' + offer.code : '')),
    callbackUrl: `${baseUrl}/api/v1/payments/paydunya/ipn`,
    customData
  })

  if (offer) result = await saveInvoice(req.user.id, offer, result)
  return ok(res, {
    status: 201,
    message: 'Facture PayDunya creee',
    data: {
      token: result.token,
      paymentUrl: result.paymentUrl
    }
  })
})

export const confirmPaydunyaPayment = handle('paydunya.confirm', async (req, res) => {
  const config = await getPaydunyaConfig()
  if (!config) {
    throw new ValidationError([{ path: 'paydunya', message: 'PayDunya non configure' }])
  }

  const { token } = req.params
  if (!token) throw new ValidationError([{ path: 'token', message: 'Token requis' }])

  const result = await paydunyaConfirmInvoice(token)
  const payerId = (result.raw?.custom_data || result.customData)?.userId
  if (payerId && payerId !== req.user.id) throw new ForbiddenError()
  if (result.status === 'completed') result.status = await processCompletedPayment(result, token, req.log)

  return ok(res, {
    message: 'Statut paiement',
    data: { token, status: result.status, amount: result.amount, receiptUrl: result.receiptUrl, customer: result.customer }
  })
})

export const paydunyaIpn = handle('paydunya.ipn', async (req, res) => {
  const { data } = req.body
  if (!data) throw new ValidationError([{ path: 'data', message: 'Donnees IPN manquantes' }])

  const config = await getPaydunyaConfig()
  const masterKey = config?.masterKey || ''

  // Sécurité : l'IPN DOIT être signé. Un hash absent OU invalide est rejeté —
  // sinon une requête forgée pourrait créditer un wallet / valider un colis.
  if (!masterKey || !data.hash || !verifyIpnHash(masterKey, data.hash)) {
    return fail(res, { status: 403, message: 'Signature IPN invalide ou manquante', code: 'FORBIDDEN' })
  }

  if (data.status === 'completed') {
    const token = data.invoice?.token || ''
    // Pour les droits payants, relire la facture auprès de PayDunya. Une
    // notification ou une URL de retour seule ne peut pas activer un compte.
    if (data.custom_data?.type === 'membership' ||
        (token && await prisma.membershipInvoice.findUnique({ where: { token }, select: { token: true } }))) {
      if (!token) throw new ValidationError([], 'Référence de paiement manquante.')
      const verified = await paydunyaConfirmInvoice(token)
      if (verified.status === 'completed' && verified.customData?.type === 'membership')
        await processCompletedPayment(verified, token, req.log)
    } else {
      await processCompletedPayment(data, token, req.log)
    }
  }

  return ok(res, { message: 'IPN recu' })
})

function underpaymentError() {
  const err = new Error('Montant payé insuffisant')
  err.code = 'PAYDUNYA_UNDERPAYMENT'
  return err
}

function debtAlreadySettledError() {
  const err = new Error('Dette déjà réglée')
  err.code = 'DEBT_ALREADY_SETTLED'
  return err
}

export async function processCompletedPayment(result, token, reqLogger) {
  const raw = result.raw || result
  const cd = raw.custom_data || result.customData || {}
  const type = cd.type || 'parcel'
  const paidAmount = Math.round(Number(raw.invoice?.total_amount ?? raw.total_amount ?? result.amount ?? 0))
  const userId = cd.userId
  const exactAmount = Number(raw.invoice?.total_amount ?? raw.total_amount ?? result.amount)
  if (type === 'membership' && (result.status !== 'completed' || !Number.isSafeInteger(exactAmount) ||
      (raw.invoice?.currency && raw.invoice.currency !== 'XOF'))) return 'failed'

  if (!Number.isFinite(paidAmount) || paidAmount <= 0 || (type === 'parcel' && !cd.parcelId)) return 'failed'
  if (!token) {
    reqLogger?.warn?.({ type }, 'PayDunya: token manquant, complétion ignorée')
    return 'failed'
  }
  if (!userId) {
    reqLogger?.warn?.({ type }, 'PayDunya: userId manquant dans custom_data, complétion ignorée')
    return 'failed'
  }

  // Chemin rapide d'idempotence (lecture seule). La garantie réelle vient de la
  // contrainte unique sur `Payment.transactionId` posée dans la transaction.
  const existing = await prisma.payment.findUnique({ where: { transactionId: token } })
  if (existing) return existing.status

  try {
    // Émettre les alertes externes uniquement après validation de la
    // transaction, y compris lorsqu'un IPN et un retour navigateur coïncident.
    let notification
    const outcome = await prisma.$transaction(async (tx) => {
      // Sous-paiement : vérifié AVANT toute écriture, pour chaque flux dont le
      // montant attendu est connu côté serveur. Un montant insuffisant rejette
      // l'opération entière : aucun crédit, aucun statut « payé ».
      if (type === 'parcel' && cd.parcelId) {
        const parcel = await lockParcel(tx, cd.parcelId)
        // Le verrou peut avoir attendu un IPN concurrent du même jeton.
        const replay = await tx.payment.findUnique({ where: { transactionId: token } })
        if (replay) return replay.status
        const expected = parcelAmount(parcel)
        const changed = (parcel.paymentChannel || parcel.paymentMethod) && channelOf(parcel) !== 'platform'
        if (changed || parcel.senderId !== userId || parcel.status === 'cancelled' || parcel.cashCollectedAt ||
            closedStatuses.includes(parcel.paymentStatus) || await engagedPayment(tx, parcel)) {
          // Une facture PayDunya ouverte avant le passage au cash peut encore
          // être payée. Conserver la trace pour rapprochement sans recréditer
          // la course ni modifier un encaissement en cours de validation.
          const payment = await tx.payment.create({ data: {
            userId, amount: paidAmount, currency: 'XOF', transactionId: token,
            method: 'paydunya', status: 'processing',
            metadata: { source: 'paydunya', type, parcelId: parcel.id, reconciliation: true }
          } })
          if (changed && !closedStatuses.includes(parcel.paymentStatus) && parcel.status !== 'cancelled') {
            await tx.parcel.update({ where: { id: parcel.id }, data: { paymentStatus: 'processing' } })
          }
          const staff = await tx.user.findMany({ where: { role: { in: ['super_admin', 'support'] }, status: 'active' }, select: { id: true } })
          await tx.notification.createMany({ data: [...staff, { id: userId }].map(person => ({
            userId: person.id, type: 'payment_reconciliation', title: 'Paiement PayDunya à vérifier',
            body: 'Colis ' + parcel.trackingNumber + ' · règlement reçu après un changement. Ne payez pas à nouveau.',
            data: { parcelId: parcel.id, paymentId: payment.id }, priority: 'high'
          })) })
          return 'processing'
        }
        if (expected > 0 && paidAmount < expected) {
          reqLogger?.warn?.({ parcelId: cd.parcelId, paidAmount, expected }, 'PayDunya: sous-paiement colis rejeté')
          throw underpaymentError()
        }
      } else if (type === 'commission_debt') {
        if (!(Number(cd.expectedAmount) > 0) || paidAmount < Number(cd.expectedAmount)) throw underpaymentError()
      } else if (type === 'score' && cd.points) {
        const cfaPerPoint = await getCfaPerPoint(tx)
        const expected = Math.round(Number(cd.points) * cfaPerPoint)
        if (expected > 0 && paidAmount < expected) {
          reqLogger?.warn?.({ userId, paidAmount, expected, points: cd.points }, 'PayDunya: sous-paiement points rejeté')
          throw underpaymentError()
        }
      } else if (type === 'penalty_debt' && cd.debtId) {
        const debt = await tx.clientPenaltyDebt.findUnique({ where: { id: cd.debtId } })
        if (!debt) throw new NotFoundError('Dette introuvable')
        if (debt.status === 'paid' || Number(debt.remaining) <= 0) {
          reqLogger?.warn?.({ debtId: cd.debtId }, 'PayDunya: dette déjà réglée, règlement ignoré')
          throw debtAlreadySettledError()
        }
        // Sous-paiement : le client doit payer au moins le montant facturé
        // (`expectedAmount`, figé à la création). Le montant appliqué est de
        // toute façon borné au reliquat au moment du règlement.
        const expected = cd.expectedAmount != null ? Number(cd.expectedAmount) : Number(debt.remaining)
        if (expected > 0 && paidAmount < expected) {
          reqLogger?.warn?.({ debtId: cd.debtId, paidAmount, expected }, 'PayDunya: sous-paiement dette rejeté')
          throw underpaymentError()
        }
      }

      // Garde atomique d'idempotence : `transactionId` est unique. Un rejeu
      // concurrent lève P2002 et annule toutes les écritures de crédit.
      await tx.payment.create({
        data: {
          userId,
          parcelId: type === 'parcel' ? cd.parcelId || null : null,
          amount: paidAmount,
          currency: 'XOF',
          method: 'paydunya',
          status: 'completed',
          transactionId: token,
          completedAt: new Date(),
          metadata: { source: 'paydunya', token, type, ...(type === 'membership' ? { plan: cd.plan } : {}), ...(cd.debtId ? { debtId: cd.debtId } : {}) }
        }
      })

      if (type === 'membership') {
        notification = await settleMembership(tx, token, cd, exactAmount)
      } else if (type === 'parcel' && cd.parcelId) {
        const parcel = await tx.parcel.findUnique({ where: { id: cd.parcelId } })
        await tx.parcel.update({ where: { id: cd.parcelId }, data: {
          paymentStatus: 'completed', paymentMethod: 'paydunya', paymentChannel: 'platform',
          cashCollectionPoint: null, cashCollectedAt: null, cashCollectedAmount: null
        } })
        notification = await tx.notification.create({ data: {
          userId, parcelId: parcel.id, type: 'payment_completed', title: 'Paiement confirmé',
          body: 'Paiement PayDunya de ' + paidAmount + ' FCFA confirmé pour le colis ' + parcel.trackingNumber + '.',
          data: { parcelId: parcel.id, amount: paidAmount }
        } })

        if (parcel.status === 'delivered' && parcel.assignedDriverId) {
          await creditDriverForParcel(tx, parcel, token)
        }
        reqLogger?.info?.({ parcelId: cd.parcelId, amount: paidAmount, token }, 'PayDunya: parcel payment completed')
      } else if (type === 'score' && cd.points) {
        await creditScore(tx, userId, Number(cd.points), token)
        reqLogger?.info?.({ userId, points: cd.points }, 'PayDunya: score credited')
      } else if (type === 'wallet' || type === 'commission_debt') {
        // Même journal PayDunya pour les commissions et les recharges. Si la
        // dette a baissé entre-temps, le surplus reste au chauffeur.
        await creditWallet(tx, userId, paidAmount, token, type)
        reqLogger?.info?.({ userId, amount: paidAmount }, 'PayDunya: wallet credited')
      } else if (type === 'penalty_debt' && cd.debtId) {
        // Règlement partiel ou intégral de la pénalité client : aucune commission
        // chauffeur, aucun crédit wallet, aucune recette de livraison. Le reliquat
        // est recalculé côté serveur, ne peut jamais devenir négatif ni dépasser
        // le montant restant, et la garde conditionnelle rend chaque écriture
        // idempotente face à un rejeu IPN / une double facture.
        const debt = await tx.clientPenaltyDebt.findUnique({ where: { id: cd.debtId } })
        if (!debt) throw new NotFoundError('Dette introuvable')
        const applyAmount = Math.min(paidAmount, Number(debt.remaining))

        const decremented = await tx.clientPenaltyDebt.updateMany({
          where: { id: cd.debtId, remaining: { gte: applyAmount }, status: { not: 'paid' } },
          data: { remaining: { decrement: applyAmount } }
        })
        if (decremented.count === 0) throw debtAlreadySettledError()

        const updated = await tx.clientPenaltyDebt.findUnique({ where: { id: cd.debtId } })
        const nextRemaining = Number(updated.remaining)
        const finalStatus = nextRemaining === 0 ? 'paid' : 'partially_paid'
        await tx.clientPenaltyDebt.update({
          where: { id: cd.debtId },
          data: { status: finalStatus, settledAt: finalStatus === 'paid' ? new Date() : null }
        })

        notification = await tx.notification.create({ data: {
          userId, type: 'client_penalty_debt_paid',
          title: finalStatus === 'paid' ? 'Pénalité réglée' : 'Paiement partiel reçu',
          body: finalStatus === 'paid'
            ? `Votre pénalité de ${applyAmount} FCFA a été réglée.`
            : `Un paiement de ${applyAmount} FCFA a été appliqué. Reste ${nextRemaining} FCFA.`,
          data: { debtId: cd.debtId, amount: applyAmount, remaining: nextRemaining, token }
        } })
        reqLogger?.info?.({ userId, debtId: cd.debtId, amount: applyAmount, remaining: nextRemaining }, 'PayDunya: penalty debt settled (partial or full)')
      } else {
        throw new ValidationError([], 'Facture incomplète.')
      }
      return 'completed'
    })
    if (notification) {
      sendExternalNotification(notification).catch(error => {
        reqLogger?.warn?.({ error, userId, type }, 'PayDunya: notification externe indisponible')
      })
    }
    return outcome
  } catch (err) {
    if (err?.code === 'P2002') {
      const concurrent = await prisma.payment.findUnique({ where: { transactionId: token } })
      if (concurrent) return concurrent.status
      throw err
    }
    if (err?.code === 'PAYDUNYA_UNDERPAYMENT') {
      // Sous-paiement : rien n'est crédité, aucune écriture persistée. Le rejeu
      // de la même transaction échouera de nouveau sans crédit.
      return 'failed'
    }
    if (err?.code === 'DEBT_ALREADY_SETTLED') {
      // Dette déjà réglée par un autre règlement concurrent : le paiement en
      // double est annulé (rollback), aucun double règlement n'est persisté.
      reqLogger?.warn?.({ type }, 'PayDunya: dette déjà réglée, règlement ignoré')
      return 'failed'
    }
    throw err
  }
}

export const paydunyaReturn = handle('paydunya.return', async (req, res) => {
  const frontUrl = env.WEB_APP_URL
  const { token } = req.query

  if (!token) {
    return res.redirect(`${frontUrl}/client/colis?payment=cancelled`)
  }

  try {
    const result = await paydunyaConfirmInvoice(token)
    const cd = result.raw?.custom_data || result.customData || {}
    const type = cd.type || 'parcel'
    const redirectPath = type === 'membership'
      ? (cd.plan === 'driver' ? '/driver/parametres' : '/client/professionnel')
      : type === 'commission_debt' ? '/driver/dettes'
      : ['score', 'wallet'].includes(type) ? '/driver/points' : '/client/colis'

    if (type === 'membership' && result.status !== 'completed') return res.redirect(frontUrl + redirectPath + '?payment=pending')
    if (result.status === 'completed') {
      const status = await processCompletedPayment(result, token, req.log)
      if (status !== 'completed') {
        const path = type === 'parcel' && cd.parcelId ? '/client/colis/' + encodeURIComponent(cd.parcelId) : redirectPath
        return res.redirect(frontUrl + path + '?payment=pending')
      }

      if (type === 'parcel' && cd.parcelId) {
        return res.redirect(`${frontUrl}/client/colis/${cd.parcelId}?payment=success`)
      }
      if (type === 'membership') return res.redirect(frontUrl + redirectPath + '?payment=success')
      return res.redirect(`${frontUrl}${redirectPath}?payment=success&token=${encodeURIComponent(token)}`)
    }
  } catch (err) {
    req.log?.error?.({ err, token }, 'PayDunya return: confirm failed')
  }

  return res.redirect(`${frontUrl}/client/colis?payment=pending&token=${token}`)
})

export const paydunyaCancel = handle('paydunya.cancel', async (req, res) => {
  // Annuler le checkout ne modifie ni le colis ni le statut comptable.
  const id = String(req.query.parcelId || '')
  const path = /^[a-f0-9-]{36}$/i.test(id) ? '/client/colis/' + id
    : req.query.type === 'membership' ? (req.query.plan === 'driver' ? '/driver/parametres' : '/client/professionnel')
    : req.query.type === 'commission_debt' ? '/driver/dettes'
    : ['wallet', 'score'].includes(req.query.type) ? '/driver/points' : '/client/colis'
  return res.redirect(env.WEB_APP_URL + path + '?payment=cancelled')
})

// --- Callback de déboursement (API PUSH) ---
// PayDunya notifie le statut final d'un retrait ; `hash` = SHA-512 de la MasterKey.
// Doc : https://developers.paydunya.com/doc/FR/api_deboursement
//
// PayDunya envoie ce callback en application/x-www-form-urlencoded avec les
// données regroupées sous la clé `data`. L'ancien format « champs à plat »
// (hash/status/token au niveau racine) reste accepté.
//
// IMPORTANT : la clé `data` n'est PAS nécessairement un JSON déjà décodé. En
// production, `JSON.parse(data)` a échoué (INVALID_JSON) car la valeur reçue
// par Express est encore encodée (percent-encoding, parfois en double passe)
// ou se présente comme une query-string form-urlencoded. On décode donc dans
// l'ordre le format attendu, sans jamais faire confiance au contenu reçu : le
// payload est normalisé AVANT la vérification de signature, et un `data` qui
// ne se laisse pas décoder en objet est rejeté en 400.
function tryParseJsonObject(value) {
  try {
    const parsed = JSON.parse(value)
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null
  } catch {
    return null
  }
}

// Décodage d'un composant form-urlencoded : percent-encoding + '+' → espace.
// Retourne null si la chaîne contient une séquence '%' invalide.
function decodeFormComponent(value) {
  try {
    return decodeURIComponent(String(value).replace(/\+/g, ' '))
  } catch {
    return null
  }
}

// Interprète `data` comme une query-string form-urlencoded (hash=...&status=...).
function parseFormQuery(value) {
  try {
    const params = new URLSearchParams(String(value))
    const obj = {}
    for (const [key, val] of params.entries()) {
      if (!(key in obj)) obj[key] = val
    }
    return obj
  } catch {
    return null
  }
}

function normalizeDisburseCallbackPayload(body) {
  const source = body && typeof body === 'object' && !Array.isArray(body) ? body : {}
  const data = source.data

  if (data === undefined || data === null) {
    return { payload: source, error: null, format: 'flat' }
  }

  if (typeof data === 'object' && !Array.isArray(data)) {
    return { payload: data, error: null, format: 'object' }
  }

  if (typeof data !== 'string') {
    return { payload: null, error: 'INVALID_DATA', format: typeof data }
  }

  // 1. JSON directement lisible (objet déjà désérialisé côté serveur).
  const direct = tryParseJsonObject(data)
  if (direct) return { payload: direct, error: null, format: 'json' }

  // 2. JSON encodé en form-urlencoded (percent-encoding), puis éventuellement
  //    en double passe. C'est le cas réel observé en production.
  const once = decodeFormComponent(data)
  if (once !== null) {
    const onceParsed = tryParseJsonObject(once)
    if (onceParsed) return { payload: onceParsed, error: null, format: 'urlencoded-json' }
    const twice = decodeFormComponent(once)
    if (twice !== null) {
      const twiceParsed = tryParseJsonObject(twice)
      if (twiceParsed) return { payload: twiceParsed, error: null, format: 'double-urlencoded-json' }
    }
  }

  // 3. Query-string form-urlencoded directement sous `data` (hash=...&status=...).
  const query = parseFormQuery(data)
  if (query && typeof query === 'object' && query.hash !== undefined) {
    return { payload: query, error: null, format: 'query-string' }
  }

  return { payload: null, error: 'INVALID_JSON', format: 'unknown' }
}

export const paydunyaDisburseCallback = handle('paydunya.disburseCallback', async (req, res) => {
  const rawBody = req.body ?? {}
  // Les logs de production du 19/09/2026 montrent un POST form-urlencoded
  // contenant uniquement `data=` pendant get-invoice, avant toute transaction.
  // Acquitter cette sonde sans charger la config ni accéder à la base. La
  // signature reste obligatoire pour tout autre corps, même avec data vide.
  if (
    req.is('application/x-www-form-urlencoded') &&
    !Array.isArray(rawBody) &&
    Object.keys(rawBody).length === 1 &&
    rawBody.data === ''
  ) {
    req.log?.info?.({ requestId: req.requestId }, 'PayDunya disburse callback availability probe acknowledged')
    return ok(res, { message: 'Callback PayDunya disponible' })
  }

  const { verifyCallbackHash } = await import('../utils/paydunya-disburse.js')
  const { loadPaydunyaConfig } = await import('../utils/paydunya-config.js')
  const { finalizeWithdrawalSuccess, failWithdrawal } = await import('../utils/withdrawal-flow.js')

  const config = await loadPaydunyaConfig(true)
  const { payload: normalizedPayload, error: dataError, format: dataFormat } = normalizeDisburseCallbackPayload(rawBody)
  const payload = normalizedPayload ?? {}

  // --- DIAGNOSTIC TEMPORAIRE (à retirer après investigation) ---
  // Journalise uniquement le contenu NON-sensible du callback pour déterminer
  // la représentation exacte de `req.body.data` SANS en révéler la valeur.
  // Jamais de masterKey/privateKey/token/Authorization/cookies/credentials.
  // Le hash = SHA-512(masterKey) EST le secret du callback : on ne journalise
  // que sa longueur et le résultat de la comparaison, jamais sa valeur en clair.
  const hasData = rawBody.data !== undefined && rawBody.data !== null
  const rawDataString = typeof rawBody.data === 'string' ? rawBody.data : String(rawBody.data ?? '')
  const trimmedData = rawDataString.trim()
  const diagnosticBodyKeys = Object.keys(rawBody)
  const diagnosticContentType = String(req.get('content-type') ?? '')
  const diagnosticDataType = typeof rawBody.data
  const diagnosticDataKeys = hasData && !dataError ? Object.keys(payload) : null
  const diagnosticReceivedHashLength = String(payload.hash ?? '').length
  const diagnosticExpectedHashLength = createHash('sha512').update(config.masterKey).digest('hex').length
  const diagnosticHashMatches = verifyCallbackHash(payload.hash, config.masterKey)
  req.log?.info?.(
    {
      paydunyaDisburseCallbackDiagnostic: {
        requestId: req.requestId,
        contentType: diagnosticContentType,
        bodyKeys: diagnosticBodyKeys,
        dataType: diagnosticDataType,
        dataFormat,
        dataLength: rawDataString.length,
        dataFirstCharCode: rawDataString.length ? rawDataString.charCodeAt(0) : null,
        dataLastCharCode: rawDataString.length ? rawDataString.charCodeAt(rawDataString.length - 1) : null,
        dataFirstChar: rawDataString.length ? rawDataString[0] : null,
        dataLastChar: rawDataString.length ? rawDataString[rawDataString.length - 1] : null,
        dataLooksLikeJson:
          (trimmedData.startsWith('{') && trimmedData.endsWith('}')) ||
          (trimmedData.startsWith('[') && trimmedData.endsWith(']')),
        dataStartsWithPercentEncoding: rawDataString.startsWith('%'),
        dataStartsWithPlus: rawDataString.startsWith('+'),
        dataContainsPercent: rawDataString.includes('%'),
        dataContainsBraces: rawDataString.includes('{') || rawDataString.includes('}'),
        dataContainsHashKey: rawDataString.includes('hash'),
        dataKeys: diagnosticDataKeys,
        hashPresent: Boolean(payload.hash),
        hashReceivedLength: diagnosticReceivedHashLength,
        hashExpectedLength: diagnosticExpectedHashLength,
        hashMatches: diagnosticHashMatches,
        status: payload.status ?? null,
        withdrawMode: payload.withdraw_mode ?? null,
        amount: payload.amount ?? null,
        disburseId: payload.disburse_id ?? null,
        transactionId: payload.transaction_id ?? null,
        disburseTxId: payload.disburse_tx_id ?? null,
        updatedAt: payload.updated_at ?? null
      }
    },
    'PayDunya disburse callback diagnostic'
  )
  // --- FIN DIAGNOSTIC TEMPORAIRE ---

  if (dataError) {
    req.log?.warn?.({ requestId: req.requestId, dataError }, 'PayDunya disburse callback rejected: invalid data')
    return fail(res, { status: 400, message: 'Données callback PayDunya invalides', code: 'INVALID_CALLBACK_DATA' })
  }

  if (!verifyCallbackHash(payload.hash, config.masterKey)) {
    req.log?.warn?.({ requestId: req.requestId }, 'PayDunya disburse callback rejected: invalid hash')
    return fail(res, { status: 403, message: 'Signature invalide', code: 'FORBIDDEN' })
  }

  const token = String(payload.token ?? payload.disburse_invoice ?? '').trim()
  const withdrawal = token
    ? await prisma.withdrawal.findUnique({ where: { disburseToken: token } })
    : payload.disburse_id
      ? await prisma.withdrawal.findFirst({ where: { reference: String(payload.disburse_id) } })
      : null
  if (!withdrawal) return ok(res, { message: 'Transaction inconnue' })

  const status = String(payload.status ?? '').toLowerCase()
  if (status === 'success') {
    await finalizeWithdrawalSuccess(withdrawal.id, {
      transactionId: payload.transaction_id ?? null,
      providerRef: payload.disburse_tx_id ?? null
    })
  } else if (status === 'failed') {
    await failWithdrawal(withdrawal.id, 'Transaction refusée par l’opérateur (callback)')
  }
  return ok(res, { message: 'Callback traité' })
})

// --- Config PayDunya gérable par le super admin (SystemConfig "paydunya.*") ---
// Les clés sont des secrets financiers : masquées en lecture (4 derniers caractères).
const PAYDUNYA_CONFIG_FIELDS = ['masterKey', 'privateKey', 'token', 'mode', 'storeName', 'debitAccountNumber']
const PAYDUNYA_SECRET_FIELDS = ['masterKey', 'privateKey', 'token']

function maskSecret(value) {
  const v = String(value ?? '')
  if (!v) return ''
  return v.length <= 4 ? '****' : `****${v.slice(-4)}`
}

export const getPaydunyaAdminConfig = handle('paydunya.configGet', async (_req, res) => {
  const { loadPaydunyaConfig } = await import('../utils/paydunya-config.js')
  const cfg = await loadPaydunyaConfig(true)
  return ok(res, {
    message: 'Configuration PayDunya',
    data: {
      config: {
        masterKey: maskSecret(cfg.masterKey),
        privateKey: maskSecret(cfg.privateKey),
        token: maskSecret(cfg.token),
        mode: cfg.mode,
        storeName: cfg.storeName,
        debitAccountNumber: cfg.debitAccountNumber || '',
        configured: Boolean(cfg.masterKey && cfg.privateKey && cfg.token)
      }
    }
  })
})

export const updatePaydunyaAdminConfig = handle('paydunya.configUpdate', async (req, res) => {
  const { invalidatePaydunyaConfigCache, loadPaydunyaConfig } = await import('../utils/paydunya-config.js')

  const patch = {}
  for (const field of PAYDUNYA_CONFIG_FIELDS) {
    const value = req.body[field]
    if (value === undefined) continue
    // Une valeur masquée renvoyée telle quelle par l'écran admin est ignorée.
    if (PAYDUNYA_SECRET_FIELDS.includes(field) && String(value).startsWith('****')) continue
    patch[field] = String(value)
  }
  if (patch.mode && !['test', 'live'].includes(patch.mode)) {
    throw new ValidationError([{ path: 'body.mode', message: 'mode doit être "test" ou "live"' }])
  }
  if (Object.keys(patch).length === 0) {
    throw new ValidationError([{ path: 'body', message: 'Au moins un paramètre requis' }])
  }

  await prisma.$transaction([
    ...Object.entries(patch).map(([field, value]) =>
      prisma.systemConfig.upsert({
        where: { key: `paydunya.${field}` },
        update: { value, updatedBy: req.user.id, updatedAt: new Date() },
        create: { key: `paydunya.${field}`, value, updatedBy: req.user.id }
      })
    ),
    prisma.auditLog.create({
      data: {
        actorId: req.user.id,
        actorRole: req.user.role,
        action: 'paydunya.configUpdate',
        entityType: 'system_config',
        afterData: { keys: Object.keys(patch) }, // jamais les valeurs en clair dans l'audit
        ipAddress: req.ip,
        userAgent: req.headers['user-agent'],
        requestId: req.requestId
      }
    })
  ])

  invalidatePaydunyaConfigCache()
  const cfg = await loadPaydunyaConfig(true)
  return ok(res, {
    message: 'Configuration PayDunya mise à jour',
    data: {
      config: {
        masterKey: maskSecret(cfg.masterKey),
        privateKey: maskSecret(cfg.privateKey),
        token: maskSecret(cfg.token),
        mode: cfg.mode,
        storeName: cfg.storeName,
        debitAccountNumber: cfg.debitAccountNumber || '',
        configured: Boolean(cfg.masterKey && cfg.privateKey && cfg.token)
      }
    }
  })
})
