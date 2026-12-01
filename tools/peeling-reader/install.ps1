# Installs the Tierra peeling reader on this machine. Run once, in PowerShell opened "as administrator":
#   powershell -ExecutionPolicy Bypass -File install.ps1
# The backend address is fixed at the top of this file.
# It asks for the database password and the backend key (typed hidden, never shown or logged),
# copies the reader to C:\ProgramData\TierraPeeling, and adds a scheduled task that runs it every 2 minutes.
# To remove everything: uninstall.ps1
param(
    # The Tierra backend. Change this one line if the address ever changes.
    [string]$BackendUrl = 'https://backend-production-b776d.up.railway.app',
    [string]$SqlServer = '192.168.1.61,1433',
    [string]$Database = 'RL_RDWB',
    [string]$SqlUser = 'tierra_ro'
)
$ErrorActionPreference = 'Stop'
$task = 'TierraPeelingReader'
$target = Join-Path $env:ProgramData 'TierraPeeling'
$here = Split-Path -Parent $MyInvocation.MyCommand.Path

$me = New-Object Security.Principal.WindowsPrincipal([Security.Principal.WindowsIdentity]::GetCurrent())
if (-not $me.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { throw 'Open PowerShell as administrator and run this again.' }
if ($PSVersionTable.PSVersion.Major -lt 3) { throw "PowerShell 3 or newer is needed; this machine has $($PSVersionTable.PSVersion)." }

function Reveal([Security.SecureString]$s) {
    $p = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($s)
    try { return [Runtime.InteropServices.Marshal]::PtrToStringBSTR($p) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($p) }
}

if ($BackendUrl -like '*PUT-BACKEND-ADDRESS-HERE*') { throw 'Set the backend address at the top of install.ps1 first.' }
$BackendUrl = $BackendUrl.TrimEnd('/')
if ($BackendUrl -notlike 'https://*') { throw 'The backend address must start with https://' }
if ($BackendUrl -notlike '*/ingest/peeling') { $BackendUrl = "$BackendUrl/ingest/peeling" }

$sqlPassword = Reveal (Read-Host "Database password for $SqlUser" -AsSecureString)
$ingestKey = Reveal (Read-Host 'Backend key (PEELING_INGEST_KEY)' -AsSecureString)
if (-not $sqlPassword -or -not $ingestKey) { throw 'Both the password and the key are needed.' }

Write-Host 'Checking the database...'
$b = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
$b['Data Source'] = $SqlServer; $b['Initial Catalog'] = $Database; $b['User ID'] = $SqlUser
$b['Password'] = $sqlPassword; $b['Encrypt'] = $false; $b['Connect Timeout'] = 10
$conn = New-Object System.Data.SqlClient.SqlConnection $b.ConnectionString
$conn.Open()
$cmd = $conn.CreateCommand(); $cmd.CommandText = 'SELECT COUNT(*) FROM T_Trans_Final'
Write-Host ("  ok: {0} weighments in {1}" -f $cmd.ExecuteScalar(), $Database)
$conn.Close()

Write-Host 'Checking the backend...'
[Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12
$probe = [Text.Encoding]::UTF8.GetBytes('{"source":"peeling-area","rows":[]}')
$reply = Invoke-RestMethod -Uri $BackendUrl -Method Post -Body $probe -ContentType 'application/json' `
    -Headers @{ 'x-ingest-key' = $ingestKey } -TimeoutSec 30
Write-Host "  ok: backend answered (accepted $($reply.accepted))"

New-Item -ItemType Directory -Path $target -Force | Out-Null
# Only this machine's administrators and the SYSTEM account may open the folder.
& icacls $target /inheritance:r /grant:r '*S-1-5-18:(OI)(CI)F' '*S-1-5-32-544:(OI)(CI)F' | Out-Null

Copy-Item (Join-Path $here 'reader.ps1') $target -Force
Copy-Item (Join-Path $here 'uninstall.ps1') $target -Force
@{
    sqlServer = $SqlServer; database = $Database; sqlUser = $SqlUser
    backendUrl = $BackendUrl; source = 'peeling-area'; batchSize = 200; maxBatchesPerRun = 10; historyMinutesPerRun = 1
} | ConvertTo-Json | Set-Content (Join-Path $target 'config.json') -Encoding UTF8

Add-Type -AssemblyName System.Security
$json = @{ sqlPassword = $sqlPassword; ingestKey = $ingestKey } | ConvertTo-Json -Compress
$sealed = [Security.Cryptography.ProtectedData]::Protect([Text.Encoding]::UTF8.GetBytes($json), $null, 'LocalMachine')
[IO.File]::WriteAllBytes((Join-Path $target 'secrets.bin'), $sealed)

$run = "powershell.exe -NoProfile -NonInteractive -ExecutionPolicy Bypass -File $target\reader.ps1"
& schtasks /Create /TN $task /SC MINUTE /MO 2 /RU SYSTEM /RL HIGHEST /TR $run /F | Out-Null
if ($LASTEXITCODE -ne 0) { throw 'Could not create the scheduled task.' }
& schtasks /Run /TN $task | Out-Null

Start-Sleep -Seconds 8
Write-Host "Installed in $target. The task '$task' runs every 2 minutes. Log so far:"
if (Test-Path "$target\reader.log") { Get-Content "$target\reader.log" -Tail 5 } else { Write-Host '  (no log yet; look again in 2 minutes)' }
