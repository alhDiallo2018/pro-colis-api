# Comptes professionnels et transferts

## Configuration

Installer les dépendances dans les deux projets avec `npm ci`. Pour l’API, générer le client avec `npx prisma generate`, vérifier la base ciblée par `DATABASE_URL`, puis appliquer les migrations avec `npx prisma migrate deploy`. La migration `20261226000000_business_profiles` ajoute une table. Les comptes gardent leur rôle client, leur historique et leurs identifiants. Un client sans profil validé ne peut plus utiliser les imports de groupe, les lots, les relevés ou les clés en libre-service. Les intégrations existantes liées à un client doivent donc être vérifiées avant bascule.

Le point d’entrée `src/server.js` lance le traitement des webhooks et les notifications. Garder une paire VAPID stable par environnement dans `VAPID_PUBLIC_KEY` et `VAPID_PRIVATE_KEY`. Fournir une adresse de contact dans `VAPID_SUBJECT`. Générer une paire une seule fois avec `npx web-push generate-vapid-keys`. Conserver les secrets côté serveur.

Compiler le Web avec `npm run build`. Le site installé et le Web utilisent le même client. Définir `VITE_API_BASE_URL` avant compilation et relayer `/api/v1/manifest.webmanifest` vers l’API. La caméra et les notifications demandent une origine sécurisée, en HTTPS hors développement local. Les notifications nécessitent le consentement du navigateur. Les opérations de transfert, les droits et les secrets nécessitent une connexion.

## Compte et autorisations

- Dans **Client → Profil**, ouvrir **Passer à un compte professionnel**. Les renseignements obligatoires sont le nom de l’entreprise, son adresse et son e-mail. Le numéro d’immatriculation est facultatif.
- Dans **Super admin → Comptes professionnels**, traiter les demandes en attente. Par défaut, chaque demande doit être validée. Désactiver cette option permet les premières activations automatiques. Les dossiers précédemment refusés repassent en examen. Une suspension coupe les clés existantes. Une réactivation du compte ne réactive pas ces clés.
- Dans **Entreprise**, consulter les statistiques, télécharger un relevé mensuel ou créer un lot. La clôture fige la composition du lot. Les relevés agrègent les livraisons du mois en XOF.
- Dans **Outils d’envoi**, l’import direct publie au maximum 200 lignes CSV sur le trajet choisi. L’ordre est `destinataire;téléphone;description;poids en kg;adresse facultative`. L’option de préparation importe un CSV ou un fichier XLSX en brouillons à compléter. Réessayer avec le même fichier encore ouvert après une coupure conserve les identifiants des lignes.

## Connecter un logiciel à un compte professionnel

Créer une clé dans **Entreprise → Clés API**. Ne cocher que les droits utiles. Transmettre la valeur complète `identifiant.secret` dans l’en-tête `X-Api-Key` depuis le serveur du partenaire. Ne jamais inclure cette valeur dans le code du navigateur. Les URL ci-dessous sont relatives à `/api/v1/public/business`.

| Droit | Requête | Résultat |
| --- | --- | --- |
| `parcel.write` | `GET /zones` | Zones actives et identifiants |
| `parcel.write` | `POST /parcels` | Création ouverte aux offres, avec id, numéro de suivi et statut |
| `parcel.read` | `GET /parcels?page=1` | Les envois du propriétaire, 50 par page |
| `parcel.read` | `GET /parcels/{id}` | Statut et dates de ce colis |
| `webhook.receive` | URL HTTPS configurée sur la clé | Changements de statut signés |

Exemple de corps JSON pour la création. Remplacer les deux identifiants de zone par des valeurs distinctes renvoyées par le serveur.

```json
{
  "requestId": "4f99ca3c-582f-48b2-a86a-5798a233a623",
  "departureZoneId": "b3d95d28-a404-49f5-9398-a8024504f07d",
  "arrivalZoneId": "c62ab0d3-69f9-473c-86b6-bdf7a16f02be",
  "receiverName": "Destinataire de test",
  "receiverPhone": "+221770000000",
  "description": "Livres",
  "weight": 2.5,
  "price": 2500
}
```

Le poids est en kilogrammes et le prix en francs CFA. Créer un nouvel UUID par envoi. En cas de délai dépassé, répéter la même requête avec le même `requestId`. Une modification du contenu avec le même identifiant renvoie une erreur 409.

Les notifications contiennent `event`, `data` et `createdAt`. Utiliser `data.trackingNumber` pour retrouver le colis. Recevoir les événements `shipment.updated`, `shipment.delivered` et `shipment.cancelled` sur une adresse HTTPS publique sans redirection. Vérifier `X-SendProColis-Signature` au format `t=<millisecondes>,v1=<hex>` en calculant le HMAC SHA-256 de l’horodatage décimal, d’un point et du corps brut, avec le secret du webhook. Refuser les horodatages hors de la fenêtre de cinq minutes et traiter les doublons sans répéter les effets métier. Répondre en 2xx. Les erreurs déclenchent des tentatives différées. Un changement d’adresse génère un nouveau secret de signature. Les tentatives en attente sont revérifiées avant envoi.

## Remise entre chauffeurs

Le chauffeur assigné ouvre **Mes missions → Transférer** sur un colis pris en charge, en transit ou arrivé. Rechercher le téléphone, vérifier le nom ensemble, puis lancer le transfert. Garder le QR affiché. La notification ouvre la remise du chauffeur désigné, également disponible dans **Recevoir un colis**. Comparer le numéro sur le colis, scanner le QR ou saisir le code de remplacement, puis saisir les six chiffres communiqués par le chauffeur sortant. Ce code est propre à la remise. Le PIN de connexion reste confidentiel.

La responsabilité change seulement après confirmation. En cas de fermeture prématurée, le chauffeur sortant peut annuler la remise en attente et recommencer. Les preuves ne sont pas récupérables dans l’historique.
