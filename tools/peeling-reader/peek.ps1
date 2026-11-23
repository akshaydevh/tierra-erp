# Read-only look at how weighments are numbered in T_Trans_Final. Run as administrator on the server,
# after install.ps1 (it uses the saved password; nothing is typed or shown):
#   powershell -ExecutionPolicy Bypass -File peek.ps1
$ErrorActionPreference = 'Stop'
$dir = Join-Path $env:ProgramData 'TierraPeeling'
Add-Type -AssemblyName System.Security
$config = Get-Content (Join-Path $dir 'config.json') -Raw | ConvertFrom-Json
$sealed = [IO.File]::ReadAllBytes((Join-Path $dir 'secrets.bin'))
$secrets = [Text.Encoding]::UTF8.GetString([Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, 'LocalMachine')) | ConvertFrom-Json

$b = New-Object System.Data.SqlClient.SqlConnectionStringBuilder
$b['Data Source'] = $config.sqlServer; $b['Initial Catalog'] = $config.database; $b['User ID'] = $config.sqlUser
$b['Password'] = $secrets.sqlPassword; $b['Encrypt'] = $false; $b['Connect Timeout'] = 10
$conn = New-Object System.Data.SqlClient.SqlConnection $b.ConnectionString
$conn.Open()

function Show([string]$title, [string]$sql) {
    Write-Host "`n== $title"
    $cmd = $conn.CreateCommand(); $cmd.CommandTimeout = 120; $cmd.CommandText = $sql
    $t = New-Object System.Data.DataTable
    [void](New-Object System.Data.SqlClient.SqlDataAdapter $cmd).Fill($t)
    if ($t.Rows.Count -eq 0) { Write-Host '(none)'; return }
    $t | Format-List ($t.Columns | ForEach-Object { $_.ColumnName }) | Out-String -Width 200 | Write-Host
}

try {
    Show 'Number columns: lowest, highest, how many different values' @"
SELECT COUNT(*) AS total_rows,
  MIN(S_No) AS s_no_min, MAX(S_No) AS s_no_max, COUNT(DISTINCT S_No) AS s_no_distinct,
  MIN(Serial_No) AS serial_min, MAX(Serial_No) AS serial_max, COUNT(DISTINCT Serial_No) AS serial_distinct,
  MIN(RecS_no) AS recs_min, MAX(RecS_no) AS recs_max, COUNT(DISTINCT RecS_no) AS recs_distinct,
  COUNT(DISTINCT Ticket_no) AS ticket_distinct,
  MIN(Create_Date) AS created_first, MAX(Create_Date) AS created_last,
  MIN(DateTime_Out) AS out_first, MAX(DateTime_Out) AS out_last
FROM T_Trans_Final
"@
    Show 'Automatic number column, if the table has one' "SELECT name FROM sys.columns WHERE object_id = OBJECT_ID('T_Trans_Final') AND is_identity = 1"
    Show 'Indexes and keys' @"
SELECT i.name AS index_name, i.is_primary_key, i.is_unique, c.name AS column_name
FROM sys.indexes i
JOIN sys.index_columns ic ON ic.object_id = i.object_id AND ic.index_id = i.index_id
JOIN sys.columns c ON c.object_id = ic.object_id AND c.column_id = ic.column_id
WHERE i.object_id = OBJECT_ID('T_Trans_Final')
"@
    Show 'Newest 3 weighments' @"
SELECT TOP 3 S_No, Serial_No, RecS_no, Ticket_no, Create_Date, DateTime_In, DateTime_Out, Card_No, Card_Datetime,
  Product_Code, Entry_Product_Name, Party_Code, Entry_Customer_Name, Entry_Supplier_Name, Account_Name, User_Name,
  Tare_wt, Gross_wt, Net_wt, Nofbags, Remarks
FROM T_Trans_Final ORDER BY Create_Date DESC
"@
}
finally { $conn.Close() }
