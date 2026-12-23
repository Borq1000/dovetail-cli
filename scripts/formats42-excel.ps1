# Optional Windows interoperability check. Requires a local Excel installation
# and a built CLI. No user-supplied workbook, macros or external data.
$ErrorActionPreference = 'Stop'
$cli = (Resolve-Path (Join-Path $PSScriptRoot '../dist/src/cli.js')).Path
$node = (Resolve-Path (Join-Path $PSScriptRoot '../node_modules/node/bin/node.exe')).Path
$id = 'dt-xlsx-' + [Guid]::NewGuid().ToString('N')
$temp = [IO.Path]::GetFullPath([IO.Path]::GetTempPath())
$dir = Join-Path $temp $id
$root = Join-Path $dir 'project'
$oldHome = $env:DOVETAIL_HOME
$env:DOVETAIL_HOME = Join-Path $dir 'state'
try {
  [void](New-Item -ItemType Directory -Path $root)
  $excel = New-Object -ComObject Excel.Application
  $book = $null
  try {
    $excel.Visible = $false
    $excel.DisplayAlerts = $false
    $excel.EnableEvents = $false
    $excel.AutomationSecurity = 3
    $version = $excel.Version
    $book = $excel.Workbooks.Add(-4167)
    $other = $book.Worksheets.Item(1)
    $other.Name = 'Other'
    $other.Range('B2').Value2 = 'OUTSIDE_WORKBOOK_RANGE'
    $sheet = $book.Worksheets.Add()
    $sheet.Name = 'Sales & tax'
    $sheet.Range('A2').Value2 = 'OUTSIDE_WORKBOOK_RANGE'
    $sheet.Range('B2').Value2 = 'Q2 revenue'
    $sheet.Range('C2').Formula = '=SUM(20,22)'
    $sheet.Calculate()
    if ($sheet.Range('C2').Value2 -ne 42) { throw 'Fixture calculation failed' }
    $book.SaveAs((Join-Path $root 'book.xlsx'), 51)
  } finally {
    if ($book) { $book.Close($false) }
    $excel.Quit()
    foreach ($object in @($sheet, $other, $book, $excel)) {
      if ($object) { [void][Runtime.InteropServices.Marshal]::ReleaseComObject($object) }
    }
  }
  Push-Location $root
  try {
    & $node $cli trust --root $root
    if ($LASTEXITCODE -ne 0) { throw 'Disposable project trust failed' }
    $result = @('/document book.xlsx "Sales & tax!B2:C2"', '/exit') | & $node $cli --plain
    $output = $result -join " "
    if ($LASTEXITCODE -ne 0 -or $output -match 'OUTSIDE_WORKBOOK_RANGE' -or
        $output -notmatch '"recalculated":false' -or $output -notmatch '"cell":"B2","cached":"Q2 revenue"' -or
        $output -notmatch '"cell":"C2","cached":"42","formula":"SUM\(20,22\)"') {
      throw "Unexpected CLI result $output"
    }
    Write-Output "Excel $version saved the fixture. The CLI returned B2, C2, formula and cache."
  } finally {
    Pop-Location
  }
} finally {
  $env:DOVETAIL_HOME = $oldHome
  if ((Test-Path -LiteralPath $dir) -and (Resolve-Path -LiteralPath $dir).Path -eq [IO.Path]::GetFullPath((Join-Path $temp $id))) {
    Remove-Item -LiteralPath $dir -Recurse -Force
  }
}