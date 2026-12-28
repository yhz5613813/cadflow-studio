@echo off
setlocal
rem Run from a clean CadFlow checkout with the bundled OCCT runtime in argument 1.
call "%ProgramFiles%\Microsoft Visual Studio\2022\Community\VC\Auxiliary\Build\vcvars64.bat" || exit /b 1
set "OCCT_BIN=%~f1"
if not exist "%OCCT_BIN%\TKernel.dll" exit /b 2
if not exist libs mkdir libs
powershell -NoProfile -NonInteractive -Command "$ErrorActionPreference='Stop';foreach($dll in Get-ChildItem $env:OCCT_BIN -Filter 'TK*.dll'){ $n=$dll.BaseName; $defs=dumpbin /nologo /exports $dll.FullName | ForEach-Object {if($_ -match '^\s+\d+\s+\w+\s+\w+\s+(\S+)'){ $Matches[1] }}; if(!$defs){throw $n}; @(('LIBRARY '+$dll.Name),'EXPORTS') + $defs | Set-Content -Encoding ASCII libs/$n.def; lib /nologo /machine:x64 /def:libs/$n.def /out:libs/$n.lib; if($LASTEXITCODE){throw $n}}" || exit /b 3
cmake -S native -B out -G Ninja -DCMAKE_BUILD_TYPE=Release -DCADFLOW_OCCT_LIB_DIR="%CD%\libs" -DCADFLOW_BUILD_NATIVE_TESTS=OFF || exit /b 4
cmake --build out --target cadflow_core --parallel 6 || exit /b 5
