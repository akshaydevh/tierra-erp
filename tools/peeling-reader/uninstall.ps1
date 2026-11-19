# Removes the Tierra peeling reader: the scheduled task and its folder. Run as administrator.
& schtasks /Delete /TN 'TierraPeelingReader' /F
$target = Join-Path $env:ProgramData 'TierraPeeling'
Set-Location $env:TEMP
if (Test-Path $target) { Remove-Item $target -Recurse -Force }
Write-Host 'Removed.'
