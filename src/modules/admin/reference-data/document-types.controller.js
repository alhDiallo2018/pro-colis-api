// CRUD referentiel des types de document (permis, carte grise, assurance...).
//
// `appliesTo` cible la population concernee ('driver', 'vehicle', 'user').
// Le front filtre la liste affichee a l'ecran selon le contexte.
import { z } from 'zod';
import {
  makeReferenceController,
  baseCreateSchema,
  baseUpdateSchema
} from './reference-data.service.js';

// Les photos sont gérées en galerie. Réserver leur code évite d'afficher
// une obligation qui ne serait jamais comptabilisée dans le dossier.
const code = z.string().trim().min(1).max(64).refine(value =>
  value.toLowerCase().replace(/[\s-]+/g, '_').replace(/[^a-z0-9_]/g, '') !== 'vehicle_photo',
  'Code réservé aux photos du véhicule'
);

const createSchema = baseCreateSchema.extend({
  code,
  appliesTo: z.enum(['driver', 'vehicle', 'user']),
  isRequired: z.boolean().optional()
});

const updateSchema = baseUpdateSchema.extend({
  code: code.optional(),
  appliesTo: z.enum(['driver', 'vehicle', 'user']).optional(),
  isRequired: z.boolean().optional()
});

const controller = makeReferenceController({
  entityType: 'document_type',
  modelName: 'documentType',
  createSchema,
  updateSchema,
  filterFields: ['appliesTo']
});

export const list = controller.list;
export const get = controller.get;
export const create = controller.create;
export const update = controller.update;
export const remove = controller.remove;
export const publicList = controller.publicList;
