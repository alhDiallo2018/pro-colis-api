# Connecter une boutique à ProColis

Depuis le compte entreprise approuvé, créez une clé. Activez seulement les droits nécessaires. Ces exemples fonctionnent sur votre serveur, sans installer de bibliothèque.

## 1. Configurer le serveur

Définissez PROCOLIS_API_URL avec l'adresse indiquée dans la page Clés API, jusqu'à /api/v1/public/business inclus. Définissez PROCOLIS_API_KEY avec la clé complète via le gestionnaire de secrets du serveur. Le programme envoie cette valeur dans X-Api-Key. Ne la mettez ni dans votre dépôt, ni dans Flutter, ni dans votre site public.

## 2. Choisir un langage et exécuter une commande

Lancez les commandes dans le dossier décompressé. Sans argument, le programme lit la première page sans créer de colis.

| Opération | Node.js 18+ | Java 17+ | Python 3.9+ |
|---|---|---|---|
| Lister les colis | node procolis.mjs liste | java ProColis.java liste | python3 procolis.py liste |
| Trouver les zones | node procolis.mjs zones | java ProColis.java zones | python3 procolis.py zones |
| Générer un UUID local | node procolis.mjs uuid | java ProColis.java uuid | python3 procolis.py uuid |
| Publier un colis réel | node procolis.mjs creer | java ProColis.java creer | python3 procolis.py creer |
| Suivre un colis | node procolis.mjs suivi ID | java ProColis.java suivi ID | python3 procolis.py suivi ID |

## 3. Préparer un envoi

Avec parcel.write, GET /zones renvoie les zones actives. Dans colis.json, remplacez les deux identifiants de zone par deux UUID distincts et requestId par un UUID généré pour cette commande. Remplacez les données fictives du destinataire et vérifiez le contenu, le poids positif en kg et le prix entier en FCFA. Le téléphone contient de 8 à 15 chiffres avec un signe + facultatif. Seule l’adresse est facultative. Envoyez uniquement les champs du modèle.

La commande creer publie réellement sur POST /parcels. Conservez le fichier et son requestId tant que la réponse reste incertaine. Pour un nouveau colis, utilisez un nouvel UUID. Pour plusieurs commandes, conservez un enregistrement distinct par commande et envoyez une requête par colis.

Une création réussie renvoie notamment parcel.id, parcel.trackingNumber et parcel.status. Avec parcel.read, utilisez parcel.id à la place de ID dans la commande suivi. GET /parcels?page=1 retourne au plus 50 colis de votre compte. GET /parcels/{id} retourne le suivi d’un colis.

## 4. Traiter les erreurs

Vérifiez la clé pour HTTP 401, les droits pour 403, l’identifiant pour 404 et les champs pour 422. En cas de conflit 409, vérifiez la commande d’origine. Après 429, attendez avant de réessayer. Ne journalisez ni la clé ni les données personnelles.
