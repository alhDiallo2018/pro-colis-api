import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import multer from 'multer';
import { env } from '../../config/env.js';
import { NotFoundError, ValidationError } from '../../utils/errors.js';
import { handle } from '../../utils/checked-endpoint.js';

// Le répertoire masqué est exclu du montage public express.static, même si
// l'attaquant connaît le nom du fichier. Ne jamais y utiliser le nom fourni.
const root = path.resolve(env.UPLOAD_LOCAL_DIR, '.identity');
const keyPattern = /^private:([a-f0-9-]{36})$/;
const receive = multer({ limits: { fileSize: 10 * 1024 * 1024, files: 1, fields: 6, fieldSize: 256 } }).single('file');

export const receiveImage = handle('identity.multipart', async (req, res, next) => {
  await new Promise((resolve, reject) => receive(req, res, error => {
    if (error) reject(new ValidationError([], 'Envoyez une seule image de 10 Mo maximum.'));
    else resolve();
  }));
  return next();
});

// Le type déclaré par le téléphone et l'extension ne sont pas fiables.
// Seuls ces formats matriciels sont servis au navigateur, jamais du HTML/SVG.
function imageType(bytes) {
  if (!bytes || bytes.length < 24) return null;
  if (bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')) &&
      bytes.toString('latin1', 12, 16) === 'IHDR') return 'image/png';
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return 'image/jpeg';
  if (bytes.toString('latin1', 0, 4) === 'RIFF' && bytes.toString('latin1', 8, 15) === 'WEBPVP8') return 'image/webp';
  return null;
}

export async function saveImage(file) {
  if (!imageType(file?.buffer)) throw new ValidationError([], 'Joignez une image JPEG, PNG ou WebP.');
  await fs.mkdir(root, { recursive: true, mode: 0o700 });
  const id = randomUUID();
  await fs.writeFile(path.join(root, id), file.buffer, { flag: 'wx', mode: 0o600 });
  return 'private:' + id;
}

export async function discardImage(key, req) {
  const match = keyPattern.exec(key);
  // Un ancien média public peut être partagé avec une autre fonctionnalité.
  if (!match) return;
  try {
    await fs.unlink(path.join(root, match[1]));
  } catch (error) {
    if (error.code !== 'ENOENT') req.log.error({ action: 'identity.cleanup', code: error.code,
      requestId: req.requestId }, 'Nettoyage du document impossible');
  }
}

function resolveFile(key) {
  const stored = keyPattern.exec(key);
  if (stored) return path.join(root, stored[1]);
  // Relecture des anciens dépôts locaux /upload et /upload/base64. Ne jamais
  // suivre une URL en réseau ni accepter de chemin arbitraire depuis la base.
  const legacy = /^(?:https?:\/\/[^/]+)?\/uploads\/((?:photo\/)?[a-f0-9-]{36}(?:\.[a-zA-Z0-9]{1,10})?)$/.exec(key);
  if (!legacy) throw new NotFoundError('Image indisponible. Demandez un nouvel envoi.');
  return path.join(env.UPLOAD_LOCAL_DIR, legacy[1]);
}

async function readImage(key) {
  let bytes;
  try {
    bytes = await fs.readFile(resolveFile(key));
  } catch (error) {
    if (error.code === 'ENOENT') throw new NotFoundError('Image indisponible.');
    throw error;
  }
  const mime = imageType(bytes);
  if (!mime) throw new NotFoundError('Format illisible.');
  return { mime, bytes };
}

// L'ancien circuit acceptait aussi une URL vide ou un média disparu. Vérifier
// les fichiers lors de la décision, même si le client n'a pas ouvert l'aperçu.
export async function checkImages(row) {
  try {
    await readImage(row.documentFrontUrl);
    if (row.documentType !== 'vehicle_photo') await readImage(row.documentBackUrl);
  } catch (error) {
    if (error instanceof NotFoundError) throw new ValidationError([], 'Image indisponible. Demandez un nouvel envoi.');
    throw error;
  }
}

export async function sendImage(res, key) {
  const { mime, bytes } = await readImage(key);
  return res.type(mime).send(bytes);
}
