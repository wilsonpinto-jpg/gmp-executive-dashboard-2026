import { BigQuery } from '@google-cloud/bigquery';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const PROJECT_ID = process.env.GCP_PROJECT_ID || 'servin-maps-dev';
const TABLE_FQN = '`servin-maps-dev.bd_places_ins.consumo_maps_wilson_2026`';
const HIST_REPORT_FQN = '`master-billing-project.BILLING_MR.billing_report`';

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

function shortClientName(name) {
  return (name || 'Sin Nombre')
    .replace(/^(MX|PE|BR|PTY|EC|GTM|SALV|CO|PS|VE|NIC)\s*-\s*/i, '')
    .replace(/^(MAPS|CLOUD|CLOUD\/MAPS)\s*-\s*/i, '')
    .replace(/\s*-\s*(SERVINFORMACION|SERVIMEXICO|SERVIBRASIL|SERVIPERU|SERVIUSA|SERVIECUADOR|SERVIPANAMA|SERVISALVADOR|SERVIGUATEMALA)\s*$/i, '')
    .trim();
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

  // 3. Client Cohort Analysis (2025 full year, 2025 exact same-day YTD vs 2026 YTD, plus 2025 zero-cost activity)
  const [clientRows] = await bq.query({
    query: `
      WITH client_years AS (
        SELECT 
          billing_account_id,
          MAX(Billing_account_name) AS name,
          MIN(mesfac) AS first_mes_wilson,
          COUNTIF(SUBSTR(mesfac, 1, 4) = '2025') AS rows_2025,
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
        first_mes_wilson,
        rows_2025,
        cost_2025,
        cost_2025_ytd,
        cost_2026,
        active_2025,
        active_2026,
        ROUND(cost_2026 - cost_2025_ytd, 2) AS diff_ytd,
        CASE 
          WHEN cost_2025 = 0 AND cost_2026 > 0 THEN 'CANDIDATE_NEW'
          WHEN cost_2025 > 0 AND cost_2026 = 0 THEN 'CHURN'
          WHEN cost_2026 > cost_2025_ytd THEN 'EXPANSION'
          WHEN cost_2026 < cost_2025_ytd THEN 'CONTRACTION'
          ELSE 'FLAT'
        END AS raw_status
      FROM client_years
      ORDER BY cost_2026 DESC, cost_2025 DESC
    `
  });

  // 3b. Historical audit of CANDIDATE_NEW accounts against BILLING_MR.billing_report (2023-2025 Cloud & Maps)
  const candidateNewIds = clientRows
    .filter(c => c.raw_status === 'CANDIDATE_NEW')
    .map(c => c.billing_account_id);

  const histMap = {};
  if (candidateNewIds.length > 0) {
    try {
      const [histRows] = await bq.query({
        query: `
          SELECT
            billing_account_id,
            MIN(month) AS first_month_any_gcp,
            ROUND(SUM(CASE WHEN SUBSTR(month, 1, 4) <= '2024' AND LOWER(Tipo) LIKE '%map%' THEN cost ELSE 0 END), 2) AS maps_cost_le2024,
            ROUND(SUM(CASE WHEN SUBSTR(month, 1, 4) <= '2025' AND LOWER(Tipo) NOT LIKE '%map%' THEN cost ELSE 0 END), 2) AS cloud_cost_le2025
          FROM ${HIST_REPORT_FQN}
          WHERE billing_account_id IN UNNEST(@ids)
          GROUP BY 1
        `,
        params: { ids: candidateNewIds }
      });
      histRows.forEach(r => { histMap[r.billing_account_id] = r; });
    } catch (e) {
      console.warn('[Refresh] Aviso: no se pudo consultar BILLING_MR.billing_report; usando solo rows_2025:', e.message);
    }
  }

  // Classify each client rigorously (distinguishing New Consoles 2026 vs Reactivated / Free Tier / Cross-Sell)
  const enrichedClients = clientRows.map(c => {
    let status = c.raw_status;
    let subStatus = '';

    if (c.raw_status === 'CANDIDATE_NEW') {
      const h = histMap[c.billing_account_id] || {};
      const existed2025FreeTier = Number(c.rows_2025) > 0;
      const paidMapsPre2025 = Number(h.maps_cost_le2024 || 0) > 0;
      const existedPre2026Gcp = Boolean(h.first_month_any_gcp && h.first_month_any_gcp < '202601');
      const hadCloudPre2026 = Number(h.cloud_cost_le2025 || 0) > 0;

      if (paidMapsPre2025) {
        status = 'REACTIVATED_CROSSSELL';
        subStatus = 'Reactivado Maps (Pre-2025)';
      } else if (existed2025FreeTier) {
        status = 'REACTIVATED_CROSSSELL';
        subStatus = 'Capa Gratuita 2025 ($0)';
      } else if (hadCloudPre2026 || existedPre2026Gcp) {
        status = 'REACTIVATED_CROSSSELL';
        subStatus = 'Cross-Sell Cloud → Maps';
      } else {
        status = 'NEW_CONSOLE';
        subStatus = `Nueva Consola (${c.first_mes_wilson || '2026'})`;
      }
    }

    return {
      ...c,
      status,
      subStatus
    };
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
  const newConsoles = enrichedClients.filter(c => c.status === 'NEW_CONSOLE');
  const reactivatedCrossSell = enrichedClients.filter(c => c.status === 'REACTIVATED_CROSSSELL');
  const allNewBilling = [...newConsoles, ...reactivatedCrossSell];
  const churned = enrichedClients.filter(c => c.status === 'CHURN');
  const expansions = enrichedClients.filter(c => c.status === 'EXPANSION');
  const contractions = enrichedClients.filter(c => c.status === 'CONTRACTION');

  const total2025_ytd = Math.round(enrichedClients.reduce((acc, c) => acc + (Number(c.cost_2025_ytd) || 0), 0));
  const total2025_full = Math.round(enrichedClients.reduce((acc, c) => acc + (Number(c.cost_2025) || 0), 0));
  const total2026 = Math.round(enrichedClients.reduce((acc, c) => acc + (Number(c.cost_2026) || 0), 0));
  const diff_ytd = total2026 - total2025_ytd;
  const diff_ytd_pct = total2025_ytd > 0 ? Number(((diff_ytd / total2025_ytd) * 100).toFixed(1)) : 0;

  const clients2025 = enrichedClients.filter(c => Number(c.active_2025) === 1).length;
  const clients2026 = enrichedClients.filter(c => Number(c.active_2026) === 1).length;
  const arpu2025 = clients2025 > 0 ? Math.round(total2025_ytd / clients2025) : 0;
  const arpu2026 = clients2026 > 0 ? Math.round(total2026 / clients2026) : 0;
  const arpuDiffPct = arpu2025 > 0 ? Number((((arpu2026 - arpu2025) / arpu2025) * 100).toFixed(1)) : 0;

  const newConsolesRev = Math.round(newConsoles.reduce((a, b) => a + (Number(b.cost_2026) || 0), 0));
  const reactivatedRev = Math.round(reactivatedCrossSell.reduce((a, b) => a + (Number(b.cost_2026) || 0), 0));
  const newLogosRev = newConsolesRev + reactivatedRev;
  const churnRev = Math.round(churned.reduce((a, b) => a + (Number(b.cost_2025_ytd) || 0), 0));
  const expansionGain = Math.round(expansions.reduce((a, b) => a + (Number(b.diff_ytd) || 0), 0));
  const contractionLoss = Math.round(contractions.reduce((a, b) => a + (Number(b.diff_ytd) || 0), 0));

  // Gross drop & Commercial absorption metrics
  const grossDrop = contractionLoss - churnRev; // negative number (e.g., -1,192,765)
  const grossDropPct = total2025_ytd > 0 ? Number(((grossDrop / total2025_ytd) * 100).toFixed(1)) : 0;
  const commercialGain = expansionGain + newConsolesRev + reactivatedRev;
  const dropAbsorbedPct = Math.abs(grossDrop) > 0
    ? Number(((commercialGain / Math.abs(grossDrop)) * 100).toFixed(1))
    : 0;

  // Sub-breakdown of Reactivated / Cross-Sell
  const reactivatedBreakdown = {
    freeTierCount: reactivatedCrossSell.filter(c => c.subStatus.includes('Capa Gratuita')).length,
    freeTierRev: Math.round(reactivatedCrossSell.filter(c => c.subStatus.includes('Capa Gratuita')).reduce((a, b) => a + Number(b.cost_2026 || 0), 0)),
    crossSellCount: reactivatedCrossSell.filter(c => c.subStatus.includes('Cross-Sell')).length,
    crossSellRev: Math.round(reactivatedCrossSell.filter(c => c.subStatus.includes('Cross-Sell')).reduce((a, b) => a + Number(b.cost_2026 || 0), 0)),
    reactivatedPre25Count: reactivatedCrossSell.filter(c => c.subStatus.includes('Reactivado')).length,
    reactivatedPre25Rev: Math.round(reactivatedCrossSell.filter(c => c.subStatus.includes('Reactivado')).reduce((a, b) => a + Number(b.cost_2026 || 0), 0))
  };

  // Net Revenue Retention (same cohort 2025 -> 2026 YTD)
  const nrr = total2025_ytd > 0
    ? Number((((total2026 - newLogosRev) / total2025_ytd) * 100).toFixed(1))
    : 0;

  const top10Rev = Math.round(enrichedClients.slice(0, 10).reduce((a, b) => a + (Number(b.cost_2026) || 0), 0));
  const top10Share = total2026 > 0 ? Number(((top10Rev / total2026) * 100).toFixed(1)) : 0;

  // Format all clients
  const allClientsFormatted = enrichedClients.map(c => {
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
      status: c.status,
      subStatus: c.subStatus || ''
    };
  });

  // Pareto of Drops Analysis (Contraction + Churn)
  const dropsSorted = allClientsFormatted
    .filter(c => c.diff < 0)
    .sort((a, b) => a.diff - b.diff);

  const totalDropsSum = dropsSorted.reduce((acc, c) => acc + c.diff, 0);

  // Detect known console migrations (same client growing in another console, e.g. OXXO KOF CO->MX, 99 MINUTOS CO->MX)
  const detectMigrationNote = (client) => {
    const upper = client.name.toUpperCase();
    if (upper.includes('OXXO KOF') && upper.includes('SERVINFORMACION')) {
      const sibling = allClientsFormatted.find(x => x.name.toUpperCase().includes('OXXO KOF') && x.name.toUpperCase().includes('SERVIMEXICO'));
      if (sibling && sibling.diff > 0) return `Migración CO→MX (+$${Math.round(sibling.diff / 1000)}k en MX)`;
    }
    if (upper.includes('99 MINUTOS') && upper.includes('SERVINFORMACION')) {
      const sibling = allClientsFormatted.find(x => x.name.toUpperCase().includes('99MINUTOS') && x.name.toUpperCase().includes('SERVIMEXICO'));
      if (sibling && sibling.diff > 0) return `Migración CO→MX (+$${Math.round(sibling.diff / 1000)}k en MX)`;
    }
    return '';
  };

  let cumDrop = 0;
  const topDrops = dropsSorted.slice(0, 10).map((c, idx) => {
    cumDrop += c.diff;
    return {
      rank: idx + 1,
      id: c.id,
      name: c.name,
      shortName: shortClientName(c.name),
      status: c.status,
      cost25_ytd: c.cost25_ytd,
      cost26: c.cost26,
      diff: c.diff,
      pctOfDrop: totalDropsSum !== 0 ? Number(((c.diff / totalDropsSum) * 100).toFixed(1)) : 0,
      cumPct: totalDropsSum !== 0 ? Number(((cumDrop / totalDropsSum) * 100).toFixed(1)) : 0,
      migrationNote: detectMigrationNote(c)
    };
  });

  const scenarioDefs = [
    { key: 'EX_TOP1', n: 1, title: 'Sin Rappi (Top 1)', shortLabel: 'Sin Rappi' },
    { key: 'EX_TOP3', n: 3, title: 'Sin Top 3 Caídas', shortLabel: 'Sin Top 3' },
    { key: 'EX_TOP5', n: 5, title: 'Sin Top 5 Caídas', shortLabel: 'Sin Top 5' },
    { key: 'EX_TOP10', n: 10, title: 'Sin Pareto Top 10', shortLabel: 'Sin Pareto Top 10' }
  ];

  const exParetoScenarios = scenarioDefs.map(def => {
    const excluded = topDrops.slice(0, def.n);
    const excl25 = excluded.reduce((a, b) => a + b.cost25_ytd, 0);
    const excl26 = excluded.reduce((a, b) => a + b.cost26, 0);
    const exclDiff = excl26 - excl25;
    const rest25 = total2025_ytd - excl25;
    const rest26 = total2026 - excl26;
    const restDiff = rest26 - rest25;
    const restGrowthPct = rest25 > 0 ? Number(((restDiff / rest25) * 100).toFixed(1)) : 0;
    const pctOfGrossDrop = totalDropsSum !== 0 ? Number(((exclDiff / totalDropsSum) * 100).toFixed(1)) : 0;
    return {
      key: def.key,
      n: def.n,
      title: def.title,
      shortLabel: def.shortLabel,
      excludedDrop: exclDiff,
      pctOfGrossDrop,
      rest25,
      rest26,
      restDiff,
      restGrowthPct,
      excludedAccounts: excluded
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
      newLogosCount: allNewBilling.length,
      newLogosRev,
      newConsolesCount: newConsoles.length,
      newConsolesRev,
      reactivatedCount: reactivatedCrossSell.length,
      reactivatedRev,
      reactivatedBreakdown,
      churnCount: churned.length,
      churnRev,
      expansionCount: expansions.length,
      expansionGain,
      contractionCount: contractions.length,
      contractionLoss,
      grossDrop,
      grossDropPct,
      commercialGain,
      dropAbsorbedPct
    },
    paretoAnalysis: {
      totalGrossDrop: totalDropsSum,
      totalDropAccounts: dropsSorted.length,
      topDrops,
      scenarios: exParetoScenarios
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

  const dataJsPath = path.join(ROOT_DIR, 'data.js');
  const dataJsContent = `window.dashboardData = ${JSON.stringify(payload)};\n`;
  fs.writeFileSync(dataJsPath, dataJsContent, 'utf8');
  console.log(`[Refresh] Actualizado ${dataJsPath} (${(dataJsContent.length / 1024).toFixed(1)} KB)`);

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
    diff_ytd_pct: payload.kpis.diff_ytd_pct,
    grossDropPct: payload.kpis.grossDropPct,
    dropAbsorbedPct: payload.kpis.dropAbsorbedPct,
    newConsoles: `${payload.kpis.newConsolesCount} ($${payload.kpis.newConsolesRev})`,
    reactivatedCrossSell: `${payload.kpis.reactivatedCount} ($${payload.kpis.reactivatedRev})`,
    exTop5Growth: payload.paretoAnalysis.scenarios.find(s => s.key === 'EX_TOP5')?.restGrowthPct + '%',
    exTop10Growth: payload.paretoAnalysis.scenarios.find(s => s.key === 'EX_TOP10')?.restGrowthPct + '%'
  });
}

main().catch((err) => {
  console.error('[Refresh] Error fatal:', err);
  process.exit(1);
});
