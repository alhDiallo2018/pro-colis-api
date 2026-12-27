# Documents administratifs des chauffeurs

## Mise en service

Vérifier les types actifs dans **Administration → Types de document** et sauvegarder la base et les fichiers avant la bascule. Appliquer `20261226100000_driver_documents` avec `npx prisma migrate deploy` sur la base visée. La migration recalcule `users.is_verified` pour tous les chauffeurs, y compris ceux validés manuellement ou sans pièces. Elle initialise les quatre types usuels si aucun type chauffeur ou véhicule n'existe. Conserver le réglage existant de `REQUIRE_DRIVER_VERIFICATION` pour les opérations qui exigent un compte vérifié.

Coordonner la mise en service de l'API, de la PWA et de Flutter. Les anciens clients déposent un lien public et omettent la version de la pièce. Ils doivent être mis à jour pour effectuer ces opérations. La consultation nécessite une connexion.

Inclure `UPLOAD_LOCAL_DIR/.identity` dans le volume persistant et les sauvegardes privées de l'API. Les instances doivent partager le même stockage. Le serveur de fichiers doit exclure ce répertoire de toute diffusion publique. Le montage Express le fait explicitement. Les anciennes références locales sous `/uploads/` restent consultables via l'API authentifiée. La migration SQL ne déplace pas les anciens fichiers et ne révoque pas leurs éventuels liens directs. Inventorier ces fichiers et leurs autres usages avant de retirer leurs accès publics. Une ancienne image absente ou illisible nécessite un nouvel envoi.

## Qui peut intervenir

| Compte | Périmètre | Actions |
| --- | --- | --- |
| Chauffeur | Son dossier | Ajouter, consulter, remplacer une face ou une photo, supprimer une pièce |
| Admin de garage | Chauffeurs de son garage uniquement | Consulter, approuver, refuser, demander un complément |
| Support général | Tous les chauffeurs | Consulter, traiter, supprimer |
| Supports technique et commercial | Tous les chauffeurs | Consulter |
| Super-admin | Tous les chauffeurs | Consulter, traiter, supprimer, gérer les types et obligations |

## Validation et corrections

Une pièce officielle nécessite un recto et un verso. L'approbation de toutes les pièces obligatoires actives des catégories chauffeur et véhicule valide le compte. Quand toutes sont facultatives, une pièce officielle complète et approuvée suffit. Les photos du véhicule ne participent pas à la validation. En présence de doublons historiques, la ligne la plus récente par type fait foi.

Le support ou l'admin ouvre une pièce dans **Documents chauffeurs**. Un refus demande un motif. Une demande de complément conserve le statut `pending`, avec `needsInfo` et un message d'au moins cinq caractères. Le chauffeur reçoit une notification et retrouve le motif dans **Mes documents**. Un remplacement remet la pièce en attente, conserve l'autre face, efface l'ancienne décision et recalcule la validation du dossier. La suppression et la modification des types obligatoires déclenchent le même recalcul.

## Contrat API

Les routes sont relatives à `/api/v1`. Utiliser le jeton de session pour chaque requête, aperçus compris.

- `GET /identity/status` fournit les types, les pièces, le nombre de pièces obligatoires approuvées et l'état du dossier.
- `POST /identity/upload` reçoit un formulaire multipart avec `file` (JPEG, PNG ou WebP de 10 Mo maximum), `documentType` et `side` (`front` ou `back`). Pour toute modification, envoyer aussi `identityId` et `updatedAt` de la pièce affichée. Une nouvelle photo du véhicule utilise `vehicle_photo` et `front` sans identifiant.
- `GET /identity/documents/{id}/{side}?updatedAt=…` renvoie l'image. `DELETE /identity/documents/{id}?updatedAt=…` supprime la pièce entière du chauffeur connecté.
- `GET /super-admin/identity-verifications` accepte `status`, `search`, `page` et `limit`. Les permissions renvoyées sont `canReview` et `canDelete`. Le compteur global porte sur la recherche, la pagination porte sur le filtre courant.
- Sous `/super-admin/identity-verifications/{id}`, les actions POST `/approve`, `/reject` et `/request-info` attendent `updatedAt` dans le corps JSON. Envoyer également `reason` pour un refus ou `message` pour un complément. La suppression utilise DELETE avec `updatedAt` en paramètre de requête.
- Après un conflit HTTP 409, rouvrir le dossier et réexaminer les images avant toute nouvelle décision. Le journal d'audit conserve l'acteur, l'action et le résultat sans copier les images ou les motifs libres.
