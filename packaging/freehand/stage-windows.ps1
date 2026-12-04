$ErrorActionPreference='Stop'
$repo=(Resolve-Path (Join-Path $PSScriptRoot '../..')).Path
$dist=Join-Path $repo 'freehand-dist'
$runtime=Join-Path $dist 'runtime'
$python=Join-Path $runtime 'python'
$wheelDir=Join-Path $env:RUNNER_TEMP 'freehand-wheelhouse'
New-Item -ItemType Directory -Path $runtime,$python,$wheelDir -Force | Out-Null
$hostPython=(Get-Command python.exe).Source
$pythonRoot=Split-Path -Parent $hostPython
Copy-Item -LiteralPath (Join-Path $pythonRoot 'python.exe') -Destination $python
Get-ChildItem -LiteralPath $pythonRoot -File | Where-Object { $_.Extension -eq '.dll' -or $_.Name -in @('LICENSE.txt','NEWS.txt') } | Copy-Item -Destination $python
Copy-Item -Recurse -LiteralPath (Join-Path $pythonRoot 'DLLs') -Destination $python
$lib=New-Item -ItemType Directory (Join-Path $python 'Lib')
Get-ChildItem -LiteralPath (Join-Path $pythonRoot 'Lib') | Where-Object { $_.Name -notin @('site-packages','test','__pycache__') } | Copy-Item -Recurse -Destination $lib.FullName
$site=Join-Path $lib.FullName 'site-packages'
$lock=Join-Path $PSScriptRoot 'requirements-win.txt'
& $hostPython -m pip download --only-binary=:all: --disable-pip-version-check --dest $wheelDir -r $lock
if($LASTEXITCODE -ne 0){throw 'Pinned Freehand wheels could not be downloaded'}
$hashes=[ordered]@{
 'freehand_ai-0.1.1-py3-none-any.whl'='e783c7e925eb9fe56126dea1547d934169630e975f547ee8bdb51ae140da62d3';
 'pywinpty-3.1.2-cp314-cp314-win_amd64.whl'='980af688956fe78c87882682732e6eea45aa0b8d10a9628812e95878264d5204'
}
foreach($item in $hashes.GetEnumerator()){
 if((Get-FileHash -LiteralPath (Join-Path $wheelDir $item.Key)).Hash.ToLower() -ne $item.Value){throw ('Unverified wheel: '+$item.Key)}
}
& $hostPython -m pip install --no-index --find-links $wheelDir --only-binary=:all: --disable-pip-version-check --no-compile --target $site -r $lock
if($LASTEXITCODE -ne 0){throw 'Freehand dependency install failed'}
& $hostPython (Join-Path $PSScriptRoot 'port-windows.py') $site
if($LASTEXITCODE -ne 0){throw 'Freehand port could not be applied'}
Copy-Item -LiteralPath @((Join-Path $PSScriptRoot 'desktop-start.py'),(Join-Path $PSScriptRoot 'migrate-wsl.py')) -Destination $runtime
New-Item -ItemType Directory (Join-Path $runtime 'bin') | Out-Null
[IO.File]::WriteAllText((Join-Path $runtime 'bin/freehand'), [IO.File]::ReadAllText((Join-Path $PSScriptRoot 'freehand')).Replace("`r`n","`n"), [Text.UTF8Encoding]::new($false))
& npm ci --prefix (Join-Path $repo 'src/freehand-desktop') --omit=dev --ignore-scripts --no-audit --no-fund
if($LASTEXITCODE -ne 0){throw 'Pinned returned-content tokenizer could not be installed'}
Copy-Item -Recurse -LiteralPath (Join-Path $repo 'src') -Destination $dist
Copy-Item -LiteralPath (Join-Path $repo 'LICENSE') -Destination $dist
Copy-Item -LiteralPath (Join-Path $repo 'docs/freehand-agent.md') -Destination $dist
$icon=Join-Path $env:RUNNER_TEMP 'freehand-icon.png'
& curl.exe -fsSL --connect-timeout 15 --max-time 60 -o $icon 'https://raw.githubusercontent.com/microsoft/FreeHand/refs/tags/v0.1.1/desktop/build/icon.png'
if($LASTEXITCODE -ne 0 -or (Get-FileHash -LiteralPath $icon).Hash.ToLower() -ne 'a816643aa537e270922de28685060d959a71d5aa43bb7f72e4e242ed746fc648'){throw 'Unverified Freehand icon'}
Add-Type -AssemblyName System.Drawing
$image=[Drawing.Image]::FromFile($icon)
try {
 $bitmap=[Drawing.Bitmap]::new($image,64,64)
 $stream=[IO.MemoryStream]::new()
 try {
  $bitmap.Save($stream,[Drawing.Imaging.ImageFormat]::Png)
  $bytes=$stream.ToArray()
  [byte[]]$ico=0,0,1,0,1,0,64,64,0,0,1,0,32,0
  [IO.File]::WriteAllBytes((Join-Path $runtime 'freehand.ico'), [byte[]]($ico+[BitConverter]::GetBytes([int]$bytes.Length)+[BitConverter]::GetBytes([int]22)+$bytes))
 } finally {$bitmap.Dispose();$stream.Dispose()}
} finally {$image.Dispose()}
$git=Split-Path -Parent (Split-Path -Parent (Get-Command git.exe).Source)
$env:FREEHAND_BASH=Join-Path $git 'bin/bash.exe'
if(!(Test-Path -LiteralPath $env:FREEHAND_BASH)){throw 'CI image does not have Git Bash'}
$env:PATH="$git\bin;$git\cmd;$env:PATH"
$env:PYTHONDONTWRITEBYTECODE='1'
$bin=Join-Path $python 'python.exe'
& $bin -I -X utf8 (Join-Path $repo 'tests/freehand-windows-smoke.py')
if($LASTEXITCODE -ne 0){throw 'Packaged Windows Freehand kernel test failed'}
& $bin -I -X utf8 (Join-Path $repo 'tests/freehand-shared-profile.py') (Join-Path $repo 'tools/memory-maintenance.mjs')
if($LASTEXITCODE -ne 0){throw 'Packaged shared rules, skills or memory adapter test failed'}
& $bin -I -X utf8 (Join-Path $repo 'tests/freehand-history.py')
if($LASTEXITCODE -ne 0){throw 'Conversation history paging test failed'}
& $bin -I -X utf8 (Join-Path $repo 'tests/freehand-web-reconnect.py')
if($LASTEXITCODE -ne 0){throw 'Web model reconnect and long Bash command test failed'}
& node --test (Join-Path $repo 'tests/memory-maintenance.test.mjs')
if($LASTEXITCODE -ne 0){throw 'Shared memory CLI tests failed'}
$receipt=[ordered]@{commit=$env:GITHUB_SHA;runId=$env:GITHUB_RUN_ID;electron='45.4.1';kernel='Freehand 0.1.1';python='3.14.5';upstreamWheelSha256=$hashes['freehand_ai-0.1.1-py3-none-any.whl']}
$receipt|ConvertTo-Json|Set-Content -LiteralPath (Join-Path $dist 'build.json') -Encoding utf8
$zip=Join-Path $repo 'freehand-desktop-win-x64.zip'
& "$env:SystemRoot/System32/tar.exe" -a -cf $zip -C $dist .
if($LASTEXITCODE -ne 0){throw 'Freehand bundle failed'}
(Get-FileHash -LiteralPath $zip).Hash.ToLower()|Set-Content -LiteralPath "$zip.sha256" -Encoding utf8
