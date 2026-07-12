# Auto Create RDP — Telegram Bot (Node.js)

## Problem Statement
INSTALL WINDOWS HARUS MELALUI SSH. Bot orchestrator saja — semua download & install Windows dilakukan di dalam VPS via SSH. Kirim credentials HANYA setelah validasi RDP handshake sukses.

## Flow (implemented in `src/provision/rdp/rdpOrchestrator.js`)
1. Payment success → queue
2. Auto-pick DigitalOcean token READY (providerService.findReadyApis)
3. Create Ubuntu 22.04 droplet (adapter.createInstance)
4. Wait droplet ACTIVE via adapter.waitUntilActive (poll /droplets/:id)
5. Wait SSH ready + test login (rdpSSH.waitForSSH)
6. Precheck di VPS (winInstaller.precheckOnVps): internet, DNS, script, ISO URL, disk
7. Run `bin456789/reinstall.sh windows --image-name --iso ...` via SSH — ISO di-download di VPS
8. Monitor 5 sinyal reboot (port22, uptime probe, OS family, host-key, DO API actions)
9. Wait port 3389 up + validate X.224 RDP handshake (rdpValidator)
10. Kirim credentials

## Round-7 Hardening (Jan 2026)
User report: "Setelah reinstall — reboot tidak terjadi / Alpine stuck download ISO"
- REINSTALL_MAX_TIMEOUT 60 → **90 min**
- REBOOT_HARD_LIMIT 5 → **10 min**
- Force-reboot **3-tier escalation**: reboot → power_cycle → power_off+power_on (grace 2 min per stage)
- **Alpine stuck detector**: if Alpine SSH open > 25 min tanpa transisi ke Windows, auto power_cycle
- **archive.org resolver retry** 3× exponential backoff (1s / 3s / 7s)

## Test Coverage
- 41/41 static assertions PASS (round-3, 4, 6, 7, provider selection)
- E2E belum dijalankan (butuh DO token + saldo real)

## Not Changed (per user request)
- Provider Management system — auto-pick token READY, auto-fallback saat gagal
- Payment gateway (autogopay, binancepay)
- Reinstall script (tetap bin456789/reinstall)
- UI Telegram (single-message edit)
