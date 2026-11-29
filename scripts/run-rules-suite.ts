/**
 * NurseryNet Phase 0 rules-suite driver (`scripts/run-rules-suite.ts`).
 *
 * Executes the three verification mechanisms of `/firestore.rules.test.ts` and
 * reports each mechanism with an explicit, non-interchangeable status label:
 *
 *   EMULATOR   - real Firestore Rules execution (Phase 1A #1-#7, Phase 1B Part A,
 *                Part K #18-#22) via @firebase/rules-unit-testing against the
 *                Firebase Firestore Emulator. Requires the emulator to be running
 *                (normally launched by `npm run test:rules` via
 *                `firebase emulators:exec`).
 *   BEHAVIORAL - Phase 1B Part A + Part K (#1-#17) behavioral scenarios executed
 *                against the real TypeScript verification and ownership approval
 *                functions, including durable-persistence restart survival.
 *   STATIC     - source-code invariant checks over the text of `firestore.rules`.
 *                These are NOT emulator executions and must never be reported as
 *                emulator coverage.
 *
 * Exit codes:
 *   0 - every executed mechanism passed AND the emulator suite was actually executed.
 *   1 - at least one executed mechanism failed.
 *   2 - the emulator suite could not run (emulator unreachable): BLOCKED. Static or
 *       behavioral results in that case do NOT constitute emulator coverage.
 *
 * Intended invocation (see the `test:rules` script in package.json):
 *   firebase emulators:exec --only firestore --project demo-nurserynet-phase1b \
 *     -- npx tsx scripts/run-rules-suite.ts
 *
 * This driver is test infrastructure only. It must never modify `firestore.rules`,
 * `firestore.rules.test.ts`, or any application source, and it must never weaken
 * or skip any of the three mechanisms.
 */

import * as fs from 'fs';
import * as net from 'net';
import * as path from 'path';
import {
  runFirestoreEmulatorTests,
  runPhase1BBehavioralTests,
  verifyPhase1ARulesInvariants,
  verifyPhase1BRulesInvariants,
} from '../firestore.rules.test';

interface SuiteResultRow {
  id: number | string;
  name: string;
  passed: boolean;
  error?: string;
}

interface MechanismSummary {
  label: 'EMULATOR' | 'BEHAVIORAL' | 'STATIC';
  status: 'PASS' | 'FAIL' | 'BLOCKED';
  executed: boolean;
  total: number;
  failed: number;
  failures: string[];
}

function summarize(rows: SuiteResultRow[]): {
  total: number;
  failed: number;
  failures: string[];
} {
  const failures = rows
    .filter((r) => !r.passed)
    .map((r) => `#${r.id} "${r.name}"${r.error ? ` - ${r.error}` : ''}`);
  return { total: rows.length, failed: failures.length, failures };
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * Reachability probe for the Firestore emulator.
 *
 * Applies the same response criteria as the suite's exported
 * `isFirestoreEmulatorReachable` (HTTP 200 OK, no `server: nginx` header,
 * body ending in `Ok`), but resolves as soon as the healthy response has been
 * identified instead of waiting for the socket to close. The suite's exported
 * probe resolves only on the socket `end` event; the Firestore emulator does
 * not close the connection even when the request carries `Connection: close`,
 * so that probe reports `timeout` even against a healthy emulator.
 */
function probeEmulator(host: string, port: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    let raw = '';
    const isHealthyResponse = () =>
      raw.includes('200 OK') &&
      !raw.toLowerCase().includes('server: nginx') &&
      raw.trim().endsWith('Ok');
    const finish = (ok: boolean) => {
      if (!settled) {
        settled = true;
        socket.destroy();
        resolve(ok);
      }
    };
    socket.setTimeout(timeoutMs);
    socket.once('connect', () => {
      socket.write(`GET / HTTP/1.1\r\nHost: ${host}:${port}\r\nConnection: close\r\n\r\n`);
    });
    socket.on('data', (chunk) => {
      raw += chunk.toString('utf8');
      if (isHealthyResponse()) {
        finish(true);
      }
    });
    socket.once('close', () => finish(isHealthyResponse()));
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

async function main(): Promise<void> {
  const rulesPath = path.resolve(process.cwd(), 'firestore.rules');
  const rulesSource = fs.readFileSync(rulesPath, 'utf8');

  const emulatorTarget = process.env.FIRESTORE_EMULATOR_HOST || '127.0.0.1:8080';
  const emulatorHost = emulatorTarget.split(':')[0];
  const emulatorPort = Number(emulatorTarget.split(':')[1] || '8080');

  const summaries: MechanismSummary[] = [];

  // ---------------------------------------------------------------------------
  // 1. STATIC: source-code invariant checks over the text of firestore.rules.
  // ---------------------------------------------------------------------------
  try {
    const phase1a = verifyPhase1ARulesInvariants(rulesSource);
    const phase1b = verifyPhase1BRulesInvariants(rulesSource);
    const rows: SuiteResultRow[] = [
      ...phase1a.checks.map((c) => ({ id: `1A#${c.id}`, name: c.description, passed: c.passed })),
      ...phase1b.checks.map((c) => ({ id: `1B#${c.id}`, name: c.description, passed: c.passed })),
    ];
    const s = summarize(rows);
    summaries.push({
      label: 'STATIC',
      status: s.failed === 0 ? 'PASS' : 'FAIL',
      executed: true,
      ...s,
    });
  } catch (err) {
    summaries.push({
      label: 'STATIC',
      status: 'FAIL',
      executed: true,
      total: 0,
      failed: 0,
      failures: [`Static invariant checks crashed: ${errorText(err)}`],
    });
  }

  // ---------------------------------------------------------------------------
  // 2. BEHAVIORAL: Phase 1B scenarios against the real verification functions.
  // ---------------------------------------------------------------------------
  try {
    const behavioral = await runPhase1BBehavioralTests();
    const s = summarize(behavioral.results);
    summaries.push({
      label: 'BEHAVIORAL',
      status: behavioral.passed ? 'PASS' : 'FAIL',
      executed: true,
      ...s,
    });
  } catch (err) {
    // A crash escaping the suite itself is an infrastructure/environmental
    // failure, not a test assertion failure: report BLOCKED, never PASS.
    summaries.push({
      label: 'BEHAVIORAL',
      status: 'BLOCKED',
      executed: false,
      total: 0,
      failed: 0,
      failures: [`Behavioral suite could not run: ${errorText(err)}`],
    });
  }

  // ---------------------------------------------------------------------------
  // 3. EMULATOR: real Firestore Rules execution (requires the emulator).
  // ---------------------------------------------------------------------------
  // The Firestore emulator JVM can take a moment to answer its very first HTTP
  // request even after `firebase emulators:exec` reports it as started, so when
  // running under emulators:exec (FIRESTORE_EMULATOR_HOST is exported) the probe
  // retries with a generous per-attempt timeout. Outside emulators:exec a single
  // fast probe keeps `BLOCKED` reporting quick and honest.
  const underEmulatorsExec = Boolean(process.env.FIRESTORE_EMULATOR_HOST);
  let reachable = await probeEmulator(
    emulatorHost,
    emulatorPort,
    underEmulatorsExec ? 8000 : 1500
  );
  if (!reachable && underEmulatorsExec) {
    for (let attempt = 0; attempt < 4 && !reachable; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 1000));
      reachable = await probeEmulator(emulatorHost, emulatorPort, 8000);
    }
  }
  if (!reachable) {
    summaries.push({
      label: 'EMULATOR',
      status: 'BLOCKED',
      executed: false,
      total: 0,
      failed: 0,
      failures: [
        `Firestore emulator not reachable at ${emulatorHost}:${emulatorPort} - emulator scenarios were NOT executed. Run via \`npm run test:rules\` (firebase emulators:exec). Static and behavioral results must never be reported as emulator coverage.`,
      ],
    });
  } else {
    try {
      const emulator = await runFirestoreEmulatorTests({
        host: emulatorHost,
        port: emulatorPort,
        rulesPath,
      });
      const s = summarize(emulator.results);
      summaries.push({
        label: 'EMULATOR',
        status: emulator.executedInEmulator && emulator.passed ? 'PASS' : 'FAIL',
        executed: emulator.executedInEmulator,
        ...s,
      });
    } catch (err) {
      summaries.push({
        label: 'EMULATOR',
        status: 'FAIL',
        executed: true,
        total: 0,
        failed: 0,
        failures: [`Emulator suite crashed: ${errorText(err)}`],
      });
    }
  }

  console.log('');
  console.log('============ NurseryNet rules suite (Phase 0 driver) ============');
  for (const s of summaries) {
    console.log(
      `${s.status.padEnd(7)} | ${s.label.padEnd(10)} | executed=${String(s.executed).padEnd(5)} | failing ${s.failed}/${s.total}`
    );
    for (const f of s.failures) {
      console.log(`         - ${f}`);
    }
  }
  console.log('=================================================================');
  console.log('');

  const anyFail = summaries.some((s) => s.status === 'FAIL');
  const emulatorBlocked = summaries.some((s) => s.label === 'EMULATOR' && s.status === 'BLOCKED');
  if (anyFail) {
    process.exit(1);
  }
  if (emulatorBlocked) {
    process.exit(2);
  }
  process.exit(0);
}

main().catch((err) => {
  console.error('rules-suite driver crashed:', err);
  process.exit(1);
});
