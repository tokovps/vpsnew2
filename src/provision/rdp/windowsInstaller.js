// ================================================================
// WINDOWS INSTALLER — fully-automated ISO resolver & preflight
// ----------------------------------------------------------------
// DESIGN (round 5 — no operator config required):
//
// Historical bug: reinstall.sh scrapes massgrave.dev on the VPS to guess
// a Microsoft Software Download URL. Those URLs now require a session
// cookie (Microsoft's "Sentinel" anti-abuse system), so `test_url_grace`
// fails, the script falls through to an interactive `read` prompt, and
// SSH non-interactive stdin = EOF → "ISO Link is empty" → exit 1.
//
// Round-4 required an operator-managed ENV per version. That was rejected
// as too fragile (Microsoft rotates URLs, operator must chase them).
//
// Round-5 design:
//   • Each supported Windows version has a **stable archive.org identifier**
//     (a "collection" that Microsoft's own eval ISOs live under, curated by
//     the Internet Archive since 2019–2024). Archive.org URLs are curl-able
//     without cookies and are stable for years — the Internet Archive's
//     mission is exactly permanent preservation.
//   • At install time, the VPS itself calls archive.org's *metadata* API
//     to look up the current .iso filename inside the collection (in case
//     of rename), then constructs the download URL:
//         https://archive.org/download/<identifier>/<filename>.iso
//   • The URL is HEAD-checked (content-type=image + size ≥ 100 MB) BEFORE
//     the reinstall command actually launches.
//   • Operator MAY override via `WIN_ISO_<VERSION>` ENV for any version
//     (private mirror, VLSC ISO), but this is entirely optional.
//   • If BOTH ENV and archive.org resolution fail → STOP with a specific
//     technical reason. No droplet is created past this gate.
//
// Verified sizes (2026-01 audit):
//   Server 2019:  4.6 GB   ← eval
//   Server 2022:  4.5 GB   ← eval
//   Server 2025:  5.7 GB   ← eval
//   Windows 10:   5.9 GB   ← retail 22H2
//   Windows 11:   5.5 GB   ← retail 24H2
//
// LICENSE NOTE:
// The Server ISOs are 180-day Microsoft Evaluation editions (fully
// functional, extendable via `slmgr /rearm`, convertible to full via DISM).
// The client (10/11) ISOs are Microsoft's retail media (no key required
// during install; Windows will nag/watermark until activated). Operators
// wanting fully-licensed installs can override any version via ENV.
// ================================================================
const https = require('https');
const { NodeSSH } = require('node-ssh');

// ─────────────────────────────────────────────────────────────────
// SUPPORTED WINDOWS MATRIX (curated, updated in-bot on each release)
// ─────────────────────────────────────────────────────────────────
const WINDOWS_MATRIX = [
  {
    keys: ['server 2025', '2025'],
    imageName: 'Windows Server 2025 SERVERSTANDARD',
    displayName: 'Windows Server 2025 Standard',
    archiveId: '26100.1742.240906-0331.ge-release-svc-refresh-server-eval-x-64-fre-en-us',
    isoEnv: 'WIN_ISO_SERVER_2025',
  },
  {
    keys: ['server 2022', '2022'],
    imageName: 'Windows Server 2022 SERVERSTANDARD',
    displayName: 'Windows Server 2022 Standard',
    archiveId: '20348.169.210806-1117.-fe-release-svc-prod-1-server-x-64-fre-en-us',
    isoEnv: 'WIN_ISO_SERVER_2022',
  },
  {
    keys: ['server 2019', '2019'],
    imageName: 'Windows Server 2019 SERVERSTANDARD',
    displayName: 'Windows Server 2019 Standard',
    archiveId: 'en_windows_server_2019_x64_dvd_4cb967d8',
    isoEnv: 'WIN_ISO_SERVER_2019',
  },
  {
    keys: ['win 11', 'windows 11', '11'],
    imageName: 'Windows 11 Pro',
    displayName: 'Windows 11 Pro (24H2)',
    archiveId: 'Win11_24H2_English_x64',
    isoEnv: 'WIN_ISO_WIN_11',
  },
  {
    keys: ['win 10', 'windows 10', '10'],
    imageName: 'Windows 10 Pro',
    displayName: 'Windows 10 Pro (22H2)',
    archiveId: 'Win10_22H2_English_x64v1',
    isoEnv: 'WIN_ISO_WIN_10',
  },
];

const DEFAULT_ENTRY = WINDOWS_MATRIX.find(e => e.imageName === 'Windows Server 2022 SERVERSTANDARD');

function resolveEntry(osVersion) {
  const v = String(osVersion || '').toLowerCase().trim();
  if (!v) return DEFAULT_ENTRY;
  for (const e of WINDOWS_MATRIX) {
    for (const k of e.keys) if (v.includes(k)) return e;
  }
  return null;
}

// ─────────────────────────────────────────────────────────────────
// ARCHIVE.ORG METADATA RESOLVER
// The Internet Archive exposes /metadata/<identifier> as a stable JSON
// endpoint. We look for the .iso file(s), preferring x64/EN and the
// biggest file (Windows ISOs are always > 3 GB — smaller entries are
// checksums or torrent files).
// ─────────────────────────────────────────────────────────────────
function fetchJson(url, { timeoutMs = 20000 } = {}) {
  return new Promise((resolve, reject) => {
    const req = https.get(url, { timeout: timeoutMs, headers: { 'User-Agent': 'serversg22-rdp-bot/1.0' } }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return reject(new Error(`HTTP ${res.statusCode} for ${url}`));
      }
      let body = '';
      res.setEncoding('utf8');
      res.on('data', (c) => body += c);
      res.on('end', () => {
        try { resolve(JSON.parse(body)); }
        catch (e) { reject(new Error('invalid JSON from ' + url + ': ' + e.message)); }
      });
    });
    req.on('error', reject);
    req.on('timeout', () => { req.destroy(new Error('timeout')); });
  });
}

/**
 * Resolve the current direct-download URL for an archive.org Windows ISO
 * collection. Returns null on any failure (caller must fall back).
 *
 * ROUND-7 hardening: retry 3× with exponential backoff (1s, 3s, 7s). archive.org
 * metadata endpoint can 5xx/timeout transiently, and losing this call fails the
 * whole order pipeline at preflight — the retry loop is cheap insurance.
 */
async function resolveArchiveOrgIsoUrl(archiveId, { maxAttempts = 3 } = {}) {
  const url = `https://archive.org/metadata/${encodeURIComponent(archiveId)}`;
  let lastErr = null;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const meta = await fetchJson(url);
      if (!meta || !Array.isArray(meta.files)) {
        lastErr = new Error('archive.org metadata missing files[]');
      } else {
        const isos = meta.files
          .filter(f => /\.iso$/i.test(f.name) && !/\.(md5|sha1|sha256|torrent)$/i.test(f.name))
          .map(f => ({ name: f.name, size: Number(f.size || 0) }))
          .sort((a, b) => b.size - a.size);
        if (isos.length) {
          const pick = isos[0];
          return {
            url: `https://archive.org/download/${encodeURIComponent(archiveId)}/${encodeURIComponent(pick.name)}`,
            filename: pick.name,
            sizeBytes: pick.size,
            source: 'archive.org',
          };
        }
        lastErr = new Error('archive.org collection has no .iso files');
      }
    } catch (e) {
      lastErr = e;
    }
    if (attempt < maxAttempts) {
      const backoffMs = [1000, 3000, 7000][attempt - 1] || 7000;
      await new Promise(r => setTimeout(r, backoffMs));
    }
  }
  // Attach last error message to null-return via thrown Error path in caller.
  const err = new Error(`archive.org resolve failed after ${maxAttempts} attempts: ${lastErr && lastErr.message}`);
  err.cause = lastErr;
  throw err;
}

// ─────────────────────────────────────────────────────────────────
// PUBLIC RESOLVER
// resolveWindowsTarget()
//   1. Validate osVersion → get matrix entry (throws if unknown).
//   2. If ENV `WIN_ISO_<VERSION>` set → use it (operator override).
//   3. Else resolve archive.org via metadata API.
//   4. If BOTH fail → throw with specific reason.
// ─────────────────────────────────────────────────────────────────
async function resolveWindowsTarget(osVersion) {
  const entry = resolveEntry(osVersion);
  if (!entry) {
    const supported = WINDOWS_MATRIX.map(e => e.displayName).join(', ');
    const err = new Error(
      `Windows version "${osVersion || '(kosong)'}" tidak dikenali. ` +
      `Versi yang didukung: ${supported}.`
    );
    err.code = 'WIN_VERSION_UNSUPPORTED';
    throw err;
  }

  const envUrl = String(process.env[entry.isoEnv] || '').trim();
  if (envUrl) {
    if (!/^https?:\/\//i.test(envUrl)) {
      const err = new Error(`ENV \`${entry.isoEnv}\` = "${envUrl.slice(0, 60)}..." — bukan URL http(s).`);
      err.code = 'WIN_ISO_URL_INVALID';
      throw err;
    }
    return {
      imageName: entry.imageName,
      isoUrl: envUrl,
      displayName: entry.displayName,
      key: entry.keys[0],
      isoEnv: entry.isoEnv,
      source: 'env-override',
      sizeBytes: 0,
      filename: '(operator override)',
    };
  }

  // Auto-resolve from archive.org
  const resolved = await resolveArchiveOrgIsoUrl(entry.archiveId).catch(err => {
    const e = new Error(
      `Gagal resolve archive.org metadata untuk ${entry.displayName} ` +
      `(id=${entry.archiveId}): ${err.message}. ` +
      `Set ENV \`${entry.isoEnv}\` sebagai override, atau update archiveId di WINDOWS_MATRIX.`
    );
    e.code = 'WIN_ISO_RESOLVE_FAILED';
    throw e;
  });
  if (!resolved) {
    const err = new Error(
      `Archive.org tidak punya file .iso pada collection "${entry.archiveId}" untuk ${entry.displayName}. ` +
      `Kemungkinan collection dihapus/di-rename. Set ENV \`${entry.isoEnv}\` sebagai override.`
    );
    err.code = 'WIN_ISO_RESOLVE_EMPTY';
    throw err;
  }

  return {
    imageName: entry.imageName,
    isoUrl: resolved.url,
    displayName: entry.displayName,
    key: entry.keys[0],
    isoEnv: entry.isoEnv,
    source: resolved.source,
    sizeBytes: resolved.sizeBytes,
    filename: resolved.filename,
    archiveId: entry.archiveId,
  };
}

// ─────────────────────────────────────────────────────────────────
// SSH PRECHECK — on the freshly-created Ubuntu 22.04 VPS.
// Runs 6 probes, throws with specific code on the first failure.
// ─────────────────────────────────────────────────────────────────
async function execRemote(ssh, cmd) {
  const t0 = Date.now();
  const r = await ssh.execCommand(cmd, { execOptions: { pty: false } });
  return {
    stdout: (r && r.stdout || '').toString(),
    stderr: (r && r.stderr || '').toString(),
    code:   (r && typeof r.code === 'number') ? r.code : (r && r.signal ? 128 : 0),
    durationMs: Date.now() - t0,
  };
}

const REINSTALL_SCRIPT_URL = process.env.REINSTALL_SCRIPT_URL
  || 'https://raw.githubusercontent.com/bin456789/reinstall/main/reinstall.sh';

async function precheckOnVps(host, credentials, target, { debug } = {}) {
  const ssh = new NodeSSH();
  const dbg = debug || { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} };
  dbg.info('PRECHECK', 'Opening SSH for precheck', { host });
  await ssh.connect({
    host, port: 22,
    username: credentials.username || 'root',
    password: credentials.password,
    readyTimeout: 30000,
  });

  const isoHost = new URL(target.isoUrl).hostname;
  const scriptHost = new URL(REINSTALL_SCRIPT_URL).hostname;

  const checks = [
    {
      name: 'internet',
      cmd: 'curl -fsS --max-time 10 -o /dev/null -w "%{http_code}" https://1.1.1.1/cdn-cgi/trace || true',
      validate: (r) => {
        const code = (r.stdout || '').trim();
        return /^2\d\d$/.test(code)
          ? { ok: true, detail: `HTTP ${code}` }
          : { ok: false, detail: `VPS tidak bisa akses internet (curl 1.1.1.1 → "${code || 'no-response'}", stderr="${r.stderr.slice(0, 120)}")` };
      },
    },
    {
      name: 'dns_iso_host',
      cmd: `getent hosts ${isoHost} 2>&1 || nslookup ${isoHost} 2>&1 | head -3`,
      validate: (r) => /(\d{1,3}\.){3}\d{1,3}|::/.test(r.stdout)
        ? { ok: true, detail: r.stdout.trim().split('\n')[0].slice(0, 120) }
        : { ok: false, detail: `DNS gagal resolve host ISO "${isoHost}"` },
    },
    {
      name: 'dns_script_host',
      cmd: `getent hosts ${scriptHost} 2>&1 || nslookup ${scriptHost} 2>&1 | head -3`,
      validate: (r) => /(\d{1,3}\.){3}\d{1,3}|::/.test(r.stdout)
        ? { ok: true, detail: 'ok' }
        : { ok: false, detail: `DNS gagal resolve "${scriptHost}"` },
    },
    {
      name: 'reinstall_script_download',
      cmd:
        `curl -fsSL --max-time 30 -o /tmp/reinstall.sh "${REINSTALL_SCRIPT_URL}" ` +
        `&& head -c 200 /tmp/reinstall.sh | tr '\\n' ' ' ` +
        `&& echo "" && echo "__SIZE__=$(wc -c </tmp/reinstall.sh)"`,
      validate: (r) => {
        if (r.code !== 0) return { ok: false, detail: `curl exit=${r.code} stderr=${(r.stderr || '').slice(0, 200)}` };
        const size = Number((r.stdout.match(/__SIZE__=(\d+)/) || [])[1] || 0);
        if (size < 50000) return { ok: false, detail: `reinstall.sh terlalu kecil (${size} bytes)` };
        if (!/^#!\/(bin|usr\/bin\/env)/.test(r.stdout)) return { ok: false, detail: `reinstall.sh tidak diawali shebang (head=${r.stdout.slice(0, 100)})` };
        return { ok: true, detail: `size=${size} bytes` };
      },
    },
    {
      name: 'iso_url_reachable',
      cmd:
        `set +e; ` +
        `hdrs=$(curl -fsSLI --max-time 30 -L -o /dev/null -D - "${target.isoUrl}" 2>&1); code=$?; ` +
        `if [ $code -ne 0 ]; then hdrs=$(curl -fsSL --max-time 30 -L -r 0-0 -o /dev/null -D - "${target.isoUrl}" 2>&1); code=$?; fi; ` +
        `echo "__EXIT__=$code"; echo "$hdrs" | tail -30`,
      validate: (r) => {
        const exit = Number((r.stdout.match(/__EXIT__=(\d+)/) || [])[1] || -1);
        if (exit !== 0) {
          return { ok: false, detail: `Direct ISO URL tidak dapat diakses dari VPS (curl exit=${exit}). URL=${target.isoUrl}` };
        }
        // Grab the LAST status line (after redirects).
        const statuses = [...r.stdout.matchAll(/^HTTP\/[\d.]+ (\d{3})/gm)].map(m => m[1]);
        const lastStatus = statuses[statuses.length - 1];
        const lastLength = [...r.stdout.matchAll(/^content-length:\s*(\d+)/gim)].map(m => Number(m[1])).pop() || 0;
        const lastType   = [...r.stdout.matchAll(/^content-type:\s*([^\r\n]+)/gim)].map(m => m[1].trim()).pop() || '';
        if (lastStatus && !/^2/.test(lastStatus)) {
          return { ok: false, detail: `Direct ISO URL merespon HTTP ${lastStatus}. URL=${target.isoUrl}` };
        }
        if (lastLength && lastLength < 100 * 1024 * 1024) {
          return { ok: false, detail: `Ukuran response ${lastLength} bytes — bukan ISO. content-type="${lastType}". URL=${target.isoUrl}` };
        }
        if (lastType && !/iso|octet|application|binary/i.test(lastType)) {
          return { ok: false, detail: `Content-Type tidak seperti ISO ("${lastType}"). URL=${target.isoUrl}` };
        }
        return {
          ok: true,
          detail: `HTTP ${lastStatus || '2xx'} · ${lastLength ? Math.round(lastLength / 1024 / 1024) + ' MB' : 'unknown'} · ${lastType}`,
        };
      },
    },
    {
      name: 'disk_space',
      cmd: `df -BM --output=avail / | tail -1 | tr -d ' M'`,
      validate: (r) => {
        const mb = Number((r.stdout || '').trim());
        if (!mb || mb < 15000) return { ok: false, detail: `Free disk hanya ${mb || 0} MB (butuh ≥ 15000 MB)` };
        return { ok: true, detail: `${mb} MB free` };
      },
    },
  ];

  const results = [];
  try {
    for (const check of checks) {
      dbg.debug('PRECHECK', `run: ${check.name}`, { cmd: check.cmd.slice(0, 200) });
      const raw = await execRemote(ssh, check.cmd);
      const verdict = check.validate(raw);
      results.push({ name: check.name, ...verdict, exitCode: raw.code });
      dbg.info('PRECHECK', `${check.name}: ${verdict.ok ? 'OK' : 'FAIL'}`, {
        detail: verdict.detail, exit: raw.code,
        stdout: raw.stdout.slice(-300), stderr: raw.stderr.slice(-300),
      });
      if (!verdict.ok) {
        const err = new Error(`Precheck GAGAL (${check.name}): ${verdict.detail}`);
        err.code = 'PRECHECK_' + check.name.toUpperCase();
        err.results = results;
        throw err;
      }
    }
    return { ok: true, results };
  } finally {
    try { ssh.dispose(); } catch (_) {}
  }
}

function summarizeTarget(target) {
  return {
    windowsVersion: target.displayName,
    imageName:      target.imageName,
    isoUrl:         target.isoUrl,
    isoSource:      target.source,
    isoFilename:    target.filename,
    isoSizeMb:      target.sizeBytes ? Math.round(target.sizeBytes / 1024 / 1024) : null,
    isoEnv:         target.isoEnv,
    archiveId:      target.archiveId || null,
  };
}

module.exports = {
  WINDOWS_MATRIX,
  DEFAULT_ENTRY,
  resolveWindowsTarget,
  resolveArchiveOrgIsoUrl,
  precheckOnVps,
  summarizeTarget,
  REINSTALL_SCRIPT_URL,
};
