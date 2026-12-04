# Tablero Ejecutivo Google Maps Platform (2025 vs 2026 YTD)
## Vicepresidencia de Producto & Estrategia Comercial

Dashboard gerencial autónomo e interactivo con **actualización diaria automática desde BigQuery** hacia Vercel (`https://informe-gmp-servinformacion.vercel.app/`).

### Arquitectura de Actualización Automática
- **Script de extracción:** `scripts/refresh-dashboard.mjs` consulta `servin-maps-dev.bd_places_ins.consumo_maps_wilson_2026`, recalcula todos los KPIs, cohortes, curvas mensuales y SKUs, y actualiza `data.js` e `index.html`.
- **Workflow diario:** `.github/workflows/daily-refresh.yml` se ejecuta todos los días a las **07:00 a. m. hora Colombia** (`0 12 * * *` UTC) y también permite ejecución manual desde la pestaña **Actions** en GitHub.
- **Despliegue:** Al detectar cambios en `index.html` / `data.js`, hace commit automático a `main` y Vercel redespliega en segundos.

### Configuración única del Secret en GitHub (para habilitar el cron automático)
1. En GCP (`servin-maps-dev`), crear o usar una Service Account con roles de solo lectura: `roles/bigquery.dataViewer` y `roles/bigquery.jobUser`.
2. Descargar la llave JSON de esa Service Account.
3. En GitHub → **Settings → Secrets and variables → Actions → New repository secret**:
   - **Name:** `GCP_SA_KEY`
   - **Value:** contenido completo del archivo JSON de la Service Account.

### Ejecución manual local
```bash
npm install
npm run refresh
```

---
**Autor:** Wilson Pinto (BDM & Solutions Architect - Servinformación)  
**Fuente:** BigQuery Google Maps Analytics (`servin-maps-dev`)
