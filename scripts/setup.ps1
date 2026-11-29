# dsh-meeting setup for Windows.
# Creates a Python venv under %USERPROFILE%\dsh-meeting, installs the capture /
# ASR dependencies, and downloads the speaker-embedding model.
#
# Usage (PowerShell):
#   .\scripts\setup.ps1
#   .\scripts\setup.ps1 -Python "C:\Python312\python.exe"
param(
  [string]$Python = "python",
  [string]$HomeDir = "$env:USERPROFILE\dsh-meeting"
)

$ErrorActionPreference = "Stop"
$models = Join-Path $HomeDir "models"
$venv = Join-Path $HomeDir "venv"
New-Item -ItemType Directory -Force $models | Out-Null

Write-Host "==> Creating venv at $venv"
if (-not (Test-Path $venv)) { & $Python -m venv $venv }
$py = Join-Path $venv "Scripts\python.exe"

Write-Host "==> Installing requirements"
& $py -m pip install --upgrade pip -q
& $py -m pip install -r (Join-Path $PSScriptRoot "..\requirements.txt")

$embed = Join-Path $models "campplus_zh.onnx"
if (-not (Test-Path $embed)) {
  Write-Host "==> Downloading speaker embedding model (CAM++, ~27 MB)"
  Invoke-WebRequest "https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_campplus_sv_zh-cn_16k-common.onnx" -OutFile $embed
}

Write-Host ""
Write-Host "Done. Add this to $env:USERPROFILE\.dsh\meeting.json :"
Write-Host (@{ python = $py } | ConvertTo-Json)
Write-Host ""
Write-Host "Whisper large-v3 will download automatically on first transcription (about 3 GB)."
Write-Host "Restart DeepSeek Harness, then open the 会议 tab."
