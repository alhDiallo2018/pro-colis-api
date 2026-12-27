import { matchesTransport } from '../src/utils/transport-search.js';

const ad = (operator, lineNumber, type, model, stops) => ({ transitLine: operator && { operator },
  metadata: { transport: { type, model }, itinerary: { lineNumber, stops: stops.map(name => ({ name })) } } });
const tata = ad('aftu', '45', 'bus', 'Minibus', ['Parcelles Assainies', 'Liberté 6']);
const ddd = ad('ddd', '145', 'bus', 'Bus', ['Ouakam', 'Palais 45']);
const taxi = ad(null, null, 'taxi_brousse', 'Peugeot', ['Dakar', 'Mbour']);

test.each([
  ['tata', [tata]], ['Tatas', [tata]], ['bus tata', [tata]], ['dem dik', [ddd]], ['Dem-Dikk', [ddd]], ['demdikk', [ddd]],
  ['DDD', [ddd]], ['45', [tata]], ['ligne 45', [tata]], ['145', [ddd]], ['liberte 6', [tata]], ['taxi-brousse', [taxi]],
  ['mbour', [taxi]], ['bus', [tata, ddd]], ['', [tata, ddd, taxi]], ['inconnu', []],
])('« %s »', (query, expected) => {
  expect([tata, ddd, taxi].filter(a => matchesTransport(a, query))).toEqual(expected);
});
test('une annonce sans trajet ne casse pas la recherche', () => {
  expect(matchesTransport({ metadata: null }, 'tata')).toBe(false);
});
