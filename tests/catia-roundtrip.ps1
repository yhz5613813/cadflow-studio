# Manual integration check in Windows PowerShell 5.1 with an active licensed CATIA V5 session.
# Only the generated fixture is edited. Keep both files for inspection.
$ErrorActionPreference = 'Stop'
$dir = Join-Path ([IO.Path]::GetTempPath()) ('coserve-v5-' + [guid]::NewGuid())
$null = New-Item -ItemType Directory -Path $dir
$exporter = Join-Path $PSScriptRoot '..\resources\parametric\catia.ps1'
$grid = @(foreach ($row in 1,2) { foreach ($col in 1,2) {
    @{row=$row;column=$col;x=80*$col-120;y=40*$row-60}
} })
@{LENGTH=160;WIDTH=100;THICKNESS=8;HOLE_DIAMETER=10;points=$grid} |
    ConvertTo-Json -Depth 4 | Set-Content (Join-Path $dir 'plate.json') -Encoding ASCII
Push-Location $dir
try {
    & powershell.exe -NoLogo -NoProfile -NonInteractive -File $exporter -ExportPlate
    if ($LASTEXITCODE -ne 0 -or !(Test-Path model.CATPart)) { throw 'CATIA export failed' }
    $cat = [Runtime.InteropServices.Marshal]::GetActiveObject('CATIA.Application')
    $previous = $null
    if ($cat.Documents.Count) {
        try { $previous = $cat.ActiveDocument }
        catch { Write-Warning 'No active window to restore' }
    }
    $original = Join-Path $dir 'Plate.CATPart'
    $edited = Join-Path $dir 'Edited.CATPart'
    Rename-Item model.CATPart Plate.CATPart
    foreach ($file in $original,$edited) {
        $doc = $cat.Documents.Open($file)
        try {
            $part = $doc.Part
            $body = $part.MainBody
            $profile = $body.Sketches.Item('01 Profile - length and width')
            $length = $profile.Constraints.Item('Plate length').Dimension
            $pad = $body.Shapes.Item('02 Pad - thickness')
            $depth = $pad.FirstLimit.Dimension
            $holes = @(for ($i=1; $i -le $body.Shapes.Count; $i++) {
                $shape = $body.Shapes.Item($i)
                if ($shape.Name -like 'Through hole R*') { $shape }
            })
            $target = @($holes | Where-Object { $_.Name -like 'Through hole R01 C02 *' })
            if ($holes.Count -ne 4 -or $target.Count -ne 1) { throw 'Missing or ambiguous hole history' }
            $hole = $target[0]
            $location = $body.Sketches.Item('Through hole R01 C02 - position')
            $centerX = $location.Constraints.Item('Center X').Dimension
            $centerY = $location.Constraints.Item('Center Y').Dimension
            if ($file -eq $original) {
                $initial = [double]$doc.Product.Analyze.Volume
                if ($initial -le 0) { throw 'Missing source volume' }
                $length.Value = 170
                $depth.Value = 12
                $hole.Diameter.Value = 14
                $centerX.Value = 44
            }
            $part.Update()
            if ([Math]::Abs($centerX.Value-44) -gt 1e-6 -or [Math]::Abs($centerY.Value-20) -gt 1e-6) { throw 'Hole location changed' }
            if ([Math]::Abs($length.Value-170) -gt 1e-6 -or [Math]::Abs($depth.Value-12) -gt 1e-6 -or
                [Math]::Abs($hole.Diameter.Value-14) -gt 1e-6) { throw 'Edits lost' }
            foreach ($h in $holes) {
                if ($h.BottomLimit.LimitMode -ne 2 -or ($h.Name -ne $hole.Name -and [Math]::Abs($h.Diameter.Value-10) -gt 1e-6)) { throw 'Unexpected change to sibling or through limit' }
            }
            $ratio = (17000 - [Math]::PI*124)*12 / ((16000 - [Math]::PI*100)*8)
            if ([Math]::Abs($doc.Product.Analyze.Volume/$initial - $ratio) -gt 1e-5) { throw 'Rebuilt volume mismatch' }
            if ($file -eq $original) { $doc.SaveAs($edited) }
        } finally {
            $alerts = $cat.DisplayFileAlerts
            try { $cat.DisplayFileAlerts = $false; $doc.Close() }
            finally { $cat.DisplayFileAlerts = $alerts }
        }
    }
    Write-Output "PASS reopen, edit and persist: $dir"
} finally {
    Pop-Location
    if ($previous) {
        try { $previous.Activate() }
        catch { Write-Warning 'Original window no longer available' }
    }
}
