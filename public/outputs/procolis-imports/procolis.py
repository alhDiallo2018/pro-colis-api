"""Python 3.9 ou plus récent, côté serveur, sans bibliothèque externe."""
import json
import os
import sys
import uuid
from pathlib import Path
from urllib import error, parse, request

class NoRedirect(request.HTTPRedirectHandler):
    # Ne jamais transférer la clé à une autre adresse.
    def redirect_request(self, *args):
        return None

action = sys.argv[1] if len(sys.argv) > 1 else "liste"
if action == "uuid":
    print(uuid.uuid4())
    sys.exit(0)
base = os.environ["PROCOLIS_API_URL"].rstrip("/")
url = parse.urlsplit(base)
key = os.environ["PROCOLIS_API_KEY"]
if not key or url.scheme != "https" or url.username or url.query or url.fragment:
    sys.exit("Configurez la clé et l’URL HTTPS de l’API entreprise.")
paths = {"liste": "/parcels?page=1", "zones": "/zones", "creer": "/parcels"}
if action == "suivi" and len(sys.argv) > 2:
    paths[action] = "/parcels/" + str(uuid.UUID(sys.argv[2]))
if action not in paths:
    sys.exit("Utilisez liste, zones, creer, suivi <id> ou uuid")
body = None
if action == "creer":
    # Garder le même requestId si la réponse de la première tentative est perdue.
    text = Path("colis.json").read_text(encoding="utf-8")
    if any(value in text for value in ("UUID_", "Awa Exemple", "+221770000001")):
        sys.exit("Remplacez les identifiants et le destinataire de démonstration.")
    body = json.dumps(json.loads(text)).encode()
headers = {"X-Api-Key": key, "Accept": "application/json", "Content-Type": "application/json"}
try:
    query = request.Request(base + paths[action], data=body, headers=headers)
    with request.build_opener(NoRedirect).open(query, timeout=30) as response:
        print(json.dumps(json.load(response), ensure_ascii=False, indent=2))
except error.HTTPError as exc:
    sys.exit(f"HTTP {exc.code} {exc.read().decode(errors='replace')}")
