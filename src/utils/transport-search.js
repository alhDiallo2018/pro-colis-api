// Recherche d'un transport comme on le dit : « tata », « dem dik », « 45 »,
// « Liberté 6 ». Les noms usuels viennent de l'opérateur de la ligne officielle.
const OPERATORS = { ddd: 'ddd demdikk dem dikk dakar', aftu: 'aftu tata' };
const TYPES = {
  bus: 'bus car navette', taxi_brousse: 'taxi brousse sept places', gp: 'gp', van: 'fourgonnette',
  truck: 'camion', tricycle: 'tricycle', motorcycle: 'moto tiak'
};
const IGNORED = new Set(['ligne', 'lignes', 'numero', 'no', 'le', 'la', 'les', 'de', 'du', 'des']);
const words = text => String(text ?? '').normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  .toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);

export function transportWords(ad) {
  const { itinerary, transport } = ad.metadata ?? {};
  return [...new Set(words([
    itinerary?.lineNumber, OPERATORS[ad.transitLine?.operator], TYPES[transport?.type], transport?.model,
    ...(itinerary?.stops ?? []).map(stop => stop.name)
  ].join(' ')))];
}

/** Un numéro seul reste exact : « 45 » ne renvoie ni la ligne 145 ni un arrêt. */
export function matchesTransport(ad, query) {
  const asked = words(query).filter(word => !IGNORED.has(word));
  if (!asked.length) return true;
  const hasDigit = word => /\d/.test(word);
  const all = transportWords(ad);
  const numbers = asked.every(hasDigit) ? words(ad.metadata?.itinerary?.lineNumber) : all;
  return asked.every(word => hasDigit(word)
    ? numbers.includes(word)
    : all.some(known => known.startsWith(word) || (word.length > 3 && word.endsWith('s') && known.startsWith(word.slice(0, -1)))));
}
