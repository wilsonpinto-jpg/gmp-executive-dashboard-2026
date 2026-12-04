import { BigQuery } from '@google-cloud/bigquery';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PROJECT_ID = process.env.GCP_PROJECT_ID || 'servin-maps-dev';
const TABLE_FQN = '`servin-maps-dev.bd_places_ins.consumo_maps_wilson_2026`';

const bq = new BigQuery({ projectId: PROJECT_ID });

function formatBogotaTimestamp(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    day: '2-digit',
    month: 'short',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    hour12: true
  });
  return fmt.format(date);
}

function formatBogotaDateShort(date = new Date()) {
  const fmt = new Intl.DateTimeFormat('es-CO', {
    timeZone: 'America/Bogota',
    day: '2-digit',
    month: 'short',
    year: 'numeric'
  });
  return fmt.format(date);
}

async function fetchBigQueryData() {
  console.log(`[Refresh] Conectando a BigQuery (${PROJECT_ID})...`);

  // 1. Freshness & date bounds
  const [freshRows] = await bq.query({
    query: `
      SELECT
        MAX(mesfac) AS max_mes,
        COUNT(*) AS total_rows,
        CURRENT_DATE('America/Bogota') AS today_col,
        DATE_SUB(CURRENT_DATE('America/Bogota'), INTERVAL 1 YEAR) AS ytd_2025_cutoff
      FROM ${TABLE_FQN}
    `
  });
  const freshness = freshRows[0];
  const maxMes = freshness.max_mes || '202612';
  const latestMonth2026 = Math.min(12, Math.max(1, parseInt(maxMes.slice(4, 6), 10) || 12));

  // 2. Monthly revenue 2025 vs 2026
  const [monthlyRows] = await bq.query({
    query: `
      SELECT 
        SUBSTR(mesfac, 5, 2) AS mes_num,
        ROUND(SUM(CASE WHEN SUBSTR(mesfac, 1, 4) = '2025' THEN cost ELSE 0 END), 2) AS cost_2025,
        ROUND(SUM(CASE WHEN SUBSTR(mesfac, 1, 4) = '2026' THEN cost ELSE 0 END), 2) AS cost_2026,
        COUNT(DISTINCT CASE WHEN SUBSTR(mesfac, 1, 4) = '2025' AND cost > 0 THEN billing_account_id END) AS clients_2025,
        COUNT(DISTINCT CASE WHEN SUBSTR(mesfac, 1, 4) = '2026' AND cost > 0 THEN billing_account_id END) AS clients_2026
      FROM ${TABLE_FQN}
      GROUP BY 1
      ORDER BY 1
    `
  });

  // 3. Client Cohort Analysis (2025 full year, 2025 exact same-day YTD vs 2026 YTD)
  const [clientRows] = await bq.query({
    query: `
      WITH client_years AS (
        SELECT 
          billing_account_id,
          MAX(Billing_account_name) AS name,
          ROUND(SUM(CASE WHEN SUBSTR(mesfac, 1, 4) = '2025' THEN cost ELSE 0 END), 2) AS cost_2025,
          ROUND(SUM(CASE WHEN SUBSTR(mesfac, 1, 4) = '2025' AND usage_start_time <= DATE_SUB(CURRENT_DATE('America/Bogota'), INTERVAL 1 YEAR) THEN cost ELSE 0 END), 2) AS cost_2025_ytd,
          ROUND(SUM(CASE WHEN SUBSTR(mesfac, 1, 4) = '2026' THEN cost ELSE 0 END), 2) AS cost_2026,
          MAX(CASE WHEN SUBSTR(mesfac, 1, 4) = '2025' THEN 1 ELSE 0 END) AS active_2025,
          MAX(CASE WHEN SUBSTR(mesfac, 1, 4) = '2026' THEN 1 ELSE 0 END) AS active_2026
        FROM ${TABLE_FQN}
        GROUP BY 1
      )
      SELECT 
        billing_account_id,
        name,
        cost_2025,
        cost_2025_ytd,
        cost_2026,
        active_2025,
        active_2026,
        ROUND(cost_2026 - cost_2025_ytd, 2) AS diff_ytd,
        CASE 
          WHEN cost_2025 = 0 AND cost_2026 > 0 THEN 'NEW_LOGO'
          WHEN cost_2025 > 0 AND cost_2026 = 0 THEN 'CHURN'
          WHEN cost_2026 > cost_2025_ytd THEN 'EXPANSION'
          WHEN cost_2026 < cost_2025_ytd THEN 'CONTRACTION'
          ELSE 'FLAT'
        END AS status
      FROM client_years
      ORDER BY cost_2026 DESC, cost_2025 DESC
    `
  });

  // 4. Top SKUs (2025 full, 2025 exact same-day YTD, 2026 YTD)
  const [skuRows] = await bq.query({
    query: `
      SELECT 
        skudesc,
        ROUND(SUM(CASE WHEN SUBSTR(mesfac, 1, 4) = '2025' THEN cost ELSE 0 END), 2) AS cost_2025,
        ROUND(SUM(CASE WHEN SUBSTR(mesfac, 1, 4) = '2025' AND usage_start_time <= DATE_SUB(CURRENT_DATE('America/Bogota'), INTERVAL 1 YEAR) THEN cost ELSE 0 END), 2) AS cost_2025_ytd,
        ROUND(SUM(CASE WHEN SUBSTR(mesfac, 1, 4) = '2026' THEN cost ELSE 0 END), 2) AS cost_2026,
        COUNT(DISTINCT CASE WHEN SUBSTR(mesfac, 1, 4) = '2025' AND cost > 0 THEN billing_account_id END) AS clients_2025,
        COUNT(DISTINCT CASE WHEN SUBSTR(mesfac, 1, 4) = '2026' AND cost > 0 THEN billing_account_id END) AS clients_2026
      FROM ${TABLE_FQN}
      GROUP BY 1
      ORDER BY cost_2026 DESC
      LIMIT 30
    `
  });

  // Format monthly arrays
  const monthsLabel = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];
  const monthly2025 = [];
  const monthly2026 = [];
  const activeClients2025 = [];
  const activeClients2026 = [];

  for (let i = 1; i <= 12; i++) {
    const mStr = i.toString().padStart(2, '0');
    const found = monthlyRows.find(m => m.mes_num === mStr);
    if (found) {
      monthly2025.push(Math.round(Number(found.cost_2025) || 0));
      monthly2026.push(i <= latestMonth2026 ? Math.round(Number(found.cost_2026) || 0) : null);
      activeClients2025.push(Number(found.clients_2025) || 0);
      activeClients2026.push(i <= latestMonth2026 ? (Number(found.clients_2026) || 0) : null);
    } else {
      monthly2025.push(0);
      monthly2026.push(null);
      activeClients2025.push(0);
      activeClients2026.push(null);
    }
  }

  // Cohorts
  const newLogos = clientRows.filter(c => c.status === 'NEW_LOGO');
  const churned = clientRows.filter(c => c.status === 'CHURN');
  const expansions = clientRows.filter(c => c.status === 'EXPANSION');
  const contractions = clientRows.filter(c => c.status === 'CONTRACTION');

  const total2025_ytd = Math.round(clientRows.reduce((acc, c) => acc + (Number(c.cost_2025_ytd) || 0), 0));
  const total2025_full = Math.round(clientRows.reduce((acc, c) => acc + (Number(c.cost_2025) || 0), 0));
  const total2026 = Math.round(clientRows.reduce((acc, c) => acc + (Number(c.cost_2026) || 0), 0));
  const diff_ytd = total2026 - total2025_ytd;
  const diff_ytd_pct = total2025_ytd > 0 ? Number(((diff_ytd / total2025_ytd) * 100).toFixed(1)) : 0;

  const clients2025 = clientRows.filter(c => Number(c.active_2025) === 1).length;
  const clients2026 = clientRows.filter(c => Number(c.active_2026) === 1).length;
  const arpu2025 = clients2025 > 0 ? Math.round(total2025_ytd / clients2025) : 0;
  const arpu2026 = clients2026 > 0 ? Math.round(total2026 / clients2026) : 0;
  const arpuDiffPct = arpu2025 > 0 ? Number((((arpu2026 - arpu2025) / arpu2025) * 100).toFixed(1)) : 0;

  const newLogosRev = Math.round(newLogos.reduce((a, b) => a + (Number(b.cost_2026) || 0), 0));
  const churnRev = Math.round(churned.reduce((a, b) => a + (Number(b.cost_2025_ytd) || 0), 0));
  const expansionGain = Math.round(expansions.reduce((a, b) => a + (Number(b.diff_ytd) || 0), 0));
  const contractionLoss = Math.round(contractions.reduce((a, b) => a + (Number(b.diff_ytd) || 0), 0));

  // Net Revenue Retention (same cohort 2025 -> 2026 YTD)
  const nrr = total2025_ytd > 0
    ? Number((((total2026 - newLogosRev) / total2025_ytd) * 100).toFixed(1))
    : 0;

  const top10Rev = Math.round(clientRows.slice(0, 10).reduce((a, b) => a + (Number(b.cost_2026) || 0), 0));
  const top10Share = total2026 > 0 ? Number(((top10Rev / total2026) * 100).toFixed(1)) : 0;

  // Format all clients
  const allClientsFormatted = clientRows.map(c => {
    const c25 = Math.round(Number(c.cost_2025) || 0);
    const c25Ytd = Math.round(Number(c.cost_2025_ytd) || 0);
    const c26 = Math.round(Number(c.cost_2026) || 0);
    const diff = Math.round(Number(c.diff_ytd) || 0);
    return {
      id: c.billing_account_id,
      name: c.name || 'Sin Nombre Registrado',
      cost25: c25,
      cost25_ytd: c25Ytd,
      cost26: c26,
      diff,
      diffPct: c25Ytd > 0
        ? (((c26 - c25Ytd) / c25Ytd) * 100).toFixed(1) + '%'
        : (c26 > 0 ? '+100%' : '-100%'),
      status: c.status
    };
  });

  // Format Top SKUs
  const topSkus = skuRows.slice(0, 10).map(s => {
    const c25Ytd = Math.round(Number(s.cost_2025_ytd) || 0);
    const c26 = Math.round(Number(s.cost_2026) || 0);
    return {
      name: s.skudesc,
      cost25_ytd: c25Ytd,
      cost26: c26,
      growthPct: c25Ytd > 0 ? (((c26 - c25Ytd) / c25Ytd) * 100).toFixed(1) : '+100',
      clients26: Number(s.clients_2026) || 0
    };
  });

  // Helper to find specific key SKUs for executive cards and donut
  const findSku = (exactName) => {
    const row = skuRows.find(s => (s.skudesc || '').toLowerCase() === exactName.toLowerCase());
    const c25 = Math.round(Number(row?.cost_2025_ytd) || 0);
    const c26 = Math.round(Number(row?.cost_2026) || 0);
    const pct = c25 > 0 ? Number((((c26 - c25) / c25) * 100).toFixed(1)) : 0;
    const share = total2026 > 0 ? Number(((c26 / total2026) * 100).toFixed(1)) : 0;
    return { name: row?.skudesc || exactName, cost25_ytd: c25, cost26: c26, growthPct: pct, share };
  };

  const skuDynamicMaps = findSku('Dynamic Maps');
  const skuGeocoding = findSku('Geocoding');
  const skuRoutesPro = findSku('Routes: Compute Routes Pro');
  const skuPlacesPro = findSku('Places API Place Details Pro');
  const skuPlacesLegacy = findSku('Places Details');

  const top5DonutSum = skuDynamicMaps.cost26 + skuGeocoding.cost26 + skuRoutesPro.cost26 + skuPlacesPro.cost26 + skuPlacesLegacy.cost26;
  const otrosSkusCost = Math.max(0, total2026 - top5DonutSum);

  const skuDonut = {
    labels: ['Dynamic Maps', 'Geocoding', 'Routes Pro', 'Places Pro', 'Places Legacy', 'Otros SKUs'],
    series: [
      skuDynamicMaps.cost26,
      skuGeocoding.cost26,
      skuRoutesPro.cost26,
      skuPlacesPro.cost26,
      skuPlacesLegacy.cost26,
      otrosSkusCost
    ]
  };

  // Pipeline Won / In-Contract (Avianca & Metro de Santiago)
  const pipelineWon = [
    {
      name: 'Avianca Holdings S.A. (Check-in USA)',
      id: 'Deal CRM: 006Kf00000PixwBIAR',
      stage: 'Stage 3 - En Firma de Contrato (Aprobado Nov-20)',
      amountEst: '$113,544 USD (Google) / $25,000 USD (Servi)',
      statusInfo: 'Cliente Enterprise ganado comercialmente. Inicio de facturación en consola proyectado para cierre Q4-2026 / Q1-2027.'
    },
    {
      name: 'Empresa de Transporte de Pasajeros Metro SA (Metro de Santiago)',
      id: 'Subcuenta: 01C8A7-6E42A6-E18C09',
      stage: 'Stage 4a - Closed Won (Activada en Consola Oct-30)',
      amountEst: '$9,354 USD (Créditos 6 meses)',
      statusInfo: 'Contrato adjudicado y subcuenta técnica activada el 30 de octubre de 2026. Consumo entra en el ciclo de facturación Q4-2026.'
    }
  ];

  const now = new Date();
  return {
    meta: {
      lastUpdatedIso: now.toISOString(),
      lastUpdatedLabel: formatBogotaTimestamp(now),
      cutoffDateLabel: formatBogotaDateShort(now),
      latestMonth2026,
      maxMes,
      totalRowsAudited: Number(freshness.total_rows) || 0,
      source: 'BigQuery (servin-maps-dev.bd_places_ins.consumo_maps_wilson_2026)'
    },
    monthsLabel,
    monthly2025,
    monthly2026,
    activeClients2025,
    activeClients2026,
    kpis: {
      total2025_ytd,
      total2025_full,
      total2026,
      diff_ytd,
      diff_ytd_pct,
      clients2025,
      clients2026,
      clientsDiff: clients2026 - clients2025,
      clientsDiffPct: clients2025 > 0 ? Number((((clients2026 - clients2025) / clients2025) * 100).toFixed(1)) : 0,
      arpu2025,
      arpu2026,
      arpuDiffPct,
      nrr,
      top10Rev,
      top10Share,
      newLogosCount: newLogos.length,
      newLogosRev,
      churnCount: churned.length,
      churnRev,
      expansionCount: expansions.length,
      expansionGain,
      contractionCount: contractions.length,
      contractionLoss
    },
    keySkus: {
      dynamicMaps: skuDynamicMaps,
      geocoding: skuGeocoding,
      routesPro: skuRoutesPro,
      placesPro: skuPlacesPro,
      placesLegacy: skuPlacesLegacy
    },
    skuDonut,
    allClients: allClientsFormatted,
    pipelineWon,
    topSkus
  };
}

async function main() {
  const payload = await fetchBigQueryData();

  // 1. Write data.js
  const dataJsPath = path.join(ROOT_DIR, 'data.js');
  const dataJsContent = `window.dashboardData = ${JSON.stringify(payload)};\n`;
  fs.writeFileSync(dataJsPath, dataJsContent, 'utf8');
  console.log(`[Refresh] Actualizado ${dataJsPath} (${(dataJsContent.length / 1024).toFixed(1)} KB)`);

  // 2. Inject into index.html between markers
  const indexPath = path.join(ROOT_DIR, 'index.html');
  let html = fs.readFileSync(indexPath, 'utf8');
  const startMarker = '<!-- DASHBOARD_DATA_START -->';
  const endMarker = '<!-- DASHBOARD_DATA_END -->';

  if (html.includes(startMarker) && html.includes(endMarker)) {
    const startIdx = html.indexOf(startMarker) + startMarker.length;
    const endIdx = html.indexOf(endMarker);
    const injection = `\n  <script>\nwindow.dashboardData=${JSON.stringify(payload)};\n  </script>\n  `;
    html = html.slice(0, startIdx) + injection + html.slice(endIdx);
    fs.writeFileSync(indexPath, html, 'utf8');
    console.log(`[Refresh] Inyectado payload actualizado en ${indexPath}`);
  } else {
    console.warn('[Refresh] Marcadores DASHBOARD_DATA_START/END no encontrados en index.html; se actualizó únicamente data.js');
  }

  console.log('[Refresh] Resumen KPIs actualizados:', {
    corte: payload.meta.lastUpdatedLabel,
    total2025_ytd: payload.kpis.total2025_ytd,
    total2026: payload.kpis.total2026,
    diff_ytd: payload.kpis.diff_ytd,
    diff_ytd_pct: payload.kpis.diff_ytd_pct,
    nov2026: payload.monthly2026[10],
    dic2026: payload.monthly2026[11],
    clients2026: payload.kpis.clients2026,
    nrr: payload.kpis.nrr,
    routesPro: payload.keySkus.routesPro
  });
}

main().catch((err) => {
  console.error('[Refresh] Error fatal:', err);
  process.exit(1);
});
