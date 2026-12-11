import { Router } from 'express';
import multer from 'multer';
import path from 'node:path';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { authenticate } from '../../middlewares/auth.middleware.js';
import { requireRoles } from '../../middlewares/rbac.middleware.js';
import { env } from '../../config/env.js';
import * as uploadController from './upload.controller.js';

const storage = multer.diskStorage({
  destination: env.UPLOAD_LOCAL_DIR,
  filename: (_req, file, callback) => {
    callback(null, `${randomUUID()}${path.extname(file.originalname)}`);
  }
});

const upload = multer({
  storage,
  limits: { fileSize: 150 * 1024 * 1024 }
});

const HELP_AUDIO_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../public/help-audio');
fs.mkdirSync(HELP_AUDIO_DIR, { recursive: true });

const helpAudioStorage = multer.diskStorage({
  destination: (_req, _file, cb) => cb(null, HELP_AUDIO_DIR),
  filename: (_req, file, cb) => cb(null, `${randomUUID()}${path.extname(file.originalname)}`),
});
const helpAudioUpload = multer({
  storage: helpAudioStorage,
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => cb(null, /^audio\//.test(file.mimetype)),
});

export const uploadRouter = Router();

uploadRouter.use(authenticate);
uploadRouter.post('/parcel-photo', uploadController.uploadBase64);
uploadRouter.post('/parcel-video', uploadController.uploadBase64);
uploadRouter.post('/parcel-audio', uploadController.uploadBase64);
uploadRouter.post('/bid-audio', requireRoles('driver'), uploadController.uploadBase64);
uploadRouter.post('/base64', uploadController.uploadBase64);
uploadRouter.post('/', upload.single('file'), uploadController.uploadMultipart);
uploadRouter.post(
  '/help-audio',
  requireRoles('super_admin', 'admin'),
  helpAudioUpload.single('file'),
  (req, res) => {
    if (!req.file) return res.status(400).json({ status: 400, message: 'Fichier audio requis' });
    res.status(201).json({
      status: 201,
      message: 'Audio enregistré',
      data: { url: `/api/v1/public/help-audio/${req.file.filename}` },
    });
  }
);
