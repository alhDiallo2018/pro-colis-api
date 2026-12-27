// Node.js 18+. Ce programme s'exécute uniquement sur le serveur marchand.
import { readFile } from 'node:fs/promises'
import { randomUUID } from 'node:crypto'

const [action = 'liste', id] = process.argv.slice(2)
if (action === 'uuid') {
  console.log(randomUUID())
  process.exit(0)
}
const key = process.env.PROCOLIS_API_KEY
const base = new URL(process.env.PROCOLIS_API_URL)
if (!key || base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) {
  throw Error('Configurez la clé et l’URL HTTPS de l’API entreprise.')
}
const paths = { liste: '/parcels?page=1', zones: '/zones', creer: '/parcels', suivi: '/parcels/' + id }
if (!Object.hasOwn(paths, action) || (action === 'suivi' && !/^[a-f0-9-]{36}$/i.test(id ?? ''))) {
  throw Error('Actions possibles : liste, zones, creer, suivi <id>, uuid')
}
// Un même colis conserve son requestId à chaque tentative, même après un délai dépassé.
const body = action === 'creer' ? await readFile('colis.json', 'utf8') : undefined
if (body !== undefined) {
  const data = JSON.parse(body)
  if (body.includes('UUID_') || data.receiverName === 'Awa Exemple' || data.receiverPhone === '+221770000001') {
    throw Error('Remplacez les identifiants et le destinataire de démonstration.')
  }
}
const response = await fetch(base.href.replace(/\/$/, '') + paths[action], {
  method: body === undefined ? 'GET' : 'POST',
  headers: { 'X-Api-Key': key, Accept: 'application/json', 'Content-Type': 'application/json' },
  body, redirect: 'error', signal: AbortSignal.timeout(30000)
})
const result = await response.json()
if (!response.ok || result.success === false) {
  throw Error('HTTP ' + response.status + ' ' + (result.message ?? 'Opération refusée'))
}
console.log(JSON.stringify(result, null, 2))
