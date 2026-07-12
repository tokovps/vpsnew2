// Post-install validation. Windows reinstall may report "done" long before
// the OS is actually ready to accept RDP. We enforce a *strict* validation
// gate — details are only released to the user when EVERY check passes.
//
// Checks performed (in order):
//   1. Ping-like TCP reachability on any known post-install port.
//   2. Port 22 is CLOSED (proves the box is no longer Linux).
//   3. TCP 3389 (RDP) reaches ESTABLISHED state.
//   4. RDP handshake: X.224 Connection Request → Server responds with
//      a valid RDP Negotiation Response (proves the RDP service is
//      actually running, not just a random listener).
//
// The X.224 probe is intentionally low-level so we don't need any RDP
// client library. See MS-RDPBCGR §5.3.5.
const net = require('net');
const cfg = require('./rdpConfig');
const { createNullLogger } = require('./rdpDebugLogger');

function tcpProbe(host, port, timeoutMs = 5000) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { s.destroy(); } catch (_) {} resolve(ok); };
    s.setTimeout(timeoutMs);
    s.once('connect', () => finish(true));
    s.once('timeout', () => finish(false));
    s.once('error',   () => finish(false));
    try { s.connect(port, host); } catch (_) { finish(false); }
  });
}

// Send an X.224 Connection Request PDU and validate the peer response header.
// Returns true if we got a proper TPKT+X.224 CC (0x0d 0x0a 0x03 ... 0xD0) reply.
function rdpHandshake(host, port = 3389, timeoutMs = 8000) {
  return new Promise((resolve) => {
    const s = new net.Socket();
    let done = false;
    const finish = (ok) => { if (done) return; done = true; try { s.destroy(); } catch (_) {} resolve(ok); };
    s.setTimeout(timeoutMs);
    s.once('error',   () => finish(false));
    s.once('timeout', () => finish(false));
    s.once('connect', () => {
      // Minimal X.224 Connection Request PDU (19 bytes, "Cookie: mstshash=" omitted for brevity)
      const pdu = Buffer.from([
        0x03, 0x00, 0x00, 0x13, // TPKT header  (version 3, length 19)
        0x0e, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00, // X.224 CR TPDU
        0x01, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00, // RDP nego request
      ]);
      s.write(pdu);
    });
    s.once('data', (buf) => {
      // Expected reply starts with 0x03 0x00 (TPKT) and byte 5 == 0xD0 (CC)
      const ok = buf.length >= 6 && buf[0] === 0x03 && buf[1] === 0x00 && buf[5] === 0xD0;
      finish(ok);
    });
    try { s.connect(port, host); } catch (_) { finish(false); }
  });
}

/**
 * Run the full validation sweep. Emits granular progress so the UI can
 * flip individual checklist items from ⬜ → ✅ in realtime.
 */
async function validateWindowsReady(host, {
  onCheck = () => {},
  attempts = cfg.RDP_VALIDATE_ATTEMPTS,
  intervalMs = cfg.RDP_VALIDATE_INTERVAL_MS,
  rdpPort = cfg.RDP_PORT,
  debug = createNullLogger('validate'),
} = {}) {
  const state = {
    linuxDown:  false,  // port 22 closed
    portOpen:   false,  // 3389 reachable
    rdpService: false,  // handshake succeeded
    booted:     false,  // best-effort: any responsive port
  };
  debug.info('RDP_VALIDATE', `Validation loop started`, { host, rdpPort, attempts, intervalMs });
  for (let i = 1; i <= attempts; i++) {
    // Booted = anything responding
    const p3389 = await tcpProbe(host, rdpPort, 4000);
    const p22   = await tcpProbe(host, 22, 3000);

    state.booted    = state.booted || p3389 || (!p22 && p3389);
    state.linuxDown = !p22;              // when Windows is up, sshd is gone
    state.portOpen  = p3389;

    debug.debug('PING', `probe attempt=${i}`, { host, port22: p22, port3389: p3389 });
    debug.debug('PORT_22', `open=${p22}`, { host, attempt: i });
    debug.debug('PORT_3389', `open=${p3389}`, { host, attempt: i });

    if (p3389) {
      state.rdpService = await rdpHandshake(host, rdpPort, 6000);
      debug.info('RDP_VALIDATE', `handshake attempt=${i} ok=${state.rdpService}`, { host });
    }
    onCheck({ attempt: i, ...state });

    if (state.linuxDown && state.portOpen && state.rdpService) {
      debug.info('RDP_VALIDATE', 'Validation PASSED', { host, attempts: i, state });
      return { ok: true, state };
    }
    if (i < attempts) await new Promise(r => setTimeout(r, intervalMs));
  }
  debug.error('RDP_VALIDATE', 'Validation FAILED — exhausted attempts', { host, state, attempts });
  return { ok: false, state };
}

module.exports = { tcpProbe, rdpHandshake, validateWindowsReady };
