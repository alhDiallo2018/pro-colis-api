import { readFileSync } from 'node:fs';
import { unzipSync, strFromU8 } from 'fflate';
import request from 'supertest';
import { app } from '../src/app.js';
import { importPreview, readRows } from '../src/modules/experience/imports.js';
import { previewShuttleImport } from '../src/modules/trips/import.service.js';

const file = name => readFileSync(new URL('../public/outputs/procolis-imports/' + name, import.meta.url));

test.each(['colis.xlsx', 'colis.csv', 'navettes.xlsx', 'navettes.csv', 'kit-api.zip', 'procolis.mjs', 'ProColis.java', 'procolis.py', 'colis.json', 'LISEZ-MOI.md'])(
  'téléchargement public du modèle %s', async name => {
    const result = await request(app).get('/api/v1/public/examples/' + name).expect(200);
    expect(result.headers['content-disposition']).toContain(name);
    expect(Number(result.headers['content-length'])).toBe(file(name).length);
  }
);
test('le kit développeur contient les exemples diffusés séparément', () => {
  const zip = unzipSync(file('kit-api.zip'));
  for (const name of ['procolis.mjs', 'ProColis.java', 'procolis.py', 'colis.json', 'LISEZ-MOI.md']) {
    expect(strFromU8(zip[name])).toBe(file(name).toString());
  }
});
test('les deux modèles donnent les mêmes contacts, poids, adresse et email', async () => {
  const rows = [];
  for (const name of ['colis.xlsx', 'colis.csv']) {
    const preview = await importPreview(file(name), name, true);
    expect(preview.errors).toEqual([]);
    expect(preview.count).toBe(2);
    rows.push(preview.drafts.map(draft => draft.data));
  }
  expect(rows[0]).toEqual(rows[1]);
  expect(rows[0][1]).toMatchObject({ weight: 0.75, receiverPhone: '+221770000002' });
});
test('limites distinctes, compatibilité CSV sans en-tête et guillemets', async () => {
  const text = 'Exemple;770000001;"Livre; revue";2,5\n';
  const data = Buffer.from(text.repeat(200));
  const result = await importPreview(data, 'test.csv', true);
  expect(result.drafts).toHaveLength(200);
  expect(result.drafts[0]).toMatchObject({ line: 1, data: { description: 'Livre; revue', weight: 2.5 } });
  await expect(importPreview(data, 'test.csv')).rejects.toThrow();
  await expect(importPreview(Buffer.from(text.repeat(201)), 'test.csv', true)).rejects.toThrow();
});
test('les arrêts du modèle Excel et du CSV sont acceptés dans le même sens', async () => {
  const csv = await readRows(file('navettes.csv'), 'navettes.csv');
  const rows = await readRows(file('navettes.xlsx'), 'navettes.xlsx');
  expect(rows).toEqual(csv);
  const zones = rows.slice(1).map(([,name],i) => ({ id: '10000000-0000-4000-a000-00000000000'+i, name }));
  const db = { vehicle: { findFirst: async () => ({id: 'bus-test', type: 'bus', capacity: 30}) },
    zone: { findMany: async () => zones } };
  const [plan] = await previewShuttleImport({id:'driver'}, rows, db);
  expect(plan.metadata.itinerary.stops.map(stop => stop.offsetMinutes)).toEqual([0,15,35,50]);
});

test('une erreur de téléphone annule tout le lot et indique la ligne à corriger', async () => {
  const data = Buffer.from('Nom;Téléphone;Poids;Description\nAwa;+221 77 000 00 01;1;Sac\nModou;invalide;2;Livres');
  const result = await importPreview(data, 'test.csv', true);
  expect(result.drafts).toEqual([]);
  expect(result.errors).toEqual([{ line: 3, message: 'téléphone invalide' }]);
});
