import { translate } from "./i18n.mjs";

// Where each Windows installer puts its CLI; the installers only tell the user to add it.
const ENGINE_DIRS = {
  claudeAgent: "Join-Path $HOME '.local\\bin'",
  codex: "Join-Path $env:LOCALAPPDATA 'Programs\\OpenAI\\Codex\\bin'",
  antigravityAgent: "Join-Path $env:LOCALAPPDATA 'agy\\bin'",
  grokAgent: "Join-Path $HOME '.grok\\bin'",
  museAgent: "Join-Path $env:LOCALAPPDATA 'Programs\\muse'",
  git: "@('Git-wink-*', 'Git') | ForEach-Object { Get-Item (Join-Path $env:LOCALAPPDATA \"Programs\\$_\\cmd\\git.exe\") -ErrorAction SilentlyContinue } | Select-Object -First 1 -ExpandProperty DirectoryName",
};

/** Appends $dir to the raw user PATH unless the user or machine PATH already has it; $layer does the registry I/O. */
export const ADD_USER_PATH = [
  "function Add-WinkUserPath($dir, $layer) {",
  "$raw = [string](& $layer.Read)",
  "$want = $dir.TrimEnd('\\')",
  "foreach ($entry in ($raw + ';' + [string](& $layer.Machine)) -split ';') { if ([System.Environment]::ExpandEnvironmentVariables($entry).TrimEnd('\\') -eq $want) { return $false } }",
  "$null = & $layer.Write $(if ($raw.TrimEnd(';')) { $raw.TrimEnd(';') + ';' + $dir } else { $dir })",
  "$null = & $layer.Broadcast",
  "return $true",
  "}",
].join("\n");

// The registry value stays REG_EXPAND_SZ: [Environment]::SetEnvironmentVariable would rewrite it as REG_SZ and break %USERPROFILE% entries.
const REGISTRY_LAYER = [
  "if (-not $winkUserPath) { $winkUserPath = @{",
  "Read = { $key = [Microsoft.Win32.Registry]::CurrentUser.OpenSubKey('Environment'); if ($key) { $key.GetValue('Path', '', 'DoNotExpandEnvironmentNames'); $key.Close() } }",
  "Machine = { [System.Environment]::GetEnvironmentVariable('Path', 'Machine') }",
  "Write = { param($value) $key = [Microsoft.Win32.Registry]::CurrentUser.CreateSubKey('Environment'); $kind = 'ExpandString'; try { $kind = $key.GetValueKind('Path') } catch {}; $key.SetValue('Path', $value, $kind); $key.Close() }",
  "Broadcast = { Add-Type -Namespace Wink -Name Env -MemberDefinition '[DllImport(\"user32.dll\", CharSet = CharSet.Unicode)] public static extern IntPtr SendMessageTimeout(IntPtr hWnd, uint msg, UIntPtr wParam, string lParam, uint flags, uint timeout, out UIntPtr result);'; $result = [UIntPtr]::Zero; [void][Wink.Env]::SendMessageTimeout([IntPtr]0xffff, 0x1a, [UIntPtr]::Zero, 'Environment', 2, 5000, [ref]$result) }",
  "} }",
].join("\n");

/** Install-window lines that put the engine's folder on the user PATH for good and say so. */
export function userPathLines(driverKind, locale) {
  const dir = ENGINE_DIRS[driverKind];
  if (!dir) return [];
  return [
    ADD_USER_PATH,
    REGISTRY_LAYER,
    `$winkDir = ${dir}`,
    `try { if ((Test-Path -LiteralPath $winkDir) -and (Add-WinkUserPath $winkDir $winkUserPath)) { Write-Host "${translate(locale, "install.pathAdded", { folder: "$winkDir" })}" } } catch {}`,
  ];
}
