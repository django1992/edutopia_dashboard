// api/_lib/clientsStore.js — registro dinámico de clientes respaldado por Vercel Blob privado.
//
// Soporta múltiples años por cliente mediante `sheetsByYear` (ej. { "2026": "ID1", "2027": "ID2" }),
// manteniendo compatibilidad hacia atrás con el campo legado `sheetId` y con las variables de
// entorno `SHEET_ID_<CLAVE>` / `CLIENT_NAME_<CLAVE>` (que se asignan al año "2026").

const fs = require("fs");
const { getClients: getEnvClientsRaw } = require("./sheetCore");

const BLOB_PATH = "config/clients.json";
const DEFAULT_YEARS = ["2026", "2027"];

let LEGACY_CITIES = {};
try {
  LEGACY_CITIES = require("../../clients.json");
} catch (e) {
  LEGACY_CITIES = {};
}

function legacyCityFor(key) {
  const entry = LEGACY_CITIES[key];
  return (entry && entry.city) || null;
}

// Acepta tanto una URL completa de Google Sheets ("https://docs.google.com/spreadsheets/d/ID/edit...")
// como un ID directo, y devuelve el ID limpio o null si el formato no es válido.
function extractSheetId(input) {
  if (!input || typeof input !== "string") return null;
  const trimmed = input.trim();
  const urlMatch = /\/spreadsheets\/d\/([a-zA-Z0-9-_]{15,})/.exec(trimmed);
  if (urlMatch) return urlMatch[1];
  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) return trimmed;
  return null;
}

// Genera una clave interna limpia (sin tildes, espacios ni colisiones) a partir del nombre.
function slugifyKey(name, existingKeys) {
  const base = String(name || "")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "") || "cliente";

  const used = new Set(existingKeys || []);
  if (!used.has(base)) return base;
  let n = 2;
  while (used.has(`${base}_${n}`)) n++;
  return `${base}_${n}`;
}

function normalizeYear(y) {
  const s = String(y || "").trim();
  return /^\d{4}$/.test(s) ? s : null;
}

function normalizeClient(c) {
  const sheetsByYear = {};
  if (c.sheetsByYear && typeof c.sheetsByYear === "object") {
    for (const [y, val] of Object.entries(c.sheetsByYear)) {
      const yr = normalizeYear(y);
      const id = val ? String(val).trim() : "";
      if (yr && id) sheetsByYear[yr] = id;
    }
  }
  const legacyId = String(c.sheetId || "").trim();
  if (Object.keys(sheetsByYear).length === 0 && legacyId) {
    sheetsByYear["2026"] = legacyId;
  }

  const years = Object.keys(sheetsByYear).sort();
  const primarySheetId = sheetsByYear["2026"] || (years.length ? sheetsByYear[years[years.length - 1]] : legacyId);

  return {
    key: String(c.key || "").toLowerCase(),
    name: String(c.name || c.key || "").trim(),
    sheetId: primarySheetId,
    sheetsByYear,
    city: c.city && String(c.city).trim() ? String(c.city).trim() : null,
    active: c.active !== false,
    createdAt: c.createdAt || null,
    updatedAt: c.updatedAt || null,
  };
}

function sheetIdForYear(client, year) {
  if (!client) return null;
  const yr = normalizeYear(year);
  if (yr && client.sheetsByYear && client.sheetsByYear[yr]) {
    return client.sheetsByYear[yr];
  }
  if (!yr) {
    return client.sheetId || (client.sheetsByYear && Object.values(client.sheetsByYear)[0]) || null;
  }
  return null;
}

function getAvailableYears(clients) {
  const set = new Set(DEFAULT_YEARS);
  (clients || []).forEach((c) => {
    if (c && c.sheetsByYear) {
      Object.keys(c.sheetsByYear).forEach((y) => {
        if (normalizeYear(y)) set.add(y);
      });
    }
  });
  return Array.from(set).sort();
}

function getEnvClients() {
  return getEnvClientsRaw().map((c) =>
    normalizeClient({
      key: c.key,
      name: c.name,
      sheetId: c.sheetId,
      sheetsByYear: { "2026": c.sheetId },
      city: legacyCityFor(c.key),
      active: true,
    })
  );
}

async function readFromBlob() {
  const { get } = await import("@vercel/blob");
  try {
    const res = await get(BLOB_PATH, { access: "private", useCache: false });
    if (!res || res.statusCode !== 200 || !res.stream) return null;
    const text = await new Response(res.stream).text();
    const parsed = JSON.parse(text);
    if (parsed && Array.isArray(parsed.clients)) return parsed;
    return null;
  } catch (err) {
    const msg = String(err && err.message ? err.message : err);
    if (/not found|404|BlobNotFound/i.test(msg)) return null;
    throw err;
  }
}

async function writeToBlob(payload) {
  const { put } = await import("@vercel/blob");
  await put(BLOB_PATH, JSON.stringify(payload, null, 2), {
    access: "private",
    addRandomSuffix: false,
    allowOverwrite: true,
    contentType: "application/json",
  });
}

async function loadClientsStore() {
  if (process.env.CLIENTS_STORE_LOCAL_FILE) {
    try {
      if (fs.existsSync(process.env.CLIENTS_STORE_LOCAL_FILE)) {
        const parsed = JSON.parse(fs.readFileSync(process.env.CLIENTS_STORE_LOCAL_FILE, "utf8"));
        if (parsed && Array.isArray(parsed.clients)) {
          return {
            clients: parsed.clients.map(normalizeClient).sort((a, b) => a.name.localeCompare(b.name, "es")),
            source: "local",
            updatedAt: parsed.updatedAt || null,
          };
        }
      }
    } catch (e) {
      // Fallback a env vars si el archivo local falla
    }
  } else if (process.env.BLOB_READ_WRITE_TOKEN) {
    const data = await readFromBlob();
    if (data && Array.isArray(data.clients)) {
      return {
        clients: data.clients.map(normalizeClient).sort((a, b) => a.name.localeCompare(b.name, "es")),
        source: "blob",
        updatedAt: data.updatedAt || null,
      };
    }
  }

  return {
    clients: getEnvClients(),
    source: "env",
    updatedAt: null,
  };
}

async function getActiveClients() {
  const { clients } = await loadClientsStore();
  return clients
    .filter((c) => c.active !== false)
    .sort((a, b) => a.name.localeCompare(b.name, "es"));
}

async function saveClientsStore(clients) {
  const normalized = clients
    .map(normalizeClient)
    .sort((a, b) => a.name.localeCompare(b.name, "es"));

  const payload = {
    version: 2,
    updatedAt: new Date().toISOString(),
    clients: normalized,
  };

  if (process.env.CLIENTS_STORE_LOCAL_FILE) {
    fs.writeFileSync(process.env.CLIENTS_STORE_LOCAL_FILE, JSON.stringify(payload, null, 2), "utf8");
    return payload;
  }

  if (!process.env.BLOB_READ_WRITE_TOKEN) {
    throw new Error(
      "Falta configurar Vercel Blob (variable BLOB_READ_WRITE_TOKEN) para guardar cambios de clientes."
    );
  }

  await writeToBlob(payload);
  return payload;
}

module.exports = {
  extractSheetId,
  slugifyKey,
  normalizeYear,
  sheetIdForYear,
  getAvailableYears,
  getEnvClients,
  loadClientsStore,
  getActiveClients,
  saveClientsStore,
  DEFAULT_YEARS,
  BLOB_PATH,
};
