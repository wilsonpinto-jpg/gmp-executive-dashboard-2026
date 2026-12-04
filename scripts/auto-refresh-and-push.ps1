# Refresco diario automatico del Tablero Ejecutivo GMP -> GitHub -> Vercel
# Usa las credenciales locales ADC de Google Cloud (sin requerir Service Account JSON)

$ErrorActionPreference = "Stop"
$RepoDir = Split-Path -Parent $PSScriptRoot
$LogDir = Join-Path $RepoDir "logs"
if (!(Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$LogFile = Join-Path $LogDir "refresh.log"

function Write-Log($msg) {
  $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  "[$ts] $msg" | Out-File -FilePath $LogFile -Append -Encoding utf8
}

try {
  Set-Location $RepoDir
  Write-Log "=== Iniciando refresco diario de BigQuery ==="

  # Asegurar que el repo local este sincronizado antes de escribir
  git pull --rebase origin main 2>&1 | ForEach-Object { Write-Log $_ }

  # Ejecutar extraccion de BigQuery y regeneracion de data.js + index.html
  node scripts/refresh-dashboard.mjs 2>&1 | ForEach-Object { Write-Log $_ }
  if ($LASTEXITCODE -ne 0) {
    throw "refresh-dashboard.mjs finalizo con codigo $LASTEXITCODE"
  }

  # Verificar si hubo cambios reales en los datos
  git diff --quiet index.html data.js
  if ($LASTEXITCODE -eq 0) {
    Write-Log "Sin cambios respecto al ultimo corte publicado."
  } else {
    $DateLabel = Get-Date -Format "yyyy-MM-dd HH:mm"
    git add index.html data.js
    git commit -m "chore(data): refresco automatico diario BigQuery ($DateLabel)" 2>&1 | ForEach-Object { Write-Log $_ }
    git push origin main 2>&1 | ForEach-Object { Write-Log $_ }
    Write-Log "Push completado. Vercel desplegara automaticamente en ~15 segundos."
  }
} catch {
  Write-Log "ERROR: $($_.Exception.Message)"
  exit 1
}
