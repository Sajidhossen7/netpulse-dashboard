const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const net = require('net');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn, exec } = require('child_process');

// Guard stdout/stderr for Windows GUI-subsystem EXE where no console handle is attached
if (process.stdout) process.stdout.on('error', () => {});
if (process.stderr) process.stderr.on('error', () => {});

const DEFAULT_PORT = Number(process.env.PORT) || 3000;
const IS_PACKAGED_EXE = Boolean(process.pkg);
const LOG_FILE_PATH = path.join(os.tmpdir(), 'netpulse-dashboard.log');

const app = express();
const server = http.createServer(app);
const io = new Server(server);

let activePort = DEFAULT_PORT;

// Serve static assets from __dirname/public (works in both `node server.js` and pkg .exe)
app.use(express.static(path.join(__dirname, 'public')));

// Health check endpoint used for single-instance detection
app.get('/api/health', (_req, res) => {
  res.json({
    app: 'netpulse-dashboard',
    status: 'ok',
    port: activePort,
  });
});

// Module-level state shared across connected clients
let pingTimer = null;
let k6Process = null;
let pingSessionId = 0;
let isShuttingDown = false;
let guiChildProcess = null;
let hasHadClient = false;
let idleShutdownTimer = null;

function writeLog(message) {
  const line = `[${new Date().toISOString()}] ${message}\n`;
  try {
    console.log(message);
  } catch (_) {}
  try {
    if (fs.existsSync(LOG_FILE_PATH) && fs.statSync(LOG_FILE_PATH).size > 200 * 1024) {
      fs.writeFileSync(LOG_FILE_PATH, line, 'utf8');
    } else {
      fs.appendFileSync(LOG_FILE_PATH, line, 'utf8');
    }
  } catch (_) {}
}

/**
 * Locate k6 binary automatically (supports portable sibling k6.exe, WinGet, Chocolatey, Scoop, or PATH).
 */
function resolveK6Binary() {
  if (process.platform === 'win32') {
    const candidates = [
      path.join(path.dirname(process.execPath), 'k6.exe'),
      path.join(process.cwd(), 'k6.exe'),
      'C:\\Program Files\\k6\\k6.exe',
      'C:\\Program Files (x86)\\k6\\k6.exe',
      path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'WinGet', 'Links', 'k6.exe'),
      path.join(process.env.LOCALAPPDATA || '', 'Programs', 'k6', 'k6.exe'),
      path.join(process.env.USERPROFILE || '', 'scoop', 'shims', 'k6.exe'),
      'C:\\ProgramData\\chocolatey\\bin\\k6.exe',
    ];

    for (const candidate of candidates) {
      try {
        if (candidate && fs.existsSync(candidate)) {
          return { path: candidate, foundExact: true };
        }
      } catch (_) {}
    }
  }

  return { path: 'k6', foundExact: false };
}

/**
 * Find Microsoft Edge or Google Chrome on Windows to open NetPulse as a clean Desktop GUI app window.
 */
function findWindowsAppBrowser() {
  const candidates = [
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    path.join(process.env.LOCALAPPDATA || '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
  ];

  for (const candidate of candidates) {
    try {
      if (candidate && fs.existsSync(candidate)) {
        return candidate;
      }
    } catch (_) {}
  }

  return null;
}

/**
 * Open the NetPulse GUI window directly (App mode on Windows, default browser fallback elsewhere).
 */
function openGuiInterface(url, options = {}) {
  const { detachOnly = false } = options;
  if (process.env.NETPULSE_NO_OPEN === '1') {
    return;
  }

  if (process.platform === 'win32') {
    const browserPath = findWindowsAppBrowser();
    if (browserPath) {
      const profileDir = path.join(os.tmpdir(), `netpulse-gui-profile-${activePort}`);
      const args = [
        `--app=${url}`,
        `--user-data-dir=${profileDir}`,
        '--window-size=1380,880',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
      ];

      try {
        const launchedAt = Date.now();
        const child = spawn(browserPath, args, {
          detached: detachOnly,
          stdio: 'ignore',
          windowsHide: false,
        });

        if (detachOnly) {
          child.unref();
          return;
        }

        guiChildProcess = child;

        child.on('exit', () => {
          guiChildProcess = null;
          // In packaged EXE mode (no console window), closing the GUI window shuts down the backend cleanly
          if (IS_PACKAGED_EXE && !isShuttingDown && Date.now() - launchedAt > 1500) {
            setTimeout(() => {
              if (!isShuttingDown && io.engine.clientsCount === 0) {
                writeLog('GUI window closed with no active clients. Shutting down NetPulse.');
                gracefulShutdown();
              }
            }, 1200);
          }
        });

        child.on('error', () => {
          exec(`start "" "${url}"`, { windowsHide: true }, () => {});
        });

        return;
      } catch (_) {
        // Fall through to default browser
      }
    }

    exec(`start "" "${url}"`, { windowsHide: true }, () => {});
    return;
  }

  if (process.platform === 'darwin') {
    exec(`open "${url}"`, () => {});
  } else {
    exec(`xdg-open "${url}"`, () => {});
  }
}

/**
 * Check whether an existing NetPulse server is already running on a given port.
 */
function probeExistingNetPulse(port) {
  return new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/api/health`, { timeout: 800 }, (res) => {
      let body = '';
      res.on('data', (chunk) => {
        body += chunk;
      });
      res.on('end', () => {
        try {
          const parsed = JSON.parse(body);
          resolve(parsed && parsed.app === 'netpulse-dashboard');
        } catch (_) {
          resolve(false);
        }
      });
    });

    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.on('error', () => resolve(false));
  });
}

/**
 * Format current local time as HH:MM:SS for chart labels and log entries.
 */
function formatTimestamp() {
  return new Date().toLocaleTimeString('en-US', { hour12: false });
}

/**
 * Perform a single TCP connection check against host:port.
 * Always destroys the socket to prevent file descriptor leaks.
 */
function tcpPing(host, port, timeout = 3000) {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    const startTime = process.hrtime.bigint();
    let settled = false;

    function finish(status, latency, error) {
      if (settled) return;
      settled = true;

      socket.setTimeout(0);
      socket.removeAllListeners('connect');
      socket.removeAllListeners('timeout');
      socket.removeAllListeners('error');
      socket.on('error', () => {});
      socket.destroy();

      resolve({
        time: formatTimestamp(),
        status,
        latency,
        error,
      });
    }

    socket.setTimeout(timeout);

    socket.once('connect', () => {
      const elapsedMs = Number(process.hrtime.bigint() - startTime) / 1e6;
      finish('OK', Number(elapsedMs.toFixed(1)), null);
    });

    socket.once('timeout', () => {
      finish('TIMEOUT', null, `Timed out after ${timeout}ms`);
    });

    socket.once('error', (err) => {
      finish('ERROR', null, err.code || err.message || 'Connection failed');
    });

    try {
      socket.connect(port, host);
    } catch (err) {
      finish('ERROR', null, err.message || 'Invalid host or port');
    }
  });
}

function stopPingMonitor() {
  if (pingTimer) {
    clearInterval(pingTimer);
    pingTimer = null;
  }
  pingSessionId += 1;
}

/**
 * Generate a valid k6 script using the ramping-vus executor.
 */
function generateK6Script({ url, startVUs, sleepTime, timeout, discardBodies, stages }) {
  const safeUrl = String(url || '').trim();
  const parsedStartVUs = parseInt(startVUs, 10);
  const safeStartVUs = Number.isFinite(parsedStartVUs) && parsedStartVUs >= 0 ? parsedStartVUs : 5;

  const parsedSleep = Number(sleepTime);
  const safeSleep = Number.isFinite(parsedSleep) && parsedSleep >= 0 ? parsedSleep : 2;

  const safeTimeout = String(timeout || '10s').trim() || '10s';
  const safeDiscardBodies = Boolean(discardBodies);

  const sanitizedStages = Array.isArray(stages)
    ? stages
        .map((stage) => {
          const duration = String(stage && stage.duration ? stage.duration : '').trim();
          const target = parseInt(stage && stage.target, 10);
          return {
            duration: duration || '30s',
            target: Number.isFinite(target) && target >= 0 ? target : 0,
          };
        })
        .filter((stage) => stage.duration.length > 0)
    : [];

  const finalStages =
    sanitizedStages.length > 0
      ? sanitizedStages
      : [
          { duration: '1m', target: 50 },
          { duration: '2m', target: 200 },
          { duration: '2m', target: 500 },
          { duration: '1m', target: 0 },
        ];

  const stagesJson = JSON.stringify(finalStages, null, 2)
    .split('\n')
    .map((line, index) => (index === 0 ? line : `      ${line}`))
    .join('\n');

  return `import http from 'k6/http';
import { check, sleep } from 'k6';

export const options = {
  discardResponseBodies: ${safeDiscardBodies},
  scenarios: {
    netpulse_stress: {
      executor: 'ramping-vus',
      startVUs: ${safeStartVUs},
      stages: ${stagesJson},
      gracefulRampDown: '15s',
    },
  },
};

export default function () {
  const res = http.get(${JSON.stringify(safeUrl)}, {
    timeout: ${JSON.stringify(safeTimeout)},
  });

  check(res, {
    'Server responded': (r) => r.status > 0,
  });

  sleep(${safeSleep});
}
`;
}

/**
 * Terminate a running k6 process and its child process tree silently.
 */
function terminateK6Process(proc) {
  if (!proc || !proc.pid) return;

  if (process.platform === 'win32') {
    exec(`taskkill /pid ${proc.pid} /T /F`, { windowsHide: true }, () => {});
  } else {
    try {
      proc.kill('SIGINT');
    } catch (_) {}
  }
}

io.on('connection', (socket) => {
  hasHadClient = true;
  if (idleShutdownTimer) {
    clearTimeout(idleShutdownTimer);
    idleShutdownTimer = null;
  }

  const k6Info = resolveK6Binary();

  // Sync current server state with newly connected client
  socket.emit('status-sync', {
    pingRunning: Boolean(pingTimer),
    stressRunning: Boolean(k6Process),
    k6Found: k6Info.foundExact,
    k6Path: k6Info.path,
  });

  socket.on('disconnect', () => {
    // Fallback auto-shutdown in packaged GUI EXE mode when all browser windows close
    if (IS_PACKAGED_EXE && hasHadClient && !isShuttingDown && io.engine.clientsCount === 0) {
      if (idleShutdownTimer) clearTimeout(idleShutdownTimer);
      idleShutdownTimer = setTimeout(() => {
        if (!isShuttingDown && io.engine.clientsCount === 0 && !guiChildProcess) {
          writeLog('All dashboard clients disconnected. Exiting NetPulse.');
          gracefulShutdown();
        }
      }, 4500);
    }
  });

  // --- Live TCP Ping Events ---
  socket.on('start-ping', (payload = {}) => {
    const host = String(payload.host || '').trim();
    const port = parseInt(payload.port, 10);
    const requestedInterval = parseInt(payload.interval, 10);
    const interval = Math.max(300, Number.isFinite(requestedInterval) ? requestedInterval : 1000);

    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) {
      socket.emit('ping-result', {
        time: formatTimestamp(),
        status: 'ERROR',
        latency: null,
        error: 'Invalid host or port (port must be between 1 and 65535)',
      });
      socket.emit('ping-status', Boolean(pingTimer));
      return;
    }

    stopPingMonitor();
    const currentSession = pingSessionId;

    const runTick = async () => {
      const result = await tcpPing(host, port, 3000);
      if (currentSession !== pingSessionId) return;
      io.emit('ping-result', result);
    };

    pingTimer = setInterval(runTick, interval);
    io.emit('ping-status', true);

    runTick();
  });

  socket.on('stop-ping', () => {
    stopPingMonitor();
    io.emit('ping-status', false);
  });

  // --- k6 Stress Test Events ---
  socket.on('start-stress', (payload = {}) => {
    if (k6Process) {
      io.emit(
        'stress-log',
        '[WARN] A k6 stress test is already running. Stop the current test before starting another.\n'
      );
      return;
    }

    const url = String(payload.url || '').trim();
    if (!url) {
      io.emit('stress-log', '[ERROR] Target URL is required to start a k6 stress test.\n');
      io.emit('stress-status', false);
      return;
    }

    const scriptPath = path.join(os.tmpdir(), 'netpulse-k6-test.js');
    const scriptContent = generateK6Script({
      url,
      startVUs: payload.startVUs,
      sleepTime: payload.sleepTime,
      timeout: payload.timeout,
      discardBodies: payload.discardBodies,
      stages: payload.stages,
    });

    try {
      fs.writeFileSync(scriptPath, scriptContent, 'utf8');
    } catch (err) {
      io.emit('stress-log', `[ERROR] Failed to write temporary k6 script: ${err.message}\n`);
      io.emit('stress-status', false);
      return;
    }

    const k6Bin = resolveK6Binary();
    io.emit('stress-log', `[NetPulse] Script written to: ${scriptPath}\n`);
    io.emit('stress-log', `[NetPulse] Using k6 binary: ${k6Bin.path}\n`);
    io.emit('stress-log', `[NetPulse] Starting k6 stress test against ${url}...\n\n`);

    let child;
    if (k6Bin.foundExact) {
      child = spawn(k6Bin.path, ['run', scriptPath], { windowsHide: true });
    } else {
      const scriptArg = /\s/.test(scriptPath) ? `"${scriptPath}"` : scriptPath;
      child = spawn('k6', ['run', scriptArg], { shell: true, windowsHide: true });
    }

    k6Process = child;
    io.emit('stress-status', true);

    let stderrTail = '';

    if (child.stdout) {
      child.stdout.on('data', (chunk) => {
        io.emit('stress-log', chunk.toString());
      });
    }

    if (child.stderr) {
      child.stderr.on('data', (chunk) => {
        const text = chunk.toString();
        stderrTail = (stderrTail + text).slice(-500);
        io.emit('stress-log', text);
      });
    }

    child.on('error', (err) => {
      if (k6Process === child) {
        k6Process = null;
        io.emit('stress-status', false);
      }

      if (err.code === 'ENOENT') {
        io.emit(
          'stress-log',
          '\n[ERROR] k6 is not installed or not found on PATH.\n' +
            'Install k6 on Windows using: winget install k6\n'
        );
      } else {
        io.emit(
          'stress-log',
          `\n[ERROR] Failed to launch k6: ${err.message}\n` +
            'If k6 is not installed, run: winget install k6\n'
        );
      }
    });

    child.on('close', (code, signal) => {
      const wasActive = k6Process === child;
      if (wasActive) {
        k6Process = null;
        io.emit('stress-status', false);
      }

      if (
        code === 9009 ||
        code === 127 ||
        /not recognized|command not found/i.test(stderrTail)
      ) {
        io.emit(
          'stress-log',
          '\n[TIP] k6 was not found on PATH. Install it on Windows with: winget install k6\n'
        );
      }

      const signalText = signal ? `, signal: ${signal}` : '';
      io.emit('stress-log', `\n[NetPulse] k6 exited (code: ${code ?? 'null'}${signalText}).\n`);
    });
  });

  socket.on('stop-stress', () => {
    if (k6Process) {
      const activeProcess = k6Process;
      k6Process = null;
      io.emit('stress-status', false);
      io.emit('stress-log', '\n[NetPulse] Stopping k6 stress test...\n');
      terminateK6Process(activeProcess);
    } else {
      io.emit('stress-status', false);
    }
  });
});

function gracefulShutdown() {
  if (isShuttingDown) return;
  isShuttingDown = true;

  if (idleShutdownTimer) {
    clearTimeout(idleShutdownTimer);
    idleShutdownTimer = null;
  }

  stopPingMonitor();
  if (k6Process) {
    const activeProcess = k6Process;
    k6Process = null;
    terminateK6Process(activeProcess);
  }

  server.close(() => {
    process.exit(0);
  });
  setTimeout(() => process.exit(0), 1500).unref();
}

process.on('SIGINT', gracefulShutdown);
process.on('SIGTERM', gracefulShutdown);
process.on('uncaughtException', (err) => {
  writeLog(`Uncaught exception: ${err.stack || err.message}`);
});

function listenOnPort(port) {
  return new Promise((resolve, reject) => {
    const onError = (err) => {
      server.removeListener('listening', onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      const addr = server.address();
      resolve(typeof addr === 'object' && addr ? addr.port : port);
    };

    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(port, '127.0.0.1');
  });
}

async function startServer() {
  try {
    activePort = await listenOnPort(DEFAULT_PORT);
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      const existingNetPulse = await probeExistingNetPulse(DEFAULT_PORT);
      if (existingNetPulse) {
        activePort = DEFAULT_PORT;
        const existingUrl = `http://127.0.0.1:${DEFAULT_PORT}`;
        writeLog(`NetPulse is already running at ${existingUrl}. Opening GUI window...`);
        openGuiInterface(existingUrl, { detachOnly: true });
        setTimeout(() => process.exit(0), 500);
        return;
      }

      // Port 3000 is occupied by another app: find next open port cleanly
      let bound = false;
      for (let candidate = DEFAULT_PORT + 1; candidate <= DEFAULT_PORT + 20; candidate++) {
        try {
          activePort = await listenOnPort(candidate);
          bound = true;
          break;
        } catch (nextErr) {
          if (nextErr.code !== 'EADDRINUSE') throw nextErr;
        }
      }

      if (!bound) {
        activePort = await listenOnPort(0);
      }
    } else {
      throw err;
    }
  }

  const url = `http://127.0.0.1:${activePort}`;
  writeLog(`NetPulse Dashboard running at ${url}`);
  openGuiInterface(url);
}

startServer().catch((err) => {
  writeLog(`Fatal startup error: ${err.stack || err.message}`);
  process.exit(1);
});
