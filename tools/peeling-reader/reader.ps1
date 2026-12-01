# Tierra peeling reader. Started every 2 minutes by a scheduled task; one script does everything.
#
# Each run:
#   1. Sends weighments added since the last run (SELECT only, from T_Trans_Final).
#   2. Then spends the rest of its time budget sending past weighments, oldest first, until all are sent.
#   3. Tells the backend its state: weighing PC on or off, how far it has got, its last error.
#
# The weighing PC is switched off after each day's peeling. That is normal, not an error: the reader notes
# it once, then waits 2, 5, 10, 10... minutes between attempts, and carries on when the PC is back.
# Its place is saved only after the backend confirms a batch, so nothing is lost or skipped.
#
# Settings: config.json. Secrets: secrets.bin (written by install.ps1). Place and health: state.json. Log: reader.log.
$ErrorActionPreference = 'Stop'
$dir = Split-Path -Parent $MyInvocation.MyCommand.Path
$logFile = Join-Path $dir 'reader.log'
$stateFile = Join-Path $dir 'state.json'
$started = Get-Date

$PC_WAITS = @(2, 5, 10)         # minutes between attempts while the weighing PC or the backend does not answer
$AUTH_WAIT = 60                 # minutes after a refused password or key: only a person can fix that
$HISTORY_BATCH = 500
# The weighing software's own running number for a weighment. (S_No is empty on every row; Serial_No is a
# 17-digit timestamp, too long to travel as a number.) The backend stores it as s_no.
$CURSOR = 'RecS_no'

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

# state.json, with defaults for anything an older version did not write.
function LoadState {
    $s = @{
        lastSNo = $null; historySNo = 0; historyCeiling = $null; historyDone = $false
        cursor = $null; pcState = 'on'; pcSince = (Get-Date).ToString('s')
        failures = 0; nextTryAt = $null; lastProblem = $null
    }
    if (Test-Path $stateFile) {
        $saved = Get-Content $stateFile -Raw | ConvertFrom-Json
        foreach ($p in $saved.PSObject.Properties) { $s[$p.Name] = $p.Value }
    }
    # A place saved against a different numbering column means nothing now: start over.
    if ($s.cursor -ne $CURSOR) {
        $s.cursor = $CURSOR; $s.lastSNo = $null; $s.historySNo = 0; $s.historyCeiling = $null; $s.historyDone = $false
    }
    return $s
}

function SaveState { Set-Content -Path $stateFile -Value ($state | ConvertTo-Json) -Encoding UTF8 }

# A 2-second knock on the database port: is the weighing PC on at all?
function PcAnswers([string]$server) {
    $parts = $server -split ','
    $hostName = ($parts[0] -split '\\')[0].Trim()
    $port = 1433
    if ($parts.Count -gt 1) { $port = [int]$parts[1] }
    $client = New-Object Net.Sockets.TcpClient
    try {
        $attempt = $client.BeginConnect($hostName, $port, $null, $null)
        if (-not $attempt.AsyncWaitHandle.WaitOne(2000)) { return $false }
        $client.EndConnect($attempt)
        return $client.Connected
    }
    catch { return $false }
    finally { $client.Close() }
}

function Status([string]$problem) {
    $since = (Get-Date).ToString('s')
    if ($state.pcSince) { $since = $state.pcSince }
    $live = 0
    if ($null -ne $state.lastSNo) { $live = [long]$state.lastSNo }
    $err = $null
    if ($problem) { $err = $problem }
    return @{
        pc = $state.pcState; since = Stamp ([datetime]$since)
        liveSNo = $live; historySNo = [long]$state.historySNo; historyDone = [bool]$state.historyDone
        error = $err
    }
}

# Posts rows (possibly none) with the reader's status. Throws if the backend does not confirm them all.
function Send($rows, [string]$problem) {
    $body = @{ source = $config.source; rows = @($rows); status = (Status $problem) } | ConvertTo-Json -Depth 6 -Compress
    $bytes = [Text.Encoding]::UTF8.GetBytes($body)
    $reply = Invoke-RestMethod -Uri $config.backendUrl -Method Post -Body $bytes `
        -ContentType 'application/json; charset=utf-8' -Headers @{ 'x-ingest-key' = $secrets.ingestKey } -TimeoutSec 60
    if ([int]$reply.accepted -ne @($rows).Count) { throw "backend accepted $($reply.accepted) of $(@($rows).Count) rows" }
}

# Rows after $after, up to and including $upTo, in the shape the backend expects.
function ReadRows($conn, [long]$after, [long]$upTo, [int]$count) {
    $cmd = $conn.CreateCommand()
    $cmd.CommandTimeout = 60
    $cmd.CommandText = "SELECT TOP (@n) * FROM T_Trans_Final WHERE $CURSOR > @after AND $CURSOR <= @upTo ORDER BY $CURSOR"
    [void]$cmd.Parameters.AddWithValue('@n', $count)
    [void]$cmd.Parameters.AddWithValue('@after', $after)
    [void]$cmd.Parameters.AddWithValue('@upTo', $upTo)
    $table = New-Object System.Data.DataTable
    $adapter = New-Object System.Data.SqlClient.SqlDataAdapter $cmd
    [void]$adapter.Fill($table)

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
            elseif ($v -is [decimal] -and [Math]::Abs($v) -ge 9000000000000000) { $raw[$name] = $v.ToString() }   # too long for a JSON number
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
            sNo       = [long]$r[$CURSOR]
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
    return , $rows
}

# Notes a failed run and sets when to try again. $kind: 'pc', 'backend' or 'auth'.
function Backoff([string]$kind, [string]$message) {
    $state.failures = [int]$state.failures + 1
    if ($kind -eq 'auth') { $wait = $AUTH_WAIT }
    else { $wait = $PC_WAITS[[Math]::Min([int]$state.failures, $PC_WAITS.Count) - 1] }
    # Half a minute early, so a task that fires a few seconds before the mark is not made to wait a whole extra round.
    $state.nextTryAt = (Get-Date).AddMinutes($wait).AddSeconds(-30).ToString('s')
    # One line when a problem starts; a refused password or key is repeated every time, it needs a person.
    if ($kind -eq 'auth' -or $state.lastProblem -ne $kind) { Log $message }
    $state.lastProblem = $kind
    SaveState
}

$state = $null
$stage = 'start'
try {
    Add-Type -AssemblyName System.Security
    [Net.ServicePointManager]::SecurityProtocol = [Net.SecurityProtocolType]::Tls12

    $config = Get-Content (Join-Path $dir 'config.json') -Raw | ConvertFrom-Json
    $sealed = [IO.File]::ReadAllBytes((Join-Path $dir 'secrets.bin'))
    $plain = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, 'LocalMachine')
    $secrets = [Text.Encoding]::UTF8.GetString($plain) | ConvertFrom-Json
    $state = LoadState

    # Still inside a wait from an earlier failure: leave quietly.
    if ($state.nextTryAt -and (Get-Date) -lt [datetime]$state.nextTryAt) { exit 0 }

    $stage = 'pc'
    if (-not (PcAnswers $config.sqlServer)) {
        if ($state.pcState -ne 'off') {
            $state.pcState = 'off'
            $state.pcSince = (Get-Date).ToString('s')
        }
        Backoff 'pc' ("weighing PC off since {0}" -f ([datetime]$state.pcSince).ToString('HH:mm'))
        try { Send @() $null } catch { }   # tell the backend if we can; it is not what went wrong
        exit 0
    }
    if ($state.pcState -eq 'off') {
        Log ("weighing PC back (was off since {0})" -f ([datetime]$state.pcSince).ToString('yyyy-MM-dd HH:mm'))
        $state.pcState = 'on'
        $state.pcSince = (Get-Date).ToString('s')
    }

    $stage = 'sql'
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
        if ($null -eq $state.lastSNo) {
            # First run: live sending starts after the newest row; everything up to it is history.
            $cmd = $conn.CreateCommand()
            $cmd.CommandText = "SELECT ISNULL(MAX($CURSOR), 0) FROM T_Trans_Final"
            $state.lastSNo = [long]$cmd.ExecuteScalar()
            Log "first run: live from no. $($state.lastSNo), history up to it"
        }
        if ($null -eq $state.historyCeiling) { $state.historyCeiling = [long]$state.lastSNo }
        SaveState

        # 1. New weighments.
        $sent = 0
        for ($batch = 0; $batch -lt [int]$config.maxBatchesPerRun; $batch++) {
            $stage = 'sql'
            $rows = ReadRows $conn ([long]$state.lastSNo) ([long]::MaxValue) ([int]$config.batchSize)
            if ($rows.Count -eq 0) { break }
            $stage = 'backend'
            Send $rows $null
            $state.lastSNo = [long]$rows[$rows.Count - 1].sNo
            SaveState
            $sent += $rows.Count
        }
        if ($sent -gt 0) { Log "sent $sent new rows, now at no. $($state.lastSNo)" }

        # 2. Past weighments, for as long as this run's time budget allows (1 minute: the next run starts 2 minutes later).
        $budget = 1
        if ($config.historyMinutesPerRun) { $budget = [double]$config.historyMinutesPerRun }
        $old = 0
        while (-not $state.historyDone -and ((Get-Date) - $started).TotalMinutes -lt $budget) {
            $stage = 'sql'
            $rows = ReadRows $conn ([long]$state.historySNo) ([long]$state.historyCeiling) $HISTORY_BATCH
            if ($rows.Count -eq 0) {
                $state.historyDone = $true
                SaveState
                Log "history complete: everything up to no. $($state.historyCeiling) has been sent"
                break
            }
            $stage = 'backend'
            Send $rows $null
            $state.historySNo = [long]$rows[$rows.Count - 1].sNo
            SaveState
            $old += $rows.Count
            Start-Sleep -Milliseconds 200   # leave the weighing PC room to do its own work
        }
        if ($old -gt 0) { Log "history: sent $old rows, at no. $($state.historySNo) of $($state.historyCeiling)" }

        # 3. A run that sent nothing still reports in, so the backend knows the reader is alive.
        if ($sent -eq 0 -and $old -eq 0) { $stage = 'backend'; Send @() $null }
    }
    finally {
        $conn.Close()
    }

    if ($state.lastProblem) { Log "working again" }
    $state.failures = 0
    $state.nextTryAt = $null
    $state.lastProblem = $null
    SaveState
}
catch {
    $message = $_.Exception.Message
    $inner = $_.Exception
    while ($inner.InnerException) { $inner = $inner.InnerException }
    if ($null -eq $state) {
        Log "ERROR: could not start: $message"
        exit 1
    }
    $refusedLogin = ($inner -is [System.Data.SqlClient.SqlException]) -and ($inner.Number -eq 18456)
    $refusedKey = $false
    if ($stage -eq 'backend' -and $inner -is [Net.WebException] -and $inner.Response) {
        $refusedKey = ([int]$inner.Response.StatusCode -eq 401)
    }
    if ($refusedLogin) {
        Backoff 'auth' "ERROR: the database refused the login for $($config.sqlUser). Run install.ps1 again with the right password. Next try in $AUTH_WAIT minutes."
        try { Send @() 'database login refused' } catch { }
    }
    elseif ($refusedKey) {
        Backoff 'auth' "ERROR: the backend refused the key. Run install.ps1 again with the right key. Next try in $AUTH_WAIT minutes."
    }
    elseif ($stage -eq 'backend') {
        Backoff 'backend' "ERROR: backend not answering: $message"
    }
    else {
        # The PC answered the knock but the database did not, or it was switched off mid-run.
        Backoff 'pc' "ERROR: database problem: $message"
        try { Send @() $message.Substring(0, [Math]::Min(400, $message.Length)) } catch { }
    }
    exit 1
}
