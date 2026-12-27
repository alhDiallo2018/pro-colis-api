import { Router } from 'express';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { requireRoles } from '../../middlewares/rbac.middleware.js';
import { ok } from '../../utils/api-response.js';
import { handle } from '../../utils/checked-endpoint.js';
import * as dispatch from './dispatch.service.js';

export const dispatchRouter = Router();
const client = [authenticate, requireRoles('client')];
const driver = [authenticate, requireRoles('driver')];
const base = '/client/parcels/:parcelId/dispatch';

dispatchRouter.get('/client/dispatch/active', ...client, handle('dispatch.active', async (req, res) =>
  ok(res, { data: await dispatch.active(req.user) })));
dispatchRouter.post(base, ...client, handle('dispatch.start', async (req, res) =>
  ok(res, { message: 'Recherche lancée', data: await dispatch.start(req.user, req.params.parcelId, req.body) })));
dispatchRouter.get(base, ...client, handle('dispatch.read', async (req, res) =>
  ok(res, { data: await dispatch.read(req.user, req.params.parcelId, { optional: req.query.optional === 'true' }) })));
dispatchRouter.post(`${base}/stop`, ...client, handle('dispatch.stop', async (req, res) =>
  ok(res, { message: 'Recherche arrêtée', data: await dispatch.stop(req.user, req.params.parcelId) })));
dispatchRouter.post(`${base}/publish`, ...client, handle('dispatch.publish', async (req, res) => {
  await dispatch.publish(req.user, req.params.parcelId);
  return ok(res, { message: 'Votre annonce est publiée' });
}));
dispatchRouter.post(`${base}/offers/:offerId/accept`, ...client, handle('dispatch.acceptCounter', async (req, res) =>
  ok(res, { message: 'Chauffeur trouvé', data: await dispatch.acceptCounter(req.user, req.params.parcelId, req.params.offerId) })));

dispatchRouter.get('/driver/dispatch-offers', ...driver, handle('dispatch.offers', async (req, res) =>
  ok(res, { data: await dispatch.driverOffers(req.user) })));
dispatchRouter.post('/driver/dispatch-offers/:offerId/respond', ...driver, handle('dispatch.respond', async (req, res) =>
  ok(res, { message: 'Réponse enregistrée', data: await dispatch.respond(req.user, req.params.offerId, req.body) })));
