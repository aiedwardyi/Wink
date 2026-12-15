# Keep the real -Command line and parent PID when the hook starts its -File child.
$shell = "$env:SystemRoot\System32\WindowsPowerShell\v1.0\powershell.exe"
& "$PSScriptRoot\Invoke-Fixture.ps1" $shell -PipeInput:($args -contains '-File') @args
exit $LASTEXITCODE
