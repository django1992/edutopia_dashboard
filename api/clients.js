// /api/clients.js — Vercel Serverless Function (administración de clientes desde Configuración)
//
// Protegido por contraseña de administrador (header `x-admin-password` validado contra
// `ADMIN_PASSWORD`, que admite múltiples claves separadas por coma).
// Soporta múltiples años por cliente mediante `sheetsByYear` (ej. { "2026": "...", "2027": "..." }).

const crypto = require("crypto");
const { getAccessToken, getParam, readClientSheet } = require("./_lib/sheetCore");
const {
  extractSheetId,
  slugifyKey,
  normalizeYear,
  getAvailableYears,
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

function withSheetUrls(c) {
  const sheetsByYear = c.sheetsByYear || (c.sheetId ? { "2026": c.sheetId } : {});
  const sheetUrlsByYear = {};
  for (const [y, id] of Object.entries(sheetsByYear)) {
    if (id) sheetUrlsByYear[y] = `https://docs.google.com/spreadsheets/d/${id}/edit`;
  }
  const years = Object.keys(sheetUrlsByYear).sort();
  return {
    ...c,
    sheetsByYear,
    sheetUrlsByYear,
    sheetUrl: sheetUrlsByYear["2026"] || (years.length ? sheetUrlsByYear[years[years.length - 1]] : null),
  };
}

function findSheetConflict(clients, sheetId, ignoreKey) {
  for (const c of clients) {
    if (ignoreKey && c.key === ignoreKey) continue;
    if (c.sheetId === sheetId) return c;
    if (c.sheetsByYear) {
      for (const id of Object.values(c.sheetsByYear)) {
        if (id === sheetId) return c;
      }
    }
  }
  return null;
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
        availableYears: getAvailableYears(clients),
        serviceAccountEmail,
        clients: clients.map(withSheetUrls),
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
      const city = body.city && String(body.city).trim() ? String(body.city).trim() : null;
      if (!name) {
        res.status(400).json({ ok: false, error: "Escribe el nombre del cliente." });
        return;
      }

      const sheetsByYear = {};
      if (body.sheetsByYear && typeof body.sheetsByYear === "object") {
        for (const [y, rawVal] of Object.entries(body.sheetsByYear)) {
          const yr = normalizeYear(y);
          const trimmed = String(rawVal || "").trim();
          if (!yr || !trimmed) continue;
          const id = extractSheetId(trimmed);
          if (!id) {
            res.status(400).json({ ok: false, error: `El link o ID del Google Sheets para ${yr} no es válido.` });
            return;
          }
          sheetsByYear[yr] = id;
        }
      } else {
        const yr = normalizeYear(body.year) || "2026";
        const id = extractSheetId(body.sheetInput || body.sheetUrl || body.sheetId);
        if (!id) {
          res.status(400).json({
            ok: false,
            error: "Pega un link completo de Google Sheets (https://docs.google.com/spreadsheets/d/...) o un ID válido.",
          });
          return;
        }
        sheetsByYear[yr] = id;
      }

      if (Object.keys(sheetsByYear).length === 0) {
        res.status(400).json({ ok: false, error: "Agrega al menos un Google Sheets (2026 o 2027)." });
        return;
      }

      const { clients } = await loadClientsStore();
      for (const id of Object.values(sheetsByYear)) {
        const conflict = findSheetConflict(clients, id, null);
        if (conflict) {
          res.status(409).json({
            ok: false,
            error: `Ese Google Sheets ya está registrado bajo el cliente "${conflict.name}".`,
          });
          return;
        }
      }

      const now = new Date().toISOString();
      const requestedKey = String(body.key || body.clave || "").trim();
      const key = slugifyKey(requestedKey || name, clients.map((c) => c.key));
      const years = Object.keys(sheetsByYear).sort();
      const primarySheetId = sheetsByYear["2026"] || sheetsByYear[years[years.length - 1]];
      const created = { key, name, sheetId: primarySheetId, sheetsByYear, city, active: true, createdAt: now, updatedAt: now };
      const saved = await saveClientsStore([...clients, created]);

      res.status(201).json({
        ok: true,
        client: withSheetUrls(created),
        availableYears: getAvailableYears(saved.clients),
        updatedAt: saved.updatedAt,
        clients: saved.clients.map(withSheetUrls),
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

      const nextSheetsByYear = { ...(current.sheetsByYear || (current.sheetId ? { "2026": current.sheetId } : {})) };

      if (body.sheetsByYear && typeof body.sheetsByYear === "object") {
        for (const [y, rawVal] of Object.entries(body.sheetsByYear)) {
          const yr = normalizeYear(y);
          if (!yr) continue;
          const trimmed = String(rawVal || "").trim();
          if (!trimmed) {
            delete nextSheetsByYear[yr];
          } else {
            const parsedId = extractSheetId(trimmed);
            if (!parsedId) {
              res.status(400).json({ ok: false, error: `El link o ID del Google Sheets para ${yr} no es válido.` });
              return;
            }
            const conflict = findSheetConflict(clients, parsedId, key);
            if (conflict) {
              res.status(409).json({
                ok: false,
                error: `Ese Google Sheets (${yr}) ya pertenece al cliente "${conflict.name}".`,
              });
              return;
            }
            nextSheetsByYear[yr] = parsedId;
          }
        }
        if (Object.keys(nextSheetsByYear).length === 0) {
          res.status(400).json({ ok: false, error: "El cliente debe conservar al menos un Google Sheets asignado." });
          return;
        }
      } else {
        const rawSheet = body.sheetInput !== undefined ? body.sheetInput : (body.sheetUrl !== undefined ? body.sheetUrl : body.sheetId);
        if (rawSheet !== undefined) {
          const yr = normalizeYear(body.year) || "2026";
          const parsedId = extractSheetId(rawSheet);
          if (!parsedId) {
            res.status(400).json({ ok: false, error: "El link o ID del Google Sheets no es válido." });
            return;
          }
          const conflict = findSheetConflict(clients, parsedId, key);
          if (conflict) {
            res.status(409).json({
              ok: false,
              error: `Ese Google Sheets ya pertenece al cliente "${conflict.name}".`,
            });
            return;
          }
          nextSheetsByYear[yr] = parsedId;
        }
      }

      const nextCity = body.city !== undefined
        ? (String(body.city || "").trim() || null)
        : current.city;
      const nextActive = typeof body.active === "boolean" ? body.active : current.active;
      const years = Object.keys(nextSheetsByYear).sort();
      const primarySheetId = nextSheetsByYear["2026"] || (years.length ? nextSheetsByYear[years[years.length - 1]] : current.sheetId);

      const updated = {
        ...current,
        name: nextName,
        sheetId: primarySheetId,
        sheetsByYear: nextSheetsByYear,
        city: nextCity,
        active: nextActive,
        updatedAt: new Date().toISOString(),
      };

      const nextList = clients.slice();
      nextList[idx] = updated;
      const saved = await saveClientsStore(nextList);

      res.status(200).json({
        ok: true,
        client: withSheetUrls(updated),
        availableYears: getAvailableYears(saved.clients),
        updatedAt: saved.updatedAt,
        clients: saved.clients.map(withSheetUrls),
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
        availableYears: getAvailableYears(saved.clients),
        updatedAt: saved.updatedAt,
        clients: saved.clients.map(withSheetUrls),
      });
      return;
    }

    res.status(405).json({ ok: false, error: `Método ${method} no soportado.` });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
};
