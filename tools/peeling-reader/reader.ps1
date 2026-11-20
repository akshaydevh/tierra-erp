# Tierra peeling reader. Runs every 5 minutes from a scheduled task.
# Reads new weighments from the weighing database (SELECT only) and posts them to the Tierra backend.
# Settings: config.json. Secrets: secrets.bin (written by install.ps1). Position: state.json. Log: reader.log.
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$logFile = Join-Path $dir 'reader.log'
$stateFile = Join-Path $dir 'state.json'

function Log([string]$text) {
    if ((Test-Path $logFile) -and ((Get-Item $logFile).Length -gt 1MB)) {
        Move-Item $logFile (Join-Path $dir 'reader.old.log') -Force
    }
    Add-Content -Path $logFile -Value ("{0}  {1}" -f (Get-Date -Format 'yyyy-MM-dd HH:mm:ss'), $text) -Encoding UTF8
}

function Text($value) {
    if ($value -is [DBNull] -or $null -eq $value) { return $null }
    $s = ([string]$value).Trim()
    if ($s -eq '') { return $null }
    return $s
}

function Number($value) {
    if ($value -is [DBNull] -or $null -eq $value) { return $null }
    return [double]$value
}

# The PC's clock is India time and the database stores it without a zone.
function Stamp([datetime]$value) { return $value.ToString('yyyy-MM-ddTHH:mm:ss') + '+05:30' }

try {
    Add-Type -AssemblyName System.Security
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    $config = Get-Content (Join-Path $dir 'config.json') -Raw | ConvertFrom-Json
    $sealed = [IO.File]::ReadAllBytes((Join-Path $dir 'secrets.bin'))
    $plain = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, 'LocalMachine')
    $secrets = [Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json

    $builder = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
    $builder['Data Source'] = $config.sqlServer
    $builder['Initial Catalog'] = $config.database
    $builder['User ID'] = $config.sqlUser
    $builder['Password'] = $secrets.sqlPassword
    $builder['Encrypt'] = $false   # the 2014 server cannot do modern TLS
    $builder['Connect Timeout'] = 10
    $builder['Application Name'] = 'TierraPeelingReader'
    $conn = New-Object System.Data.SqlClient.SqlConnection $builder.ConnectionString
    $conn.Open()

    try {
        if (-not (Test-Path $stateFile)) {
            # First run: start from the newest row, send no history.
            $cmd = $conn.CreateCommand()
            $cmd.CommandText = 'SELECT ISNULL(MAX(S_No), 0) FROM T_Trans_Final'
            $start = [long]$cmd.ExecuteScalar()
            Set-Content -Path $stateFile -Value (@{ lastSNo = $start } | ConvertTo-Json) -Encoding UTF8
            Log "first run: starting after S_No $start"
            return
        }

        $last = [long](Get-Content $stateFile -Raw | ConvertFrom-Json).lastSNo
        $sent = 0

        for ($batch = 0; $batch -lt [int]$config.maxBatchesPerRun; $batch++) {
            $cmd = $conn.CreateCommand()
            $cmd.CommandTimeout = 30
            $cmd.CommandText = 'SELECT TOP (@n) * FROM T_Trans_Final WHERE S_No > @last ORDER BY S_No'
            [void]$cmd.Parameters.AddWithValue('@n', [int]$config.batchSize)
            [void]$cmd.Parameters.AddWithValue('@last', $last)
            $table = New-Object System.Data.DataTable
            $adapter = New-Object System.Data.SqlClient.SqlDataAdapter $cmd
            [void]$adapter.Fill($table)
            if ($table.Rows.Count -eq 0) { break }

            $rows = New-Object System.Collections.ArrayList
            foreach ($r in $table.Rows) {
                $raw = @{}
                foreach ($col in $table.Columns) {
                    $name = $col.ColumnName
                    if ($name -like 'Image*') { continue }
                    $v = $r[$name]
                    if ($v -is [DBNull]) { continue }
                    if ($v -is [datetime]) { $raw[$name] = Stamp $v }
                    elseif ($v -is [string]) { if ($v.Trim() -ne '') { $raw[$name] = $v.Trim() } }
                    elseif ($v -is [decimal] -or $v -is [double] -or $v -is [single]) { if ([double]$v -ne 0) { $raw[$name] = [double]$v } }
                    elseif ($v -is [int] -or $v -is [long] -or $v -is [int16] -or $v -is [byte]) { if ($v -ne 0) { $raw[$name] = [long]$v } }
                    elseif ($v -is [bool]) { $raw[$name] = $v }
                    else { $raw[$name] = [string]$v }
                }
                $when = $r['Create_Date']
                if ($when -is [DBNull]) { $when = $r['DateTime_In'] }
                if ($when -is [DBNull]) { $when = Get-Date }
                $product = Text $r['Entry_Product_Name']
                if (-not $product) { $product = Text $r['Product_Code'] }
                [void]$rows.Add(@{
                    sNo       = [long]$r['S_No']
                    ticketNo  = Text $r['Ticket_no']
                    weighedAt = Stamp ([datetime]$when)
                    cardNo    = Text $r['Card_No']
                    product   = $product
                    netKg     = Number $r['Net_wt']
                    grossKg   = Number $r['Gross_wt']
                    tareKg    = Number $r['Tare_wt']
                    raw       = $raw
                })
            }

            $body = @{ source = $config.source; rows = @($rows) } | ConvertTo-Json -Depth 6 -Compress
            $bytes = [Text.Encoding]::UTF8.GetBytes($body)
            $reply = Invoke-RestMethod -Uri $config.backendUrl -Method Post -Body $bytes `
                -ContentType 'application/json; charset=utf-8' -Headers @{ 'x-ingest-key' = $secrets.ingestKey } -TimeoutSec 60
            if ([int]$reply.accepted -ne $rows.Count) { throw "backend accepted $($reply.accepted) of $($rows.Count) rows" }

            # Move on only after the backend has confirmed the batch.
            $last = [long]$table.Rows[$table.Rows.Count - 1]['S_No']
            Set-Content -Path $stateFile -Value (@{ lastSNo = $last } | ConvertTo-Json) -Encoding UTF8
            $sent += $rows.Count
        }

        if ($sent -gt 0) { Log "sent $sent rows, now at S_No $last" }
    }
    finally {
        $conn.Close()
    }
}
catch {
    Log ("ERROR: " + $_.Exception.Message)
    exit 1
}
