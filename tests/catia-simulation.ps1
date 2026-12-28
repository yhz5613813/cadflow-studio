# Exercise the production export function without touching the running object table or CATIA.
$ErrorActionPreference = 'Stop'
$scriptFile = Join-Path $PSScriptRoot '..\resources\parametric\catia.ps1'
$ast = [Management.Automation.Language.Parser]::ParseFile((Resolve-Path $scriptFile), [ref]$null, [ref]$null)
$fn = $ast.Find({param($node) $node -is [Management.Automation.Language.FunctionDefinitionAst] -and $node.Name -eq 'Export-Plate'}, $false)
. ([scriptblock]::Create($fn.Extent.Text))
function Method($obj,$name,$code) { Add-Member -InputObject $obj -MemberType ScriptMethod -Name $name -Value $code }
function Assert-True($ok,$message) { if (!$ok) { throw $message } }
function Test-Plate([double]$unit,[int]$direction,$points,$spec=$null) {
    $mockDirection = $direction
    $p = @{ LENGTH=200; WIDTH=100; THICKNESS=8; HOLE_DIAMETER=10; points=$points }
    if ($spec) { $p=$spec; $points=$spec.points }
    $log = @{ saved=$false; closed=$false; restored=$false; lines=@(); holes=@(); lengths=@(); parallel=0 }
    $tools = [pscustomobject]@{}
    Method $tools CreatePoint { param($x,$y) $log.pin=[pscustomobject]@{X=$x;Y=$y}; return $log.pin }
    Method $tools CreateClosedCircle { param($x,$y,$r) [pscustomobject]@{CenterPoint=$null} }
    Method $tools CreateLine {
        param($x1,$y1,$x2,$y2)
        $line = [pscustomobject]@{StartPoint=$null;EndPoint=$null}
        $log.lines += $line
        return $line
    }
    Method $tools GetItem { param($name) Assert-True ($name -in 'HDirection','VDirection') 'axis direction'; return $name }
    Method $tools Item { param($name) Assert-True ($name -eq 'AbsoluteAxis') 'axis'; return $tools }
    Method $tools AddBiEltCst {
        param($kind,$a,$b)
        if ($kind -eq 8) { $log.parallel++; return }
        $value = if ($b -eq 'VDirection') { $a.X } else { $a.Y }
        if ($kind -eq 2) { Assert-True ($value -eq 0) 'off axis'; return }
        Assert-True ($kind -eq 1 -and $value -ne 0) 'bad distance'
        return [pscustomobject]@{Name='';Dimension=@{Value=0}}
    }
    Method $tools AddMonoEltCst {
        param($kind,$a)
        if ($kind -eq 0) { return [pscustomobject]@{Name=''} }
        Assert-True ($kind -eq 5 -or $kind -eq 14) 'length or radius'
        $c = [pscustomobject]@{Name=''; Dimension=@{Value=0}}
        $log.lengths += $c
        return $c
    }
    $profile = [pscustomobject]@{Name=''; GeometricElements=$tools; Constraints=$tools}
    Method $profile OpenEdition { return $tools }
    Method $profile CloseEdition {}
    Method $tools Add { param($plane) return $profile }
    Method $tools AddNewPad { param($sk,$height) $log.height=$height; return [pscustomobject]@{Name=''} }
    Method $tools AddNewHoleFromSketch {
        param($sk,$depth)
        Assert-True ($depth -gt $log.height -and $sk.Name -like '* - position') 'bad hole'
        $a=$log.pin.X; $b=$log.pin.Y
        $h = [pscustomobject]@{Name='';Diameter=@{Value=0};BottomLimit=@{LimitMode=0};X=$a;Y=$b;Direction=$mockDirection}
        Method $h Reverse { $this.Direction = -$this.Direction }
        $log.holes += $h
        return $h
    }
    $log.ops = @()
    $bodyFactory = [pscustomobject]@{}
    Method $bodyFactory Add { return [pscustomobject]@{Name='';Sketches=$tools} }
    Method $tools AddNewAdd { param($other) $log.ops += 'union'; return [pscustomobject]@{Name=''} }
    Method $tools AddNewRemove { param($other) $log.ops += 'cut'; return [pscustomobject]@{Name=''} }
    Method $tools AddNewPlaneOffset { param($plane,$offset,$flip) $log.offset = $offset; return $plane }
    $group = [pscustomobject]@{Name=''}
    Method $group AppendHybridShape { param($item) $log.last=$item.Name }
    $groups = [pscustomobject]@{}
    Method $groups Add { return $group }
    Method $tools AddNewPointCoord { param($x,$y,$z) return [pscustomobject]@{Name='';Z=$z} }
    Method $tools AddNewCircleCtrRad {
        param($center,$plane,$project,$radius)
        Assert-True ($radius -gt 0 -and $center.Name -like '*center') 'bad circle'
        $curve=[pscustomobject]@{Name=''}
        Method $curve SetLimitation { param($mode) Assert-True ($mode -eq 1) 'open circle' }
        return $curve
    }
    Method $tools AddNewLinePtPt { param($a,$b) Assert-True ($a.Z -ne $b.Z) 'guide'; return [pscustomobject]@{Name=''} }
    Method $tools AddNewLoft {
        $skin=[pscustomobject]@{Name=''}
        Method $skin AddSectionToLoft { param($curve,$sign,$closing) $log.ops+=$curve.Name }
        return $skin
    }
    Method $tools AddNewSweepExplicit {
        param($curve,$guide)
        Assert-True ($curve.Name -eq 'Section 01' -and $guide.Name -eq 'Guide') 'sweep arguments'
        return [pscustomobject]@{Name=''}
    }
    $analysis = @{Volume=0}
    $model = [pscustomobject]@{MainBody=@{Name='';Sketches=$tools};InWorkObject=$null;HybridBodies=$groups;Bodies=$bodyFactory;HybridShapeFactory=$tools;OriginElements=@{PlaneXY='XY';PlaneYZ='YZ';PlaneZX='ZX'};ShapeFactory=$tools}
    Method $model.MainBody InsertHybridShape { param($item) $log.plane=$item }
    Method $model CreateReferenceFromObject { param($item) return $item }
    Method $model Update {
        if ($p.kind -eq 'history') { return }
        if (!$log.height) { return }
        $area = if ($spec) { [Math]::PI*[Math]::Pow($log.lengths[0].Dimension.Value,2) }
                else { $log.lengths[0].Dimension.Value * $log.lengths[1].Dimension.Value }
        foreach ($h in $log.holes) {
            if ($h.Direction -eq -2) { throw 'Cut away from material' }
            if ($h.Direction -gt 0) { $area -= [math]::PI * [math]::Pow($h.Diameter.Value/2,2) }
        }
        $analysis.Volume = $area*$log.height/$unit
    }
    $newDoc = [pscustomobject]@{Part=$model;Product=@{Analyze=$analysis}}
    Method $newDoc ExportData { param($file,$format) $log.checked=($file -like '*check.stp' -and $format -eq 'stp') }
    Method $newDoc SaveAs { param($target) $log.saved = $target -eq 'mock.CATPart' }
    Method $newDoc Close { Assert-True (!$app.DisplayFileAlerts) 'unexpected dialog'; $log.closed=$true }
    $previousDoc = [pscustomobject]@{}
    Method $previousDoc Activate { $log.restored=$true }
    $documents = [pscustomobject]@{Count=1}
    Method $documents Add { param($kind) Assert-True ($kind -eq 'Part') 'wrong document'; return $newDoc }
    $app = [pscustomobject]@{Documents=$documents; ActiveDocument=$previousDoc;DisplayFileAlerts=$true}
    try { Export-Plate $app $p 'mock.CATPart' }
    catch { if ($direction -ne 0 -or $_.Exception.Message -notmatch 'could not be verified') { throw } }
    Assert-True ($app.DisplayFileAlerts -and $log.closed -and $log.restored -and ($log.saved -eq ($direction -ne 0))) 'invalid document lifecycle'
    if ($p.kind -eq 'surface') {
        Assert-True ($log.checked -and $log.last -eq ('Surface - '+$p.op)) 'surface result'
        if ($p.op -eq 'loft') { Assert-True ($log.ops.Count -eq $p.profiles.Count) 'lost sections' }
        Write-Output ('PASS surface '+$p.op)
        return
    }
    if ($p.kind -eq 'history') {
        Assert-True ($log.checked -and ($log.ops -join ',') -eq 'union,cut') 'invalid boolean history'
        Assert-True ($log.offset -eq -4 -and $log.plane -eq 'XY') 'offset plane'
        Assert-True ($log.lengths.Count -eq 5) 'lost profile dimensions'
        Write-Output 'PASS editable Boolean history'
        return
    }
    if ($spec) {
        Assert-True ($log.lengths[0].Name -eq 'Outer radius' -and $log.lengths[0].Dimension.Value -eq 82.5) 'radius'
        Assert-True ($log.holes.Count -eq 9 -and $log.holes[0].Diameter.Value -eq 80) 'center bore'
        Assert-True ($log.holes[1].Name -like 'Bolt hole 0.00 deg*' -and $log.holes[1].X -eq 62.5) 'first bolt'
        Assert-True (@($log.holes | Where-Object {$_.Diameter.Value -eq 18}).Count -eq 8) 'bolt count'
        Write-Output 'PASS flange history'
        return
    }
    Assert-True ($log.lines.Count -eq 4 -and $log.parallel -eq 4 -and $log.lengths.Count -eq 2) 'invalid sketch'
    if ($direction -ne 0) {
        Assert-True ($log.holes.Count -eq $points.Count) 'wrong hole count'
        foreach ($hole in $log.holes) { Assert-True ($hole.Direction -gt 0 -and $hole.BottomLimit.LimitMode -eq 2) 'wrong cut direction or limit' }
        if ($points.Count) {
            Assert-True ($log.holes[1].Name -match 'R01 C02' -and $log.holes[0].X -eq -80 -and $log.holes[0].Y -eq -30) 'wrong identity'
        }
    }
    Write-Output "PASS scale=$unit direction=$direction holes=$($points.Count)"
}
$grid = @(foreach ($row in 1,2) { foreach ($column in 1,2,3) { @{row=$row; column=$column; x=80*($column-2); y=60*$row-90} } })
Test-Plate 1 1 $grid
Test-Plate 1000000000 (-1) $grid
Test-Plate 1000 (-2) $grid
Test-Plate 1 0 $grid
Test-Plate 1 1 @()
$bolts = @(foreach ($i in 0..7) {
    $theta = $i*[Math]::PI/4
    @{x=[Math]::Round(62.5*[Math]::Cos($theta),8);y=[Math]::Round(62.5*[Math]::Sin($theta),8);diameter=18;label=('Bolt hole {0:0.00} deg' -f ($i*45))}
})
Test-Plate 1 (-1) @() @{kind='round'; LENGTH=165;WIDTH=165;THICKNESS=20;points=@(@{x=0;y=0;diameter=80;label='Center bore'})+$bolts}

Test-Plate 1 1 @() @{kind='history';features=@(
    @{kind='round';normal=0;offset=0;cx=0;cy=0;LENGTH=4;WIDTH=4;THICKNESS=40},
    @{kind='plate';normal=2;offset=-4;cx=0;cy=0;LENGTH=30;WIDTH=18;THICKNESS=12},
    @{kind='plate';normal=2;offset=0;cx=15;cy=0;LENGTH=8;WIDTH=18;THICKNESS=8},
    @{op='union';inputs=@(1,2);label='combined'},
    @{op='cut';inputs=@(3,0);label='finished'}
)}

$circle = @{kind='circle';center=@(0,0,0);radius=10}
Test-Plate 1 1 @() @{kind='surface';op='loft';profiles=@($circle,@{kind='circle';center=@(1,2,21);radius=6})}
Test-Plate 1 1 @() @{kind='surface';op='sweep';profiles=@($circle,@{kind='line';points=@(@(0,0,0),@(0,0,37))})}
