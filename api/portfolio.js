// /api/portfolio.js — Vercel Serverless Function (cartera de clientes)
//
// Devuelve los clientes activos de un año concreto en una sola llamada:
//   GET /api/portfolio?year=2026  ->  { ok, year, availableYears, syncedAt, clients: [...] }
//
// Si un cliente tiene trackers separados por año (sheetsByYear: { "2026": "...", "2027": "..." }),
// lee el tracker del año seleccionado y filtra las filas diarias a ese año.

const { getAccessToken, getParam, readClientSheet } = require("./_lib/sheetCore");
const {
  getActiveClients,
  getAvailableYears,
  normalizeYear,
  sheetIdForYear,
} = require("./_lib/clientsStore");

let CLIENT_INFO = {};
try {
  CLIENT_INFO = require("../clients.json");
} catch (e) {
  CLIENT_INFO = {};
}

function cityFor(client) {
  if (client && client.city) return client.city;
  const entry = client && CLIENT_INFO[client.key];
  return (entry && entry.city) || null;
}

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "s-maxage=900, stale-while-revalidate=120");
  try {
    const allActive = await getActiveClients();
    const availableYears = getAvailableYears(allActive);
    const requestedYear = normalizeYear(getParam(req, "year"));
    const currentYear = String(new Date().getFullYear());
    const year = requestedYear || (availableYears.includes(currentYear) ? currentYear : availableYears[0] || "2026");

    const clients = allActive
      .map((c) => ({ ...c, yearSheetId: sheetIdForYear(c, year) }))
      .filter((c) => !!c.yearSheetId);

    if (clients.length === 0) {
      res.status(200).json({
        ok: true,
        year,
        availableYears,
        syncedAt: new Date().toISOString(),
        clients: [],
      });
      return;
    }

    const accessToken = await getAccessToken();

    const results = await Promise.allSettled(
      clients.map(async (client) => {
        const { daily: allDaily, ultimaAgenda } = await readClientSheet(accessToken, client.yearSheetId);
        const yearPrefix = year + "-";
        const daily = allDaily.filter((r) => r.d.startsWith(yearPrefix));
        if (daily.length === 0) {
          throw new Error(`No se reconoció ninguna tabla diaria de ${year} en el Sheets de "${client.name}".`);
        }
        return {
          key: client.key,
          name: client.name,
          city: cityFor(client),
          ok: true,
          daily,
          ultimaAgenda,
          sheetUrl: `https://docs.google.com/spreadsheets/d/${client.yearSheetId}/edit`,
        };
      })
    );

    const clientsOut = results.map((r, i) => {
      if (r.status === "fulfilled") return r.value;
      return {
        key: clients[i].key,
        name: clients[i].name,
        city: cityFor(clients[i]),
        ok: false,
        error: String(r.reason && r.reason.message ? r.reason.message : r.reason),
        daily: [],
        sheetUrl: `https://docs.google.com/spreadsheets/d/${clients[i].yearSheetId}/edit`,
      };
    });

    res.status(200).json({
      ok: true,
      year,
      availableYears,
      syncedAt: new Date().toISOString(),
      clients: clientsOut,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
};
