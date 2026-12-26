import { lookup } from 'node:dns';
import { request } from 'node:https';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { ValidationError } from './errors.js';

export const activeSubscription = {
  active: true, scopes: { has: 'webhook.receive' }, webhookUrl: { not: null }, webhookSecret: { not: null },
  createdBy: { role: 'client', status: 'active', deletedAt: null, businessProfile: { is: { status: 'approved' } } }
};

export function checkedUrl(input) {
  let url;
  try { url = new URL(input); } catch { /* même message de validation pour toutes les URL non admises */ }
  if (!url || url.protocol !== 'https:' || url.username || url.password || url.port || url.hash ||
    !url.hostname.includes('.') || isIP(url.hostname) || url.hostname.includes(':') ||
    /(^|\.)(localhost|internal|local)\.?$/i.test(url.hostname) || input.length > 2048) {
    throw new ValidationError([], 'Indiquez une adresse HTTPS publique pour le webhook.');
  }
  return url;
}

// Valider les IP au moment de la connexion, sans seconde résolution DNS.
// Pas de redirection, pas de connexion réutilisée ni de destination privée.
function publicLookup(host, options, done) {
  lookup(host, { all: true }, (error, addresses) => {
    if (error) return done(error);
    if (!addresses.length || addresses.some(a => ipaddr.process(a.address).range() !== 'unicast')) {
      return done(new Error('Destination du webhook non publique.'));
    }
    if (options.all) return done(null, addresses);
    return done(null, addresses[0].address, addresses[0].family);
  });
}

export function postBusinessWebhook(input, { headers, signal, body }) {
  const url = checkedUrl(input);
  return new Promise((resolve, reject) => {
    const req = request(url, { method: 'POST', headers, signal, agent: false, lookup: publicLookup }, res => {
      const status = res.statusCode;
      res.destroy();
      resolve({ status, ok: status >= 200 && status < 300 });
    });
    req.on('error', reject);
    req.end(body);
  });
}
