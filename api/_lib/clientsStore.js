// api/_lib/clientsStore.js — registro dinámico de clientes respaldado por Vercel Blob privado.
//
// Permite agregar, editar, pausar/reactivar y eliminar clientes desde la pestaña Configuración
// del dashboard con efecto inmediato (sin tocar variables de entorno ni hacer Redeploy).
//
// Compatibilidad hacia atrás (migración sin cortes):
//   - Si todavía no existe config/clients.json en Vercel Blob (primer uso), cae automáticamente
//     a los clientes configurados por variables de entorno SHEET_ID_<CLAVE> / CLIENT_NAME_<CLAVE>
//     más las ciudades de clients.json.
//   - Al primer cambio guardado desde Configuración, la lista completa (los existentes + el cambio)
//     se persiste en Vercel Blob privado y pasa a ser la fuente de verdad.

const fs = require("fs");
const { getClients: getEnvClientsRaw } = require("./sheetCore");

const BLOB_PATH = "config/clients.json";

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

function normalizeClient(c) {
  return {
    key: String(c.key || "").toLowerCase(),
    name: String(c.name || c.key || "").trim(),
    sheetId: String(c.sheetId || "").trim(),
    city: c.city && String(c.city).trim() ? String(c.city).trim() : null,
    active: c.active !== false,
    createdAt: c.createdAt || null,
    updatedAt: c.updatedAt || null,
  };
}

function getEnvClients() {
  return getEnvClientsRaw().map((c) =>
    normalizeClient({
      key: c.key,
      name: c.name,
      sheetId: c.sheetId,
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
  // Soporte opcional para pruebas locales sin tocar el Blob de producción.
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
      // Si el archivo local falla o está vacío, cae al fallback de variables de entorno.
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
    version: 1,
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
  getEnvClients,
  loadClientsStore,
  getActiveClients,
  saveClientsStore,
  BLOB_PATH,
};
