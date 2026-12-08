# Open Speak — Compartilhar online com HTTPS gratis via Cloudflare Quick Tunnel
# Nao precisa de conta, cartao de credito ou abrir portas no roteador!

$ErrorActionPreference = 'Stop'
$Port = if ($env:PORT) { $env:PORT } else { 3000 }

Write-Host "=== Open Speak — Compartilhamento Online Gratis ===" -ForegroundColor Cyan

$cf = Get-Command cloudflared -ErrorAction SilentlyContinue
if (-not $cf) {
    Write-Host "cloudflared nao encontrado. Instalando via winget..." -ForegroundColor Yellow
    winget install --id Cloudflare.cloudflared --accept-package-agreements --accept-source-agreements
    $env:Path = [System.Environment]::GetEnvironmentVariable("Path","Machine") + ";" + [System.Environment]::GetEnvironmentVariable("Path","User")
}

Write-Host "Iniciando servidor Open Speak na porta $Port..." -ForegroundColor Green
$serverProc = Start-Process -FilePath "node" -ArgumentList "server/index.js" -WorkingDirectory "$PSScriptRoot\.." -PassThru

try {
    Start-Sleep -Seconds 1
    Write-Host "Abrindo tunel HTTPS publico (envie o link https://...trycloudflare.com para seus amigos)..." -ForegroundColor Cyan
    cloudflared tunnel --url "http://localhost:$Port"
} finally {
    if ($serverProc -and -not $serverProc.HasExited) {
        Stop-Process -Id $serverProc.Id -Force
    }
}
