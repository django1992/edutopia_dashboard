// /api/clients.js — Vercel Serverless Function (administración de clientes desde Configuración)
//
// Protegido por contraseña de administrador (header `x-admin-password` validado contra la
// variable de entorno `ADMIN_PASSWORD` en Vercel).
//
// Operaciones:
//   GET    /api/clients                     -> lista todos los clientes (activos y pausados)
//   POST   /api/clients { action: "test" }  -> prueba acceso y estructura de un Google Sheets
//   POST   /api/clients { name, sheetInput, city } -> agrega un cliente nuevo
//   PUT    /api/clients { key, ... }        -> edita nombre/ciudad/sheet o pausa/reactiva (active)
//   DELETE /api/clients?key=...             -> elimina definitivamente un cliente

const crypto = require("crypto");
const { getAccessToken, getParam, readClientSheet } = require("./_lib/sheetCore");
const {
  extractSheetId,
  slugifyKey,
  loadClientsStore,
  saveClientsStore,
} = require("./_lib/clientsStore");

function sha256(str) {
  return crypto.createHash("sha256").update(String(str || "")).digest();
}

function verifyAdmin(req) {
  const raw = process.env.ADMIN_PASSWORD || "";
  const validPasswords = raw
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean);

  if (validPasswords.length === 0) {
    return {
      ok: false,
      status: 503,
      notConfigured: true,
      error: "Falta configurar la variable de entorno ADMIN_PASSWORD en Vercel para habilitar Configuración.",
    };
  }
  const provided = String(req.headers["x-admin-password"] || "").trim();
  const providedHash = sha256(provided);
  const matched =
    !!provided &&
    validPasswords.some((expected) => crypto.timingSafeEqual(providedHash, sha256(expected)));

  if (!matched) {
    return {
      ok: false,
      status: 401,
      unauthorized: true,
      error: "Contraseña de administrador incorrecta.",
    };
  }
  return { ok: true };
}

async function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return req.body;
  if (typeof req.body === "string" && req.body.trim()) return JSON.parse(req.body);
  if (typeof req.on !== "function") return {};
  return new Promise((resolve, reject) => {
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      if (!raw.trim()) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch (e) {
        reject(new Error("El cuerpo de la petición no es JSON válido."));
      }
    });
    req.on("error", reject);
  });
}

function withSheetUrl(c) {
  return {
    ...c,
    sheetUrl: c.sheetId ? `https://docs.google.com/spreadsheets/d/${c.sheetId}/edit` : null,
  };
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "no-store");

  const auth = verifyAdmin(req);
  if (!auth.ok) {
    res.status(auth.status).json({
      ok: false,
      unauthorized: !!auth.unauthorized,
      notConfigured: !!auth.notConfigured,
      error: auth.error,
    });
    return;
  }

  const serviceAccountEmail = process.env.GOOGLE_SERVICE_ACCOUNT_EMAIL || null;

  try {
    const method = (req.method || "GET").toUpperCase();

    if (method === "GET") {
      const { clients, source, updatedAt } = await loadClientsStore();
      res.status(200).json({
        ok: true,
        source,
        updatedAt,
        serviceAccountEmail,
        clients: clients.map(withSheetUrl),
      });
      return;
    }

    const body = await readJsonBody(req);

    if (method === "POST" && body.action === "test") {
      const sheetId = extractSheetId(body.sheetInput || body.sheetUrl || body.sheetId);
      if (!sheetId) {
        res.status(400).json({
          ok: false,
          error: "Pega un link completo de Google Sheets (https://docs.google.com/spreadsheets/d/...) o un ID válido.",
        });
        return;
      }

      try {
        const accessToken = await getAccessToken();
        const { daily, ultimaAgenda, debugInfo } = await readClientSheet(accessToken, sheetId);
        if (daily.length === 0) {
          const tabs = debugInfo.map((d) => d.pestaña).join(", ");
          res.status(200).json({
            ok: false,
            sheetId,
            error: `Se pudo abrir el Google Sheets, pero no se reconoció ninguna tabla diaria con encabezado "SCR-%". Pestañas revisadas: ${tabs || "ninguna"}.`,
          });
          return;
        }
        res.status(200).json({
          ok: true,
          sheetId,
          tabsCount: debugInfo.length,
          daysCount: daily.length,
          firstDate: daily[0].d,
          lastDate: daily[daily.length - 1].d,
          ultimaAgenda,
        });
      } catch (err) {
        const msg = String(err && err.message ? err.message : err);
        const isPerm = /403|404|PERMISSION_DENIED|NOT_FOUND/i.test(msg);
        res.status(200).json({
          ok: false,
          sheetId,
          error: isPerm
            ? `No tenemos acceso a este Google Sheets. Compártelo con rol "Lector" con ${serviceAccountEmail || "la cuenta de servicio"} e intenta de nuevo.`
            : msg,
        });
      }
      return;
    }

    if (method === "POST") {
      const name = String(body.name || "").trim();
      const sheetId = extractSheetId(body.sheetInput || body.sheetUrl || body.sheetId);
      const city = body.city && String(body.city).trim() ? String(body.city).trim() : null;

      if (!name) {
        res.status(400).json({ ok: false, error: "Escribe el nombre del cliente." });
        return;
      }
      if (!sheetId) {
        res.status(400).json({
          ok: false,
          error: "Pega un link completo de Google Sheets (https://docs.google.com/spreadsheets/d/...) o un ID válido.",
        });
        return;
      }

      const { clients } = await loadClientsStore();
      const existingBySheet = clients.find((c) => c.sheetId === sheetId);
      if (existingBySheet) {
        res.status(409).json({
          ok: false,
          error: `Ese Google Sheets ya está registrado bajo el cliente "${existingBySheet.name}".`,
        });
        return;
      }

      const now = new Date().toISOString();
      const requestedKey = String(body.key || body.clave || "").trim();
      const key = slugifyKey(requestedKey || name, clients.map((c) => c.key));
      const created = { key, name, sheetId, city, active: true, createdAt: now, updatedAt: now };
      const saved = await saveClientsStore([...clients, created]);

      res.status(201).json({
        ok: true,
        client: withSheetUrl(created),
        updatedAt: saved.updatedAt,
        clients: saved.clients.map(withSheetUrl),
      });
      return;
    }

    if (method === "PUT") {
      const key = String(body.key || "").toLowerCase();
      if (!key) {
        res.status(400).json({ ok: false, error: "Falta la clave del cliente a actualizar." });
        return;
      }

      const { clients } = await loadClientsStore();
      const idx = clients.findIndex((c) => c.key === key);
      if (idx === -1) {
        res.status(404).json({ ok: false, error: "No se encontró el cliente solicitado." });
        return;
      }

      const current = clients[idx];
      const nextName = body.name !== undefined ? String(body.name).trim() : current.name;
      if (!nextName) {
        res.status(400).json({ ok: false, error: "El nombre del cliente no puede estar vacío." });
        return;
      }

      let nextSheetId = current.sheetId;
      const rawSheet = body.sheetInput !== undefined ? body.sheetInput : (body.sheetUrl !== undefined ? body.sheetUrl : body.sheetId);
      if (rawSheet !== undefined) {
        const parsedId = extractSheetId(rawSheet);
        if (!parsedId) {
          res.status(400).json({ ok: false, error: "El link o ID del Google Sheets no es válido." });
          return;
        }
        const conflict = clients.find((c) => c.key !== key && c.sheetId === parsedId);
        if (conflict) {
          res.status(409).json({
            ok: false,
            error: `Ese Google Sheets ya pertenece al cliente "${conflict.name}".`,
          });
          return;
        }
        nextSheetId = parsedId;
      }

      const nextCity = body.city !== undefined
        ? (String(body.city || "").trim() || null)
        : current.city;
      const nextActive = typeof body.active === "boolean" ? body.active : current.active;

      const updated = {
        ...current,
        name: nextName,
        sheetId: nextSheetId,
        city: nextCity,
        active: nextActive,
        updatedAt: new Date().toISOString(),
      };

      const nextList = clients.slice();
      nextList[idx] = updated;
      const saved = await saveClientsStore(nextList);

      res.status(200).json({
        ok: true,
        client: withSheetUrl(updated),
        updatedAt: saved.updatedAt,
        clients: saved.clients.map(withSheetUrl),
      });
      return;
    }

    if (method === "DELETE") {
      const key = String(getParam(req, "key") || body.key || "").toLowerCase();
      if (!key) {
        res.status(400).json({ ok: false, error: "Falta la clave del cliente a eliminar." });
        return;
      }

      const { clients } = await loadClientsStore();
      if (!clients.some((c) => c.key === key)) {
        res.status(404).json({ ok: false, error: "No se encontró el cliente solicitado." });
        return;
      }

      const nextList = clients.filter((c) => c.key !== key);
      const saved = await saveClientsStore(nextList);

      res.status(200).json({
        ok: true,
        deletedKey: key,
        updatedAt: saved.updatedAt,
        clients: saved.clients.map(withSheetUrl),
      });
      return;
    }

    res.status(405).json({ ok: false, error: `Método ${method} no soportado.` });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
};
