import { fail } from './api-response.js';
import { ValidationError, normalizeError } from './errors.js';

export function parse(schema, input) {
  const result = schema.safeParse(input);
  if (!result.success) throw new ValidationError(result.error.issues.map(issue => ({
    path: issue.path.join('.'), message: issue.message
  })), 'Vérifiez les informations saisies.');
  return result.data;
}

// Même gestion des erreurs pour les contrôleurs et les contrôles d'accès.
// Ne pas inclure les en-têtes d'authentification ou le corps dans le journal.
export const handle = (action, fn) => async (req, res, next) => {
  try {
    res.set('Cache-Control', 'private, no-store');
    return await fn(req, res, next);
  } catch (error) {
    const problem = normalizeError(error);
    const status = problem?.statusCode || 500;
    const log = { action, userId: req.user?.id, requestId: req.requestId, code: problem?.code };
    if (status >= 500) req.log.error({ ...log, err: error }, 'Échec du traitement');
    else req.log.warn(log, 'Demande refusée');
    return fail(res, { status, message: problem?.publicMessage || 'Opération impossible',
      code: problem?.code, details: problem?.details });
  }
};
