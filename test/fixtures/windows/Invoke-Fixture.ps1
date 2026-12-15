param([string]$Program, [switch]$PipeInput)

$ErrorActionPreference = 'Stop'
$info = [Diagnostics.ProcessStartInfo]::new()
$info.FileName = $Program
# Windows PowerShell 5.1 has no ArgumentList. These fixtures pass only paths, switches and base64.
$info.Arguments = ($args | ForEach-Object {
  if ($_ -match '["\r\n]|\\$') { throw 'Unexpected fixture argument' }
  '"' + $_ + '"'
}) -join ' '
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardInput = $true
$info.RedirectStandardOutput = $true
$info.RedirectStandardError = $true
$child = [Diagnostics.Process]::Start($info)
try {
  $out = $child.StandardOutput.BaseStream.CopyToAsync([System.Console]::OpenStandardOutput())
  $err = $child.StandardError.BaseStream.CopyToAsync([System.Console]::OpenStandardError())
  if ($PipeInput) { [System.Console]::OpenStandardInput().CopyTo($child.StandardInput.BaseStream) }
  $child.StandardInput.Close()
  $child.WaitForExit()
  [Threading.Tasks.Task]::WaitAll(@($out, $err))
  exit $child.ExitCode
} finally { $child.Dispose() }
