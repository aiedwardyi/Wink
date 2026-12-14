# Wink setup preview

Run from the prepared Windows worktree. The preview prints a loopback URL and does not open a window. Stop it with Ctrl+C. Reload to reset a scenario.

```powershell
node lab/t3/setup/run.mjs
```

The default walkthrough starts at Welcome. Choose Connect an AI, install Claude, wait for the next check, then select Sign In. Enter any disposable text and press Enter. Never use a real sign-in code. The disabled Continue or Open Wink button becomes available after the simulated account check.

Append a query to the printed root URL to start elsewhere.

| Query | Walkthrough |
| --- | --- |
| `?screen=connections&state=missing&fail=install` | Expand More Engines, retry the failed install, then sign in. |
| `?state=signedout&fail=start` | Continue to an installed provider. Retry the first failed Sign In. |
| `?screen=connections&state=paste&fail=submit` | Retry just the masked submission. Cancel and reopen to discard a draft. |
| `?screen=connections&state=site` | The sample code belongs on the provider site. The link simulates approval. |
| `?screen=connections&state=browser` | The link simulates browser approval without code entry. |
| `?screen=connections&state=paste&lang=ko&theme=light` | Korean and the light skin. |

The preview mounts Wink's Onboarding and SettingsModal with their real setup controls and sign-in polling. Instances, install dispatch, clipboard, links, network replies and verification are simulated in memory. Navigation outside setup is inert. No CLI, provider session, Wink server, telemetry or updater is started.

## Compare

```powershell
node lab/t3/setup/run.mjs --before
node lab/t3/setup/run.mjs --check
```

Stop the first preview before running the second command. The comparison reads the original UI files at `868996e45ba85072b743a4944a6c2f74e1099240` directly from local Git. It reuses the same fixtures and verify-wink picture helpers. Full-window pictures, a 392 px phone pair and the font manifest go under `.omb-scratch/setup-shots`. Each run creates a new disposable home. The check uses the private Playwright copy in `.omb-scratch/playwright` and its matching headless browser under `.omb-scratch/browsers`. The preview alone needs only the existing worktree dependencies, Node, Git and the local RAM gate.
