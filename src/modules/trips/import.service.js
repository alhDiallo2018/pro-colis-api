import { csvRows } from '../experience/imports.js';
import { prisma } from '../../config/prisma.js';
import { ValidationError } from '../../utils/errors.js';
import { registeredTransport } from './live.service.js';
import { normalizeItinerary } from './itinerary.js';
import { rememberRoute, templateData } from './templates.service.js';

const invalid = (message, line) => {
  throw new ValidationError([{ path: line ? `file.${line}` : 'file', message }], line ? `Ligne ${line} : ${message}` : message);
};
const key = value => String(value).normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim().toLowerCase();

/** Une ligne CSV par arrêt ; les lignes de même numéro composent un trajet. */
export function parseShuttleCsv(buffer) {
  if (!buffer?.length || buffer.length > 128 * 1024) invalid('Choisissez un CSV non vide de 128 Ko maximum');
  return parseShuttleRows(csvRows(buffer.toString('utf8')));
}

function parseShuttleRows(rows) {
  if (rows.length < 3 || rows.length > 51) invalid('Le fichier doit contenir un en-tête puis 2 à 50 arrêts');
  const aliases = { ligne: 'lineNumber', linenumber: 'lineNumber', zone: 'zone', zoneid: 'zone', arret: 'zone', minutes: 'offsetMinutes', offsetminutes: 'offsetMinutes' };
  const headers = rows[0].map(h => aliases[key(h).replace(/[\s_]/g, '')]);
  if (headers.length !== 3 || new Set(headers).size !== 3 || headers.some(h => !h)) {
    invalid('Colonnes attendues : ligne, zone, minutes');
  }
  const groups = new Map();
  for (const [index, row] of rows.slice(1).entries()) {
    const line = index + 2;
    if (row.length !== headers.length) invalid('Chaque arrêt doit avoir exactement trois colonnes', line);
    const data = Object.fromEntries(headers.map((h, i) => [h, row[i]]));
    if (!data.lineNumber || data.lineNumber.length > 40 || !data.zone || data.zone.length > 160 || !/^\d+$/.test(data.offsetMinutes)) {
      invalid('Ligne, zone et durée entière en minutes requises', line);
    }
    const stop = { zone: data.zone, offsetMinutes: Number(data.offsetMinutes), line };
    const stops = groups.get(data.lineNumber) ?? [];
    // Ne pas trier silencieusement : le fichier exprime le sens de circulation.
    if ((!stops.length && stop.offsetMinutes !== 0) ||
        (stops.length && stop.offsetMinutes <= stops.at(-1).offsetMinutes) || stop.offsetMinutes > 43200) {
      invalid('Les minutes doivent commencer à 0 et augmenter à chaque arrêt (maximum 43200)', line);
    }
    stops.push(stop);
    if (stops.length > 40) invalid('40 arrêts maximum par ligne', line);
    groups.set(data.lineNumber, stops);
  }
  for (const stops of groups.values()) if (stops.length < 2) invalid('Chaque ligne doit comporter au moins deux arrêts', stops[0].line);
  return [...groups].map(([lineNumber, stops]) => ({ lineNumber, stops }));
}

export async function previewShuttleImport(actor, buffer, db = prisma) {
  const groups = Array.isArray(buffer) ? parseShuttleRows(buffer) : parseShuttleCsv(buffer);
  const transport = await registeredTransport(actor.id, undefined, db);
  if (transport.serviceType !== 'shuttle') invalid('Un véhicule de type navette / bus est requis pour cet import');
  if (!(Number(transport.capacity) > 0)) invalid('Renseignez la capacité du véhicule dans le profil');
  const plans = [];
  for (const { lineNumber, stops } of await resolveShuttles(groups, db)) {
    const source = { departureZoneId: stops[0].zoneId, arrivalZoneId: stops.at(-1).zoneId,
      availableWeight: Number(transport.capacity), departureAt: new Date() };
    const itinerary = await normalizeItinerary({ serviceType: 'shuttle', lineNumber, stops }, source, db);
    plans.push({ ...source, driverId: actor.id, metadata: { itinerary } });
  }
  return plans;
}

export async function importShuttleRoutes(actor, buffer) {
  return prisma.$transaction(async tx => {
    // Même verrou et même empreinte que le carnet existant : un double envoi
    // ou la reprise après coupure ne crée jamais deux fois le même itinéraire.
    await tx.$queryRaw`SELECT id FROM users WHERE id = ${actor.id}::uuid FOR UPDATE`;
    const plans = await previewShuttleImport(actor, buffer, tx);
    const templates = [];
    for (const plan of plans) templates.push(await rememberRoute(tx, plan));
    await tx.auditLog.create({ data: { actorId: actor.id, actorRole: actor.role,
      action: 'route.templates.import', entityType: 'route_template', afterData: { count: templates.length } } });
    return templates;
  }, { timeout: 20000 });
}

export const shuttleImportPreview = plans => plans.map(plan => ({ data: templateData(plan) }));


// Résoudre les noms une seule fois pour tout le fichier. Une zone inconnue
// ou ambiguë reste une erreur explicite, jamais un nouvel arrêt implicite.
async function resolveShuttles(groups, db) {
  if (!groups.length) return [];
  const zones = await db.zone.findMany({ where: { isActive: true }, select: { id: true, name: true, displayName: true } });
  const resolved = [];
  for (const group of groups) {
    const stops = group.stops.map(stop => {
      // Un UUID évite les homonymes. Un libellé n’est accepté que s’il désigne
      // exactement une zone : aucune géolocalisation approximative à l’import.
      const matches = zones.filter(z => z.id.toLowerCase() === stop.zone.toLowerCase() ||
        key(z.name) === key(stop.zone) || (z.displayName && key(z.displayName) === key(stop.zone)));
      if (matches.length !== 1) invalid(matches.length ? 'Zone ambiguë : utilisez son identifiant UUID' : `Zone introuvable : ${stop.zone}`, stop.line);
      return { zoneId: matches[0].id, name: matches[0].displayName || matches[0].name, offsetMinutes: stop.offsetMinutes };
    });
    if (new Set(stops.map(s => s.zoneId)).size !== stops.length) invalid('Arrêt répété sur la ligne ' + group.lineNumber);
    resolved.push({ lineNumber: group.lineNumber, stops });
  }
  return resolved;
}

export async function importOperatorLines(actor, input, { operator, direction }, preview) {
  if (!['ddd', 'aftu'].includes(operator) || !['aller', 'retour'].includes(direction)) {
    invalid('Choisissez un réseau et un sens.');
  }
  const groups = Array.isArray(input) ? parseShuttleRows(input) : parseShuttleCsv(input);
  if (groups.some(group => group.lineNumber.length > 20)) invalid('Numéro de ligne limité à 20 caractères.');
  return prisma.$transaction(async tx => {
    // La clé unique réseau + numéro + sens est globale. Ne jamais attribuer
    // une ligne publique ou celle d'un autre opérateur au compte importateur.
    if (!preview) {
      // La ligne appartient au catalogue commun. Deux opérateurs peuvent
      // envoyer le même fichier simultanément. Attendre la fin du premier
      // import avant de rechercher les numéros déjà présents.
      const scope = 'transit-import:' + operator + ':' + direction;
      await tx.$queryRaw`SELECT 1 AS locked FROM pg_advisory_xact_lock(hashtext(${scope}))`;
    }
    const known = await tx.transitLine.findMany({
      where: { operator, direction, number: { in: groups.map(g => g.lineNumber), mode: 'insensitive' } },
      select: { number: true, origin: true, destination: true }
    });
    const registered = new Map(known.map(line => [key(line.number), line]));
    const pending = groups.filter(g => !registered.has(key(g.lineNumber)));
    if (new Set(pending.map(g => key(g.lineNumber))).size !== pending.length) invalid('Numéro de ligne répété.');
    const resolved = await resolveShuttles(pending, tx);
    const templates = known.map(line => ({ ...line, existing: true }));
    for (const { lineNumber: number, stops } of resolved) {
      const origin = stops[0].name, destination = stops.at(-1).name;
      const name = (origin + ' → ' + destination).slice(0, 120);
      if (!preview) await tx.transitLine.create({ data: {
        operator, direction, number, name, origin, destination, operatorUserId: actor.id,
        source: 'operator-import', metadata: { timedStops: stops },
        stops: { create: stops.map((s, i) => ({ order: i + 1, label: s.name, zoneId: s.zoneId })) }
      } });
      templates.push({ number, origin, destination, existing: false, stops });
    }
    if (!preview) await tx.auditLog.create({ data: { actorId: actor.id, actorRole: actor.role,
      action: 'shuttle.lines.import', entityType: 'transit_line',
      afterData: { operator, direction, created: resolved.length, skipped: known.length } } });
    return templates;
  }, { timeout: 20000 });
}
