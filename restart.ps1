Get-CimInstance Win32_Process -Filter "Name='node.exe'" | Where-Object { $_.CommandLine -like '*server.mjs*' } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }
Start-Sleep -Seconds 1
$vbs = Join-Path $PSScriptRoot 'start-board.vbs'
Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = "wscript.exe `"$vbs`"" } | Out-Null
Start-Sleep -Seconds 3
(Invoke-WebRequest 'http://127.0.0.1:8790/health' -UseBasicParsing).Content
