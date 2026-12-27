import { z } from 'zod';
import { ValidationError } from './errors.js';

// L'administration reçoit les valeurs historiques même avant la première écriture.
// Une désactivation conserve l'adresse en base mais la retire de la réponse publique.
export const SOCIAL_DEFAULTS = {
  'social.facebook': { enabled: true, url: 'https://web.facebook.com/profile.php?id=61592124187728' },
  'social.instagram': { enabled: true, url: 'https://www.instagram.com/sendprocolis/' },
  'social.linkedin': { enabled: true, url: 'https://www.linkedin.com/company/135937717/' },
  'social.tiktok': { enabled: true, url: 'https://www.tiktok.com/@ocass.store3' },
  'social.youtube': { enabled: false, url: '' },
  'social.whatsapp': { enabled: false, url: '' },
  'social.custom': []
};

function httpsUrl(domains = []) {
  return z.string().trim().max(2048).refine((raw) => {
    try {
      const url = new URL(raw);
      if (!/^https:\/\//i.test(raw) || url.username || url.password || url.port) return false;
      return !domains.length || domains.some((host) => url.hostname === host || url.hostname.endsWith('.' + host));
    } catch {
      return false;
    }
  }, 'Adresse HTTPS invalide pour cette destination');
}

function socialLink(url, extra = {}) {
  return z.object({ ...extra, enabled: z.boolean(), url: z.union([z.literal(''), url]) })
    .strict().refine((entry) => !entry.enabled || entry.url, 'Adresse obligatoire pour activer le lien');
}

const network = (...domains) => socialLink(httpsUrl(domains));

// Accepter aussi un numéro international. Sans indicatif explicite on ne
// peut pas déduire le pays, donc ne pas construire de lien vers un inconnu.
const whatsappUrl = z.preprocess((input) => {
  if (typeof input !== 'string') return input;
  const compact = input.replace(/[\s().-]/g, '');
  const number = /^(?:\+|00)([1-9]\d{6,14})$/.exec(compact);
  return number ? 'https://wa.me/' + number[1] : input;
}, httpsUrl(['wa.me', 'whatsapp.com']));

// Les réseaux libres restent dans une seule clé autorisée. Leur nom ne
// peut pas masquer une plateforme dont le domaine est contrôlé ci-dessus.
const customLinks = z.array(socialLink(httpsUrl(), {
  name: z.string().trim().min(1).max(48)
})).max(40).superRefine((links, ctx) => {
  const names = new Set(Object.keys(SOCIAL_DEFAULTS).filter(key => key !== 'social.custom')
    .map(key => key.slice('social.'.length)));
  links.forEach(({ name }, index) => {
    const normalized = name.normalize('NFKC').toLowerCase().replace(/\s/g, '');
    if (names.has(normalized)) {
      ctx.addIssue({ code: 'custom', path: [index, 'name'], message: 'Ce réseau existe déjà.' });
    }
    names.add(normalized);
  });
});

const media = z.union([z.string().max(2048).regex(/^\/(?!\/)[^\s\\]+$/), httpsUrl()]);
const text = z.string().trim().min(1).max(2000);
const icon = z.string().regex(/^[a-z0-9_]{1,64}$/);
const tone = z.enum(['teal', 'amber', 'green', 'rose', 'indigo']);
const rows = (shape) => z.array(z.object(shape).strict()).min(1).max(40);
const cards = rows({ icon, tone, title: text, text });
const benefits = rows({ icon, text });
const place = text.max(100);
const count = z.number().int().min(1).max(3650);

function siteFields(schema, names) {
  return Object.fromEntries(names.map((name) => ['site.' + name, schema]));
}

// Seules ces clés publiques ont le droit de quitter SystemConfig. Les textes
// non personnalisés restent dans le site pour alléger la réponse mobile.
const schemas = {
  'social.facebook': network('facebook.com'),
  'social.instagram': network('instagram.com'),
  'social.linkedin': network('linkedin.com'),
  'social.tiktok': network('tiktok.com'),
  'social.youtube': network('youtube.com', 'youtu.be'),
  'social.whatsapp': socialLink(whatsappUrl),
  'social.custom': customLinks,
  'site.playStoreUrl': httpsUrl(['play.google.com']),
  'site.appStoreUrl': z.union([z.literal(''), httpsUrl(['apps.apple.com'])]),
  'site.mapUrl': z.union([z.literal(''), httpsUrl()]),
  'site.demoVideo': media,
  'site.demoPoster': media,
  'site.perks': benefits,
  'site.driverBenefits': benefits,
  'site.stats': rows({ icon, value: text, label: text, highlight: z.boolean().optional() }),
  'site.corridors': rows({ from: place, to: place, price: text, eta: text }),
  'site.simulation': rows({
    from: place, to: place, price: z.number().int().min(0).max(1000000000), trips: count
  }),
  'site.installSteps': rows({ title: text, text }),
  'site.refundDelays': rows({ icon, label: text, desc: text, delay: text }),
  // Les motifs de résiliation historiques n'ont qu'un titre.
  'site.termsTermination': rows({ icon, tone, title: text, text: z.string().trim().max(2000) }),
  'site.prohibited': rows({ label: text, desc: text }),
  ...siteFields(count, [
    'claimHours', 'ackHours', 'resolutionDays', 'appealDays', 'noticeDays'
  ]),
  ...siteFields(text, [
    'helpTitle', 'helpLead', 'paymentProvider', 'installTitle', 'installAccent', 'installLead',
    'installTagline', 'installStepsTitle', 'installTip', 'footerDescription', 'location', 'heroBadge', 'heroTitle', 'heroAccent', 'heroLead',
    'shipmentAction', 'driverAction', 'demoFrom', 'demoTo', 'demoDescription', 'howBadge',
    'howTitle', 'howLead', 'corridorBadge', 'corridorTitle', 'corridorLead', 'driverBadge',
    'driverTitle', 'driverLead', 'simulationTitle', 'simulationTotal', 'simulationCurrency',
    'pricingBadge', 'pricingTitle', 'pricingLead', 'ctaTitle', 'ctaLead', 'registerAction',
    'helpAction', 'courtCity', 'courtCountry', 'aboutTitle', 'aboutLead', 'aboutUpdated',
    'aboutParagraph1', 'aboutParagraph2', 'aboutParagraph3', 'aboutParagraph4', 'aboutParagraph5',
    'contactTitle', 'contactLead', 'contactUpdated', 'contactParagraph1', 'contactParagraph2',
    'claimsTitle', 'claimsLead', 'claimsUpdated', 'refundTitle', 'refundLead', 'refundUpdated',
    'paymentTitle', 'paymentLead', 'paymentUpdated', 'itemsTitle', 'itemsLead', 'itemsUpdated',
    'transportTitle', 'transportLead', 'transportUpdated', 'termsTitle', 'termsLead',
    'termsUpdated', 'privacyTitle', 'privacyLead', 'privacyUpdated', 'legalTitle', 'legalLead',
    'legalUpdated'
  ]),
  ...siteFields(cards, [
    'steps', 'pricing', 'aboutValues', 'aboutSteps', 'claimsInfoRequired', 'claimsProcessingDelays',
    'claimsReclamationCategories', 'refundAfterPickup', 'refundNonRefund', 'paymentMethods',
    'paymentSecurity', 'paymentFees', 'paymentDelays', 'paymentRefunds', 'itemsRegulated',
    'itemsConsequences', 'itemsPackaging', 'transportSenderObligations', 'transportForbidden',
    'transportDelays', 'transportCancel', 'termsServices', 'termsAccountRules',
    'termsUserObligations', 'termsCancellation', 'termsLimitations', 'privacyRecipients',
    'privacyDataCollected', 'privacyPurposes', 'privacyLegalBasis', 'privacyRetention',
    'privacySecurity', 'privacyRights', 'privacyCookies'
  ]),
  ...siteFields(z.array(text).min(1).max(40), [
    'refundBeforePickup', 'refundConditions', 'legalPurpose', 'legalOperation', 'legalRestrictions',
    'legalLiability', 'legalPayments', 'legalData', 'legalUsage', 'legalAccounts', 'legalDrivers',
    'legalRatings', 'legalWallet', 'legalChanges'
  ])
};

export const SITE_KEYS = Object.keys(schemas);

// Les deux chemins d'écriture (individuel et batch) valident avant transaction.
export function validateSiteSetting(key, value) {
  if (!Object.hasOwn(schemas, key)) return value;
  const result = schemas[key].safeParse(value);
  if (!result.success) {
    throw new ValidationError(result.error.issues.map((issue) => ({
      path: [key, ...issue.path].join('.'), message: issue.message
    })));
  }
  return result.data;
}

export function publicSiteConfig(values) {
  const social = {};
  const customSocialLinks = [];
  const site = {};
  for (const key of SITE_KEYS) {
    // On ignore une ancienne valeur invalide sans invalider toute la config
    // et sans réactiver une ancienne adresse par défaut.
    const raw = Object.hasOwn(values, key) ? values[key] : SOCIAL_DEFAULTS[key];
    if (raw === undefined) continue;
    const result = schemas[key].safeParse(raw);
    if (!result.success) continue;
    const [group, name] = key.split('.');
    // Garder le contrat historique de social (une URL par plateforme).
    // Les noms et adresses non publiés ne quittent jamais l'administration.
    if (key === 'social.custom') {
      for (const { name, url, enabled } of result.data) {
        if (enabled) customSocialLinks.push({ name, url });
      }
    } else if (group === 'social') {
      if (result.data.enabled) social[name] = result.data.url;
    } else {
      site[name] = result.data;
    }
  }
  return { social, customSocialLinks, site };
}
