import { prisma } from '../../config/prisma.js';
import { ok } from '../../utils/api-response.js';
import { handle, parse } from '../../utils/checked-endpoint.js';
import { discardImage, saveImage, sendImage } from './files.js';
import { catalogue, findDocument, mutate, order, present, requireVersion, saveSide, sides, version } from './service.js';

// Les contrôleurs passent tous par handle (try/catch, journal et réponse sans cache).
export const upload = handle('identity.upload', async (req, res) => {
  const key = await saveImage(req.file);
  let result;
  try {
    result = await mutate(req, 'upload', (tx, _, types) => saveSide(tx, types, req.user.id, req.body, key));
  } catch (error) {
    // La nouvelle image n'a pas été rattachée. Garder les fichiers précédents.
    await discardImage(key, req);
    throw error;
  }
  await Promise.all(result.removed.map(old => discardImage(old, req)));
  return ok(res, { message: 'Document enregistré.', data: { identity: result.item, isVerified: result.isVerified } });
});

export const status = handle('identity.status', async (req, res) => {
  const userId = req.user.id;
  const [types, rows, user] = await prisma.$transaction([
    catalogue(prisma),
    prisma.identityVerification.findMany({ where: { userId }, orderBy: order }),
    prisma.user.findUniqueOrThrow({ where: { id: userId }, select: { isVerified: true } })
  ], { isolationLevel: 'RepeatableRead' });
  const documents = rows.map(row => present(row, types));
  const required = types.filter(type => type.isRequired);
  const current = required.map(type => documents.find(doc => doc.documentType === type.code));
  const approvedCount = current.filter(doc => doc?.complete && doc.status === 'approved').length;
  const rejected = current.find(doc => doc?.status === 'rejected');
  return ok(res, { data: {
    status: user.isVerified ? 'approved' : rejected ? 'rejected' : 'pending',
    isVerified: user.isVerified, documentTypes: types, documents, approvedCount, requiredCount: required.length,
    identity: rejected ?? documents.find(doc => doc.needsInfo) ?? documents[0] ?? null
  } });
});

export const image = handle('identity.image', async (req, res) => {
  const row = await findDocument(prisma, req);
  requireVersion(row, parse(version, req.query.updatedAt));
  const side = parse(sides, req.params.side);
  return sendImage(res, side === 'front' ? row.documentFrontUrl : row.documentBackUrl);
});

export const remove = handle('identity.delete', async (req, res) => {
  const result = await mutate(req, 'delete', async (tx, row) => {
    await tx.identityVerification.delete({ where: { id: row.id } });
    return {
      row, removed: [row.documentFrontUrl, row.documentBackUrl],
      notify: req.user.role === 'driver' ? null : item => ({
        type: 'identity_deleted', title: 'Pièce supprimée',
        body: 'Document supprimé — ' + item.label + '. Consultez votre dossier pour vérifier les pièces à renvoyer.'
      })
    };
  });
  await Promise.all(result.removed.map(old => discardImage(old, req)));
  return ok(res, { message: 'Document supprimé.', data: { id: result.item.id, isVerified: result.isVerified } });
});
