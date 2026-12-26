// /api/sheet.js — Vercel Serverless Function (panel individual por cliente y año)

const { getAccessToken, getParam, readClientSheet } = require("./_lib/sheetCore");
const {
  getActiveClients,
  getAvailableYears,
  normalizeYear,
  sheetIdForYear,
} = require("./_lib/clientsStore");

module.exports = async (req, res) => {
  res.setHeader("Cache-Control", "s-maxage=300, stale-while-revalidate=60");
  try {
    const allActive = await getActiveClients();
    if (allActive.length === 0) {
      throw new Error("No hay clientes activos configurados. Agrega o activa clientes en Configuración.");
    }

    const availableYears = getAvailableYears(allActive);
    const requestedYear = normalizeYear(getParam(req, "year"));
    const currentYear = String(new Date().getFullYear());
    const year = requestedYear || (availableYears.includes(currentYear) ? currentYear : availableYears[0] || "2026");

    const clientsForYear = allActive.filter((c) => !!sheetIdForYear(c, year));

    // Modo lista: devuelve los clientes activos (priorizando los del año solicitado).
    if (getParam(req, "list") === "1") {
      const list = clientsForYear.length ? clientsForYear : allActive;
      res.status(200).json({
        ok: true,
        year,
        availableYears,
        clients: list.map((c) => ({
          key: c.key,
          name: c.name,
          years: Object.keys(c.sheetsByYear || {}).sort(),
        })),
      });
      return;
    }

    const requested = String(getParam(req, "client") || "").toLowerCase();
    const client =
      allActive.find((c) => c.key === requested) ||
      clientsForYear[0] ||
      allActive[0];

    const clientYears = Object.keys(client.sheetsByYear || {}).sort();
    const yearSheetId = sheetIdForYear(client, year);

    if (!yearSheetId) {
      res.status(200).json({
        ok: false,
        noSheetForYear: true,
        year,
        availableYears,
        client: { key: client.key, name: client.name, sheetUrl: null, years: clientYears },
        error: `"${client.name}" todavía no tiene un Google Sheets configurado para ${year}. Puedes vincularlo desde Configuración.`,
      });
      return;
    }

    const accessToken = await getAccessToken();
    const { daily: allDaily, ultimaAgenda, debugInfo } = await readClientSheet(accessToken, yearSheetId);
    const yearPrefix = year + "-";
    const daily = allDaily.filter((r) => r.d.startsWith(yearPrefix));

    if (daily.length === 0) {
      throw new Error(
        `Se conectó al Sheets de "${client.name}" pero no se reconoció ninguna tabla diaria de ${year}. Pestañas revisadas: ` +
          JSON.stringify(debugInfo)
      );
    }

    res.status(200).json({
      ok: true,
      year,
      availableYears,
      client: {
        key: client.key,
        name: client.name,
        sheetUrl: `https://docs.google.com/spreadsheets/d/${yearSheetId}/edit`,
        years: clientYears,
      },
      daily,
      ultimaAgenda,
      syncedAt: new Date().toISOString(),
      debug: debugInfo,
    });
  } catch (err) {
    res.status(500).json({ ok: false, error: String(err && err.message ? err.message : err) });
  }
};
