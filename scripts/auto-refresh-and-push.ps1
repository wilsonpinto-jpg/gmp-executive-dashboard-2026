# Refresco diario automatico del Tablero Ejecutivo GMP -> GitHub -> Vercel
# Usa las credenciales locales ADC de Google Cloud (sin requerir Service Account JSON)

$ErrorActionPreference = "Continue"
$RepoDir = Split-Path -Parent $PSScriptRoot
$LogDir = Join-Path $RepoDir "logs"
if (!(Test-Path $LogDir)) { New-Item -ItemType Directory -Path $LogDir -Force | Out-Null }
$LogFile = Join-Path $LogDir "refresh.log"

function Write-Log($msg) {
  $ts = Get-Date -Format "yyyy-MM-dd HH:mm:ss"
  "[$ts] $msg" | Out-File -FilePath $LogFile -Append -Encoding utf8
}

function Invoke-Native($exe, $arguments) {
  $output = & $exe @arguments 2>&1
  foreach ($line in $output) { Write-Log "$line" }
  return $LASTEXITCODE
}

Set-Location $RepoDir
Write-Log "=== Iniciando refresco diario de BigQuery ==="

# 1. Sincronizar repo local
$code = Invoke-Native "git" @("pull", "--rebase", "origin", "main")
if ($code -ne 0) {
  Write-Log "ERROR: git pull fallo con codigo $code"
  exit $code
}

# 2. Consultar BigQuery y regenerar data.js + index.html
$code = Invoke-Native "node" @("scripts/refresh-dashboard.mjs")
if ($code -ne 0) {
  Write-Log "ERROR: refresh-dashboard.mjs fallo con codigo $code"
  exit $code
}

# 3. Verificar cambios y publicar a GitHub (dispara deploy automatico en Vercel)
& git diff --quiet index.html data.js
if ($LASTEXITCODE -eq 0) {
  Write-Log "Sin cambios respecto al ultimo corte publicado."
} else {
  $DateLabel = Get-Date -Format "yyyy-MM-dd HH:mm"
  Invoke-Native "git" @("add", "index.html", "data.js") | Out-Null
  $code = Invoke-Native "git" @("commit", "-m", "chore(data): refresco automatico diario BigQuery ($DateLabel)")
  if ($code -ne 0) {
    Write-Log "ERROR: git commit fallo con codigo $code"
    exit $code
  }
  $code = Invoke-Native "git" @("push", "origin", "main")
  if ($code -ne 0) {
    Write-Log "ERROR: git push fallo con codigo $code"
    exit $code
  }
  Write-Log "Refresco y push completados con exito. Vercel desplegara en ~15 segundos."
}
