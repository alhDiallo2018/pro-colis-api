import ExcelJS from "exceljs";
import { unzipSync, zipSync } from "fflate";
import { randomUUID } from "node:crypto";
import { ValidationError } from "../../utils/errors.js";
const invalid = (message) => {
  throw new ValidationError([], message);
};

export function csvRows(text, limit = 50) {
  const clean = text.replace(/^\uFEFF/, "");
  const first = clean.split(/\r?\n/)[0];
  const separator = first.includes(";")
    ? ";"
    : first.includes("\t")
      ? "\t"
      : ",";
  const rows = [];
  let row = [],
    cell = "",
    quoted = false;
  for (let i = 0; i < clean.length; i++) {
    const char = clean[i];
    if (char === '"') {
      if (quoted && clean[i + 1] === '"') {
        cell += '"';
        i++;
      } else quoted = !quoted;
    } else if (!quoted && (char === separator || char === "\n")) {
      row.push(cell.trim());
      cell = "";
      if (char === "\n") {
        rows.push(row);
        row = [];
      }
    } else if (char !== "\r" || quoted) cell += char;
    if (rows.length > limit + 1 || row.length > 10 || cell.length > 3000)
      invalid("Fichier trop grand. Maximum " + limit + " lignes et 10 colonnes.");
  }
  if (quoted) invalid("Guillemet non fermé dans le CSV");
  if (cell || row.length) {
    row.push(cell.trim());
    rows.push(row);
  }
  return rows.filter((r) => r.some(Boolean));
}
export async function readRows(buffer, filename, limit = 50) {
  let rows;
  if (/\.csv$/i.test(filename)) rows = csvRows(buffer.toString("utf8"), limit);
  else if (/\.xlsx$/i.test(filename)) {
    // Contrôle avant décompression : un petit ZIP peut cacher un volume énorme.
    let total = 0,
      count = 0;
    unzipSync(buffer, {
      filter: (file) => {
        total += file.originalSize;
        count++;
        if (
          total > 10 * 1024 * 1024 ||
          file.originalSize > 5 * 1024 * 1024 ||
          count > 200
        )
          invalid("Classeur trop volumineux");
        if (/vbaProject|externalLinks/i.test(file.name))
          invalid("Utilisez un classeur simple, sans macro ni lien externe");
        return false;
      },
    });
    const book = new ExcelJS.Workbook();
    // ExcelJS ne reconnaît pas les balises SpreadsheetML préfixées par x:
    // de certains exporteurs Excel. Normaliser uniquement ces balises dans
    // la copie de lecture, après les contrôles de taille et de sécurité.
    const entries = unzipSync(buffer);
    const namespace = 'xmlns:x="http://schemas.openxmlformats.org/spreadsheetml/2006/main"';
    if (Buffer.from(entries["xl/workbook.xml"] ?? []).toString().includes(namespace)) {
      for (const [name, bytes] of Object.entries(entries)) {
        // Les filtres de tableau peuvent être liés par un chemin absolu.
        // Le lecteur de relations de feuille attend son équivalent relatif.
        if (name.startsWith("xl/worksheets/_rels/") && name.endsWith(".rels")) {
          entries[name] = Buffer.from(Buffer.from(bytes).toString().replaceAll('Target="/xl/tables/', 'Target="../tables/'));
        }
        if (!name.startsWith("xl/") || !name.endsWith(".xml")) continue;
        const xml = Buffer.from(bytes).toString();
        if (xml.includes(namespace)) entries[name] = Buffer.from(
          xml.replace(namespace, namespace.replace("xmlns:x", "xmlns")).replace(/<(\/?)(?:x:)/g, "<$1")
        );
      }
      buffer = Buffer.from(zipSync(entries, { level: 0 }));
    }
    await book.xlsx.load(buffer);
    if (book.worksheets.length !== 1)
      invalid("Conservez une seule feuille dans le classeur");
    const sheet = book.worksheets[0];
    if (sheet.rowCount > limit + 1 || sheet.columnCount > 10)
      invalid(limit + " lignes et 10 colonnes maximum.");
    rows = [];
    sheet.eachRow((row) => {
      const values = [];
      row.eachCell({ includeEmpty: true }, (cell) => {
        if (cell.formula || cell.type === ExcelJS.ValueType.Formula)
          invalid("Remplacez les formules par leurs valeurs avant import");
        values.push(cell.text.trim());
      });
      rows.push(values);
    });
  } else
    invalid(
      "Formats acceptés : CSV et XLSX. Convertissez les anciens fichiers XLS.",
    );
  return rows.filter(row => row.some(Boolean));
}

export async function importPreview(buffer, filename, bulk = false) {
  const limit = bulk ? 200 : 50;
  const rows = await readRows(buffer, filename, limit);
  // Conserver le CSV historique sans en-tête de l'import direct. On ne
  // reconnaît une première ligne de données que si elle porte un téléphone.
  const legacy = bulk && /\.csv$/i.test(filename) && /^\+?[\d ()-]{8,30}$/.test(rows[0]?.[1] ?? "");
  if (legacy) rows.unshift(["Nom", "Téléphone", "Description", "Poids", "Adresse", "Email"]);
  if (rows.length < 2 || rows.length > limit + 1)
    invalid("Le fichier doit contenir un en-tête puis 1 à " + limit + " colis");
  const aliases = {
    destinataire: "receiverName",
    nom: "receiverName",
    name: "receiverName",
    receivername: "receiverName",
    telephone: "receiverPhone",
    phone: "receiverPhone",
    receiverphone: "receiverPhone",
    description: "description",
    poids: "weight",
    weightkg: "weight",
    weight: "weight",
    adresse: "receiverAddress",
    receiveraddress: "receiverAddress",
    receiveremail: "receiverEmail",
    address: "receiverAddress",
    email: "receiverEmail",
  };
  const headers = rows[0].map(
    (h) =>
      aliases[
        h
          .normalize("NFD")
          .replace(/[\u0300-\u036f\s_]/g, "")
          .toLowerCase()
      ],
  );
  for (const field of [
    "receiverName",
    "receiverPhone",
    "description",
    "weight",
  ])
    if (!headers.includes(field)) invalid(`Colonne manquante : ${field}`);
  if (new Set(headers.filter(Boolean)).size !== headers.filter(Boolean).length)
    invalid("Une colonne est répétée");
  const errors = [],
    drafts = [];
  rows.slice(1).forEach((row, index) => {
    const data = Object.fromEntries(
      headers.map((h, i) => [h, row[i] ?? ""]).filter(([h]) => h),
    );
    const weight = Number(data.weight.replace(",", "."));
    const reasons = [];
    if (!data.receiverName || data.receiverName.length > 100)
      reasons.push("nom requis (100 caractères maximum)");
    // Accepter les séparateurs courants, refuser les lettres et les
    // téléphones convertis en notation scientifique par un tableur.
    const phone = data.receiverPhone.replace(/[\s().-]/g, "");
    if (!/^\+?\d{8,15}$/.test(phone) || data.receiverPhone.length > 30)
      reasons.push("téléphone invalide");
    if (!data.description || data.description.length > 2000)
      reasons.push("description requise (2000 caractères maximum)");
    if (!Number.isFinite(weight) || weight <= 0 || weight > 100000)
      reasons.push("poids positif requis");
    if (
      data.receiverEmail &&
      (data.receiverEmail.length > 200 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(data.receiverEmail))
    )
      reasons.push("email invalide");
    if (data.receiverAddress?.length > 500) reasons.push("adresse trop longue");
    if (reasons.length)
      errors.push({ line: index + (legacy ? 1 : 2), message: reasons.join(", ") });
    else
      drafts.push({
        id: randomUUID(),
        ...(bulk && { line: index + (legacy ? 1 : 2) }),
        label: data.receiverName,
        data: { ...data, weight },
      });
  });
  // Pas d'import partiel silencieux : toutes les lignes doivent être corrigées.
  return {
    drafts: errors.length ? [] : drafts,
    errors,
    count: rows.length - 1,
  };
}
