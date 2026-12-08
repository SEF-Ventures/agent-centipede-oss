$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot
Start-Process "http://127.0.0.1:5177"
npm run dev
