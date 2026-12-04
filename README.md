# Tablero Ejecutivo Google Maps Platform (2025 vs 2026 YTD)
## Vicepresidencia de Producto & Estrategia Comercial

Dashboard gerencial autónomo e interactivo con **actualización diaria automática desde BigQuery** hacia Vercel (`https://informe-gmp-servinformacion.vercel.app/`).

### Arquitectura de Actualización Automática (Sin Service Account JSON)
- **Script de extracción:** `scripts/refresh-dashboard.mjs` consulta `servin-maps-dev.bd_places_ins.consumo_maps_wilson_2026` usando las credenciales locales ADC del equipo (sin llaves JSON ni aprobaciones de IAM), recalcula todos los KPIs, cohortes, curvas mensuales y SKUs, y actualiza `data.js` e `index.html`.
- **Automatización diaria en Windows:** Tarea programada `Servinformacion_GMP_Dashboard_Daily_Refresh` ejecuta `scripts/auto-refresh-and-push.ps1` todos los días a las **07:30 a. m.** (con recuperación automática si el equipo se enciende más tarde).
- **Despliegue:** Al detectar cambios en `index.html` / `data.js`, hace `git commit && git push` a `main` y Vercel redespliega en ~15 segundos.

### Ejecución manual bajo demanda
```powershell
powershell -ExecutionPolicy Bypass -File scripts/auto-refresh-and-push.ps1
```

---
**Autor:** Wilson Pinto (BDM & Solutions Architect - Servinformación)  
**Fuente:** BigQuery Google Maps Analytics (`servin-maps-dev`)
