import { NotFoundError, ValidationError } from '../../utils/errors.js';

// Un seul calcul pour l'aperçu et la publication groupée. Toujours relire les
// zones et les durées de la ligne côté serveur, y compris pour le sens inverse.
export async function catalogueDraft(db, lineId, reverse = false) {
  let id = lineId;
  if (reverse) {
    const source = await db.transitLine.findUnique({ where: { id } });
    if (!source) throw new NotFoundError('Ligne introuvable');
    // Le sens opposé peut avoir d'autres arrêts. Ne jamais faire circuler
    // fictivement un bus à contresens sur la ligne d'origine.
    const opposite = await db.transitLine.findFirst({ where: {
      operator: source.operator, number: source.number, direction: source.direction === 'aller' ? 'retour' : 'aller',
    }, select: { id: true } });
    if (!opposite) throw new ValidationError([], 'Le sens inverse manque au catalogue. Désactivez le retour ou faites enregistrer cette ligne.');
    id = opposite.id;
  }
  const line = await db.transitLine.findUnique({
    where: { id },
    include: { stops: { include: { zone: true }, orderBy: { order: 'asc' } } },
  });
  if (!line) throw new NotFoundError('Ligne introuvable');
  if (line.stops.length < 2) throw new ValidationError([{ path: 'line', message: 'Ligne sans arrêts' }]);

  // Les durées importées restent utilisables uniquement tant que le sens
  // et la séquence des zones coïncident avec le catalogue actuel.
  const times = line.metadata?.timedStops;
  const timed = Array.isArray(times) && times.length === line.stops.length &&
    times.every((s, i) => s.zoneId === line.stops[i].zoneId && Number.isInteger(s.offsetMinutes) &&
      (i === 0 ? s.offsetMinutes === 0 : s.offsetMinutes > times[i - 1].offsetMinutes));
  const stops = line.stops.map((s, i) => ({
    zoneId: s.zoneId,
    name: s.label || s.zone.displayName || s.zone.name,
    // Estimation grossière, ajustable. Une ligne d'opérateur commence à l'ordre 1,
    // mais le premier arrêt doit rester à 0 minute pour que le départ soit accepté.
    offsetMinutes: timed ? times[i].offsetMinutes : i * 3,
  }));

  return {
    transitLineId: line.id,
    estimated: !timed,
    departureZoneId: line.stops[0].zoneId,
    arrivalZoneId: line.stops.at(-1).zoneId,
    departureCity: line.stops[0].zone.city || stops[0].name,
    arrivalCity: line.stops.at(-1).zone.city || stops.at(-1).name,
    itinerary: { serviceType: 'shuttle', lineNumber: line.number, stops },
  };
}
