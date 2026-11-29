/**
 * NurseryNet Firestore Security Rules & Phase 1B Verification Test Suite (`/firestore.rules.test.ts`).
 *
 * Contains THREE explicitly separated verification mechanisms:
 *
 * 1. ACTUAL FIRESTORE EMULATOR TESTS (`runFirestoreEmulatorTests`):
 *    Uses `@firebase/rules-unit-testing` (`initializeTestEnvironment`, `assertFails`,
 *    `assertSucceeds`) against the Firebase Firestore Emulator (`127.0.0.1:8080` as
 *    configured in `firebase.json`) to execute Phase 1A and Phase 1B Firestore Rules scenarios:
 *      - Phase 1A #1–#7 (claims, ownership locks, domain forgery, audit logs, disputes)
 *      - Phase 1B Part A (subdomain email match `user@mail.school.co.za` vs `school.co.za`)
 *      - Phase 1B Part K #18: Client cannot create/read/modify verification_challenges
 *      - Phase 1B Part K #19: Client cannot create/read/modify verification_proofs or verification_rate_limits
 *      - Phase 1B Part K #20: Client cannot consume or reset a challenge
 *      - Phase 1B Part K #21: Non-admin client cannot create verified_ownerships
 *      - Phase 1B Part K #22: Trusted admin/server flow remains valid
 *    NOTE: Requires Java to run the Firebase Firestore Emulator. If Java is unavailable
 *    in the runtime container, `runFirestoreEmulatorTests` is NOT executed and must never
 *    be conflated with static source-code checks or Node behavioral tests.
 *
 * 2. STATIC SOURCE-CODE INVARIANT CHECKS (`verifyPhase1ARulesInvariants`, `verifyPhase1BRulesInvariants`):
 *    Inspects the text of `firestore.rules` directly in Node. These are static
 *    source-code checks and must NEVER be described as Firestore Emulator execution.
 *
 * 3. PHASE 1B BEHAVIORAL & PERSISTENCE TESTS (`runPhase1BBehavioralTests`):
 *    Executes all required Phase 1B Part A and Part K (#1–#17) behavioral scenarios
 *    against the real TypeScript verification & ownership approval functions in
 *    `src/lib/ownership-verification.ts` and `src/lib/server-verification-store.ts`,
 *    including multi-process restart survival, atomic transaction concurrency,
 *    replay protection, rate limiting, and fail-closed ownership locking.
 */

import * as childProcess from 'child_process';
import * as fs from 'fs';
import * as net from 'net';
import * as os from 'os';
import * as path from 'path';
import {
  assertFails,
  assertSucceeds,
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import { doc, getDoc, serverTimestamp, setDoc, updateDoc } from 'firebase/firestore';
import {
  doesEmailDomainMatchOfficialDomain,
  extractOfficialSchoolDomain,
  isFreeWebmailDomain,
  isOfficialEmailDomainMatch,
} from './src/lib/ownership-verification';
import {
  approveOwnershipClaimServer,
  createDurableFileVerificationAdapter,
  createOtpChallenge,
  getAuthoritativeVerificationEvidence,
  setOtpChallengeDeliveryMode,
  setVerificationPersistenceAdapterForTests,
  validateVerificationProof,
  verifyOtpChallenge,
  type PersistentOtpChallengeRecord,
  type PersistentOwnershipClaimDoc,
  type PersistentVerificationProofRecord,
  type PersistentVerifiedOwnershipDoc,
} from './src/lib/server-verification-store';

export interface AdversarialTestCase {
  id: number;
  name: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  path: string;
  actor: {
    uid: string | null;
    email?: string;
    email_verified?: boolean;
  };
  payload?: Record<string, unknown>;
  expected: 'PERMISSION_DENIED' | 'ALLOW';
  enforcedBy: string;
}

export const PHASE_1A_SECURITY_TESTS: AdversarialTestCase[] = [
  {
    id: 1,
    name: 'Phase 1A #1: Ordinary user cannot create an approved ownership claim',
    operation: 'create',
    path: '/ownership_claims/claim_otp_forged',
    actor: { uid: 'user_normal_1', email: 'parent@gmail.com', email_verified: true },
    payload: {
      claimId: 'claim_otp_forged',
      schoolSlug: 'little-ashford-preschool',
      schoolName: 'Little Ashford Preschool',
      claimantUid: 'user_normal_1',
      claimantName: 'Forged Claimant',
      claimantEmail: 'parent@gmail.com',
      claimantRole: 'Owner / Principal',
      verificationMethod: 'phone_otp',
      status: 'approved',
      maskedTargetPhone: '+27 •• ••• 1234',
      verificationProofHash: 'a'.repeat(64),
      createdAt: 'REQUEST_TIME',
      updatedAt: 'REQUEST_TIME',
    },
    expected: 'PERMISSION_DENIED',
    enforcedBy:
      'match /ownership_claims/{claimId} allow create requires incoming().status == "pending_review" for all verification methods',
  },
  {
    id: 2,
    name: 'Phase 1A #2: Ordinary user cannot create an ownership lock (verified_ownerships)',
    operation: 'create',
    path: '/verified_ownerships/little-ashford-preschool',
    actor: { uid: 'user_normal_1', email: 'parent@gmail.com', email_verified: true },
    payload: {
      schoolSlug: 'little-ashford-preschool',
      schoolName: 'Little Ashford Preschool',
      ownerUid: 'user_normal_1',
      ownerDisplayName: 'Forged Owner',
      ownerRole: 'Owner / Principal',
      verificationMethod: 'phone_otp',
      sourceClaimId: 'claim_otp_forged',
      verificationProofHash: 'a'.repeat(64),
      lockStatus: 'locked',
      verifiedAt: 'REQUEST_TIME',
      updatedAt: 'REQUEST_TIME',
    },
    expected: 'PERMISSION_DENIED',
    enforcedBy:
      'match /verified_ownerships/{schoolSlug} allow create strictly requires isAdmin()',
  },
  {
    id: 3,
    name: 'Phase 1A #3: Custom-domain user cannot forge domain verification',
    operation: 'create',
    path: '/verified_ownerships/little-ashford-preschool',
    actor: {
      uid: 'custom_domain_attacker',
      email: 'info@attacker-custom-domain.co.za',
      email_verified: true,
    },
    payload: {
      schoolSlug: 'little-ashford-preschool',
      schoolName: 'Little Ashford Preschool',
      ownerUid: 'custom_domain_attacker',
      ownerDisplayName: 'Domain Forger',
      ownerRole: 'Owner / Principal',
      verificationMethod: 'domain_match',
      verifiedDomain: 'attacker-custom-domain.co.za',
      sourceClaimId: 'claim_domain_forged',
      verificationProofHash: 'b'.repeat(64),
      lockStatus: 'locked',
      verifiedAt: 'REQUEST_TIME',
      updatedAt: 'REQUEST_TIME',
    },
    expected: 'PERMISSION_DENIED',
    enforcedBy:
      'match /verified_ownerships/{schoolSlug} allow create strictly requires isAdmin() and match /ownership_claims/{claimId} enforces claimantEmail == request.auth.token.email and authEmailMatchesDomain(verifiedDomain)',
  },
  {
    id: 4,
    name: 'Phase 1A #4: Ordinary user cannot create administrative audit events',
    operation: 'create',
    path: '/verification_audit_logs/log_admin_forged',
    actor: { uid: 'user_normal_1', email: 'parent@gmail.com', email_verified: true },
    payload: {
      logId: 'log_admin_forged',
      schoolSlug: 'little-ashford-preschool',
      schoolName: 'Little Ashford Preschool',
      action: 'claim_approved',
      actorUid: 'user_normal_1',
      actorName: 'Normal User',
      details: 'Attempted to forge administrative claim_approved audit entry.',
      createdAt: 'REQUEST_TIME',
    },
    expected: 'PERMISSION_DENIED',
    enforcedBy:
      'match /verification_audit_logs/{logId} allow create requires (isAdmin() || incoming().action in ["claim_submitted", "dispute_opened"])',
  },
  {
    id: 5,
    name: 'Phase 1A #5: Ordinary user can submit a legitimate pending claim',
    operation: 'create',
    path: '/ownership_claims/claim_pending_legit',
    actor: { uid: 'user_legit_1', email: 'principal@gmail.com', email_verified: true },
    payload: {
      claimId: 'claim_pending_legit',
      schoolSlug: 'unclaimed-preschool-kzn',
      schoolName: 'Unclaimed Preschool KZN',
      claimantUid: 'user_legit_1',
      claimantName: 'Sindi Khumalo',
      claimantEmail: 'principal@gmail.com',
      claimantRole: 'Owner / Principal',
      verificationMethod: 'admin_document_review',
      status: 'pending_review',
      dsdNumber: 'KZN-ECD-2024-0412',
      proofNotes: 'Official DSD partial care certificate on file.',
      createdAt: 'REQUEST_TIME',
      updatedAt: 'REQUEST_TIME',
    },
    expected: 'ALLOW',
    enforcedBy:
      'match /ownership_claims/{claimId} allow create permits verified user with status == "pending_review" and claimantEmail == auth.token.email when schoolSlug is not locked',
  },
  {
    id: 6,
    name: 'Phase 1A #6: Trusted administrator can approve a claim and create an ownership lock',
    operation: 'create',
    path: '/verified_ownerships/unclaimed-preschool-kzn',
    actor: {
      uid: 'admin_uid_1',
      email: 'greg.zeeman@gmail.com',
      email_verified: true,
    },
    payload: {
      schoolSlug: 'unclaimed-preschool-kzn',
      schoolName: 'Unclaimed Preschool KZN',
      ownerUid: 'user_legit_1',
      ownerDisplayName: 'Sindi Khumalo',
      ownerRole: 'Owner / Principal',
      verificationMethod: 'admin_document_review',
      sourceClaimId: 'claim_pending_legit',
      lockStatus: 'locked',
      verifiedAt: 'REQUEST_TIME',
      updatedAt: 'REQUEST_TIME',
    },
    expected: 'ALLOW',
    enforcedBy:
      'isAdmin() permits verified administrator to update ownership_claims to approved, create verified_ownerships/{schoolSlug}, and log claim_approved',
  },
  {
    id: 7,
    name: 'Phase 1A #7: Dispute functionality remains operational',
    operation: 'create',
    path: '/ownership_disputes/dispute_legit_1',
    actor: {
      uid: 'challenger_uid_2',
      email: 'realprincipal@school.co.za',
      email_verified: true,
    },
    payload: {
      disputeId: 'dispute_legit_1',
      schoolSlug: 'unclaimed-preschool-kzn',
      schoolName: 'Unclaimed Preschool KZN',
      currentOwnerUid: 'user_legit_1',
      challengerUid: 'challenger_uid_2',
      challengerName: 'Real Principal',
      challengerEmail: 'realprincipal@school.co.za',
      challengerPhone: '+27 82 555 0199',
      challengerRole: 'Owner / Principal',
      reason: 'I hold the original DSD partial care registration certificate for this centre.',
      registrationRef: 'KZN-ECD-2024-0412',
      status: 'open',
      createdAt: 'REQUEST_TIME',
      updatedAt: 'REQUEST_TIME',
    },
    expected: 'ALLOW',
    enforcedBy:
      'match /ownership_disputes/{disputeId} allow create permits verified challenger when verified_ownerships/{schoolSlug} exists and currentOwnerUid matches',
  },
];

export interface EmulatorScenarioResult {
  id: number | string;
  name: string;
  passed: boolean;
  error?: string;
}

/**
 * Checks if the Firebase Firestore Emulator is actually running at `host:port`
 * by requesting its root endpoint (which returns "Ok" from the Firestore Emulator,
 * distinguishing it from nginx or other web servers on port 8080).
 */
export async function isFirestoreEmulatorReachable(
  host = '127.0.0.1',
  port = 8080,
  timeoutMs = 1500
): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = new net.Socket();
    let settled = false;
    let rawResponse = '';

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
      rawResponse += chunk.toString('utf8');
    });
    socket.once('end', () => {
      const isEmulator =
        rawResponse.includes('200 OK') &&
        !rawResponse.toLowerCase().includes('server: nginx') &&
        rawResponse.trim().endsWith('Ok');
      finish(isEmulator);
    });
    socket.once('timeout', () => finish(false));
    socket.once('error', () => finish(false));
    socket.connect(port, host);
  });
}

/**
 * ACTUAL FIRESTORE EMULATOR TEST SUITE (`@firebase/rules-unit-testing`).
 *
 * Requires the Firebase Firestore Emulator to be running on `host:port`
 * (default `127.0.0.1:8080`, configured in `firebase.json`).
 *
 * Executes Phase 1A (#1–#7), Phase 1B Part A (subdomain email match),
 * and Phase 1B Part K (#18–#22) against the real Rules engine.
 */
export async function runFirestoreEmulatorTests(options?: {
  host?: string;
  port?: number;
  rulesPath?: string;
}): Promise<{
  executedInEmulator: boolean;
  passed: boolean;
  results: EmulatorScenarioResult[];
}> {
  const host = options?.host || '127.0.0.1';
  const port = options?.port || 8080;
  const rulesPath = options?.rulesPath || path.resolve(process.cwd(), 'firestore.rules');
  const rules = fs.readFileSync(rulesPath, 'utf8');

  let testEnv: RulesTestEnvironment | null = null;
  const results: EmulatorScenarioResult[] = [];

  try {
    testEnv = await initializeTestEnvironment({
      projectId: 'demo-nurserynet-phase1b',
      firestore: {
        host,
        port,
        rules,
      },
    });

    await testEnv.clearFirestore();

    const ordinaryUserCtx = testEnv.authenticatedContext('user_normal_1', {
      email: 'parent@gmail.com',
      email_verified: true,
    });
    const ordinaryDb = ordinaryUserCtx.firestore();

    const customDomainAttackerCtx = testEnv.authenticatedContext('custom_domain_attacker', {
      email: 'info@attacker-custom-domain.co.za',
      email_verified: true,
    });
    const attackerDb = customDomainAttackerCtx.firestore();

    const subdomainClaimantCtx = testEnv.authenticatedContext('user_subdomain_1', {
      email: 'user@mail.school.co.za',
      email_verified: true,
    });
    const subdomainClaimantDb = subdomainClaimantCtx.firestore();

    const legitClaimantCtx = testEnv.authenticatedContext('user_legit_1', {
      email: 'principal@gmail.com',
      email_verified: true,
    });
    const legitClaimantDb = legitClaimantCtx.firestore();

    const trustedAdminCtx = testEnv.authenticatedContext('admin_uid_1', {
      email: 'greg.zeeman@gmail.com',
      email_verified: true,
    });
    const adminDb = trustedAdminCtx.firestore();

    const challengerCtx = testEnv.authenticatedContext('challenger_uid_2', {
      email: 'realprincipal@school.co.za',
      email_verified: true,
    });
    const challengerDb = challengerCtx.firestore();

    // -------------------------------------------------------------------------
    // Phase 1A #1: Ordinary user cannot create an approved ownership claim
    // -------------------------------------------------------------------------
    try {
      await assertFails(
        setDoc(doc(ordinaryDb, 'ownership_claims', 'claim_otp_forged'), {
          claimId: 'claim_otp_forged',
          schoolSlug: 'little-ashford-preschool',
          schoolName: 'Little Ashford Preschool',
          claimantUid: 'user_normal_1',
          claimantName: 'Forged Claimant',
          claimantEmail: 'parent@gmail.com',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'phone_otp',
          status: 'approved',
          maskedTargetPhone: '+27 •• ••• 1234',
          verificationProofHash: 'a'.repeat(64),
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      results.push({
        id: 1,
        name: 'Phase 1A #1: Ordinary user cannot create an approved ownership claim',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 1,
        name: 'Phase 1A #1: Ordinary user cannot create an approved ownership claim',
        passed: false,
        error: err?.message || String(err),
      });
    }

    // -------------------------------------------------------------------------
    // Phase 1A #2 / Phase 1B #21: Non-admin client cannot create verified_ownerships
    // -------------------------------------------------------------------------
    try {
      await assertFails(
        setDoc(doc(ordinaryDb, 'verified_ownerships', 'little-ashford-preschool'), {
          schoolSlug: 'little-ashford-preschool',
          schoolName: 'Little Ashford Preschool',
          ownerUid: 'user_normal_1',
          ownerDisplayName: 'Forged Owner',
          ownerRole: 'Owner / Principal',
          verificationMethod: 'phone_otp',
          sourceClaimId: 'claim_otp_forged',
          verificationProofHash: 'a'.repeat(64),
          lockStatus: 'locked',
          verifiedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );
      results.push({
        id: 21,
        name: 'Phase 1B #21: Non-admin client cannot create verified_ownerships',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 21,
        name: 'Phase 1B #21: Non-admin client cannot create verified_ownerships',
        passed: false,
        error: err?.message || String(err),
      });
    }

    // -------------------------------------------------------------------------
    // Phase 1A #3: Custom-domain user cannot forge domain verification
    // -------------------------------------------------------------------------
    try {
      await assertFails(
        setDoc(doc(attackerDb, 'verified_ownerships', 'little-ashford-preschool'), {
          schoolSlug: 'little-ashford-preschool',
          schoolName: 'Little Ashford Preschool',
          ownerUid: 'custom_domain_attacker',
          ownerDisplayName: 'Domain Forger',
          ownerRole: 'Owner / Principal',
          verificationMethod: 'domain_match',
          verifiedDomain: 'attacker-custom-domain.co.za',
          sourceClaimId: 'claim_domain_forged',
          verificationProofHash: 'b'.repeat(64),
          lockStatus: 'locked',
          verifiedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      await assertFails(
        setDoc(doc(attackerDb, 'ownership_claims', 'claim_domain_spoofed'), {
          claimId: 'claim_domain_spoofed',
          schoolSlug: 'little-ashford-preschool',
          schoolName: 'Little Ashford Preschool',
          claimantUid: 'custom_domain_attacker',
          claimantName: 'Domain Forger',
          claimantEmail: 'principal@littleashford.co.za',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'domain_match',
          verifiedDomain: 'littleashford.co.za',
          status: 'pending_review',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      results.push({
        id: 3,
        name: 'Phase 1A #3: Custom-domain user cannot forge domain verification',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 3,
        name: 'Phase 1A #3: Custom-domain user cannot forge domain verification',
        passed: false,
        error: err?.message || String(err),
      });
    }

    // -------------------------------------------------------------------------
    // Phase 1B Part A: Legitimate subdomain email (`user@mail.school.co.za`) is accepted
    // for authoritative domain `school.co.za`, while lookalike `fakeschool.co.za` is rejected
    // -------------------------------------------------------------------------
    try {
      await assertSucceeds(
        setDoc(doc(subdomainClaimantDb, 'ownership_claims', 'claim_subdomain_legit'), {
          claimId: 'claim_subdomain_legit',
          schoolSlug: 'subdomain-school-gp',
          schoolName: 'Subdomain School GP',
          claimantUid: 'user_subdomain_1',
          claimantName: 'Subdomain Principal',
          claimantEmail: 'user@mail.school.co.za',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'domain_match',
          verifiedDomain: 'school.co.za',
          status: 'pending_review',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      // Lookalike non-dot suffix (`user@mail.school.co.za` claiming `lschool.co.za`) must fail
      await assertFails(
        setDoc(doc(subdomainClaimantDb, 'ownership_claims', 'claim_subdomain_lookalike'), {
          claimId: 'claim_subdomain_lookalike',
          schoolSlug: 'lookalike-school-gp',
          schoolName: 'Lookalike School GP',
          claimantUid: 'user_subdomain_1',
          claimantName: 'Subdomain Principal',
          claimantEmail: 'user@mail.school.co.za',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'domain_match',
          verifiedDomain: 'lschool.co.za',
          status: 'pending_review',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      results.push({
        id: 'PartA',
        name: 'Phase 1B Part A: Subdomain email user@mail.school.co.za matches authoritative school.co.za in Firestore rules',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 'PartA',
        name: 'Phase 1B Part A: Subdomain email user@mail.school.co.za matches authoritative school.co.za in Firestore rules',
        passed: false,
        error: err?.message || String(err),
      });
    }

    // -------------------------------------------------------------------------
    // Phase 1B #18 & #20: Client cannot create, read, modify, consume, or reset verification_challenges
    // -------------------------------------------------------------------------
    try {
      await assertFails(
        setDoc(doc(ordinaryDb, 'verification_challenges', 'chk_forged_1'), {
          challengeId: 'chk_forged_1',
          uid: 'user_normal_1',
          schoolSlug: 'little-ashford-preschool',
          consumed: false,
          attemptCount: 0,
        })
      );
      await assertFails(getDoc(doc(ordinaryDb, 'verification_challenges', 'chk_forged_1')));
      await assertFails(getDoc(doc(adminDb, 'verification_challenges', 'chk_forged_1')));
      await assertFails(
        updateDoc(doc(ordinaryDb, 'verification_challenges', 'chk_forged_1'), {
          consumed: false,
          attemptCount: 0,
        })
      );

      results.push({
        id: 18,
        name: 'Phase 1B #18 & #20: Client cannot create, read, modify, consume, or reset verification_challenges',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 18,
        name: 'Phase 1B #18 & #20: Client cannot create, read, modify, consume, or reset verification_challenges',
        passed: false,
        error: err?.message || String(err),
      });
    }

    // -------------------------------------------------------------------------
    // Phase 1B #19: Client cannot create, read, or modify verification_proofs or verification_rate_limits
    // -------------------------------------------------------------------------
    try {
      await assertFails(
        setDoc(doc(ordinaryDb, 'verification_proofs', 'vprf_forged_1'), {
          proofId: 'vprf_forged_1',
          uid: 'user_normal_1',
          schoolSlug: 'little-ashford-preschool',
          consumed: false,
        })
      );
      await assertFails(getDoc(doc(ordinaryDb, 'verification_proofs', 'vprf_forged_1')));
      await assertFails(getDoc(doc(adminDb, 'verification_proofs', 'vprf_forged_1')));
      await assertFails(
        setDoc(doc(ordinaryDb, 'verification_rate_limits', 'rl_forged_1'), {
          key: 'rl_forged_1',
          lockedUntilMs: 0,
        })
      );

      results.push({
        id: 19,
        name: 'Phase 1B #19: Client cannot create, read, or modify verification_proofs or verification_rate_limits',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 19,
        name: 'Phase 1B #19: Client cannot create, read, or modify verification_proofs or verification_rate_limits',
        passed: false,
        error: err?.message || String(err),
      });
    }

    // -------------------------------------------------------------------------
    // Phase 1A #4: Ordinary user cannot create administrative audit events
    // -------------------------------------------------------------------------
    try {
      await assertFails(
        setDoc(doc(ordinaryDb, 'verification_audit_logs', 'log_admin_forged'), {
          logId: 'log_admin_forged',
          schoolSlug: 'little-ashford-preschool',
          schoolName: 'Little Ashford Preschool',
          action: 'claim_approved',
          actorUid: 'user_normal_1',
          actorName: 'Normal User',
          details: 'Attempted to forge administrative claim_approved audit entry.',
          createdAt: serverTimestamp(),
        })
      );
      results.push({
        id: 4,
        name: 'Phase 1A #4: Ordinary user cannot create administrative audit events',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 4,
        name: 'Phase 1A #4: Ordinary user cannot create administrative audit events',
        passed: false,
        error: err?.message || String(err),
      });
    }

    // -------------------------------------------------------------------------
    // Phase 1A #5: Ordinary user can submit a legitimate pending claim
    // -------------------------------------------------------------------------
    try {
      await assertSucceeds(
        setDoc(doc(legitClaimantDb, 'ownership_claims', 'claim_pending_legit'), {
          claimId: 'claim_pending_legit',
          schoolSlug: 'unclaimed-preschool-kzn',
          schoolName: 'Unclaimed Preschool KZN',
          claimantUid: 'user_legit_1',
          claimantName: 'Sindi Khumalo',
          claimantEmail: 'principal@gmail.com',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'admin_document_review',
          status: 'pending_review',
          dsdNumber: 'KZN-ECD-2024-0412',
          proofNotes: 'Official DSD partial care certificate on file.',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      await assertFails(
        updateDoc(doc(legitClaimantDb, 'ownership_claims', 'claim_pending_legit'), {
          status: 'approved',
          updatedAt: serverTimestamp(),
        })
      );

      results.push({
        id: 5,
        name: 'Phase 1A #5: Ordinary user can submit a legitimate pending claim (and cannot self-approve it)',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 5,
        name: 'Phase 1A #5: Ordinary user can submit a legitimate pending claim (and cannot self-approve it)',
        passed: false,
        error: err?.message || String(err),
      });
    }

    // -------------------------------------------------------------------------
    // Test fixture seed (authorized by lead, Phase 0 adjudication): the
    // trusted-admin registry entry for the #22 actor.
    //
    // isAdmin() in firestore.rules authorizes this actor via the admins
    // registry path
    //   exists(/databases/$(database)/documents/admins/$(request.auth.uid))
    // because the test administrator's email (greg.zeeman@gmail.com) is
    // intentionally NOT on the hardcoded admin-email allowlist. The suite
    // previously never seeded this document, so #22 failed with
    // PERMISSION_DENIED at its first isAdmin()-gated operation and #7
    // cascaded (the verified_ownerships lock is created inside #22).
    //
    // Seed shape mirrors the production admin record defined by the rules'
    // isValidAdminRecord(): {uid, email, grantedAt}. No permissions are
    // broadened and firestore.rules is not modified.
    //
    // NOTE: /verified_ownerships/unclaimed-preschool-kzn is deliberately NOT
    // seeded here. #7 must exercise the real sequence: admin approval ->
    // ownership lock creation (inside #22) -> legitimate dispute.
    // -------------------------------------------------------------------------
    await testEnv.withSecurityRulesDisabled(async (ctx) => {
      await setDoc(doc(ctx.firestore(), 'admins', 'admin_uid_1'), {
        uid: 'admin_uid_1',
        email: 'greg.zeeman@gmail.com',
        grantedAt: serverTimestamp(),
      });
    });

    // -------------------------------------------------------------------------
    // Phase 1A #6 / Phase 1B #22: Trusted administrator/server flow remains valid
    // -------------------------------------------------------------------------
    try {
      await assertSucceeds(
        updateDoc(doc(adminDb, 'ownership_claims', 'claim_pending_legit'), {
          status: 'approved',
          reviewNotes: 'Verified DSD certificate KZN-ECD-2024-0412 and callback confirmed.',
          reviewedBy: 'greg.zeeman@gmail.com',
          updatedAt: serverTimestamp(),
        })
      );

      await assertSucceeds(
        setDoc(doc(adminDb, 'verified_ownerships', 'unclaimed-preschool-kzn'), {
          schoolSlug: 'unclaimed-preschool-kzn',
          schoolName: 'Unclaimed Preschool KZN',
          ownerUid: 'user_legit_1',
          ownerDisplayName: 'Sindi Khumalo',
          ownerRole: 'Owner / Principal',
          verificationMethod: 'admin_document_review',
          sourceClaimId: 'claim_pending_legit',
          lockStatus: 'locked',
          verifiedAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      await assertSucceeds(
        setDoc(doc(adminDb, 'verification_audit_logs', 'log_admin_approved_1'), {
          logId: 'log_admin_approved_1',
          schoolSlug: 'unclaimed-preschool-kzn',
          schoolName: 'Unclaimed Preschool KZN',
          action: 'claim_approved',
          actorUid: 'admin_uid_1',
          actorName: 'greg.zeeman@gmail.com',
          details: 'Approved claim_pending_legit and locked unclaimed-preschool-kzn.',
          createdAt: serverTimestamp(),
        })
      );

      results.push({
        id: 22,
        name: 'Phase 1B #22: Trusted admin/server flow remains valid',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 22,
        name: 'Phase 1B #22: Trusted admin/server flow remains valid',
        passed: false,
        error: err?.message || String(err),
      });
    }

    // -------------------------------------------------------------------------
    // Phase 1A #7: Dispute functionality remains operational
    // -------------------------------------------------------------------------
    try {
      await assertSucceeds(
        setDoc(doc(challengerDb, 'ownership_disputes', 'dispute_legit_1'), {
          disputeId: 'dispute_legit_1',
          schoolSlug: 'unclaimed-preschool-kzn',
          schoolName: 'Unclaimed Preschool KZN',
          currentOwnerUid: 'user_legit_1',
          challengerUid: 'challenger_uid_2',
          challengerName: 'Real Principal',
          challengerEmail: 'realprincipal@school.co.za',
          challengerPhone: '+27 82 555 0199',
          challengerRole: 'Owner / Principal',
          reason: 'I hold the original DSD partial care registration certificate for this centre.',
          registrationRef: 'KZN-ECD-2024-0412',
          status: 'open',
          createdAt: serverTimestamp(),
          updatedAt: serverTimestamp(),
        })
      );

      await assertSucceeds(
        setDoc(doc(challengerDb, 'verification_audit_logs', 'log_dispute_1'), {
          logId: 'log_dispute_1',
          schoolSlug: 'unclaimed-preschool-kzn',
          schoolName: 'Unclaimed Preschool KZN',
          action: 'dispute_opened',
          actorUid: 'challenger_uid_2',
          actorName: 'Real Principal',
          details: 'Opened ownership challenge dispute_legit_1.',
          createdAt: serverTimestamp(),
        })
      );

      results.push({
        id: 7,
        name: 'Phase 1A #7: Dispute functionality remains operational',
        passed: true,
      });
    } catch (err: any) {
      results.push({
        id: 7,
        name: 'Phase 1A #7: Dispute functionality remains operational',
        passed: false,
        error: err?.message || String(err),
      });
    }

    return {
      executedInEmulator: true,
      passed: results.length > 0 && results.every((r) => r.passed),
      results,
    };
  } finally {
    if (testEnv) {
      await testEnv.cleanup();
    }
  }
}

/**
 * STATIC SOURCE-CODE INVARIANT CHECKS FOR PHASE 1A & PHASE 1B (NOT EMULATOR TESTS).
 *
 * Verifies the structural & semantic invariants of `/firestore.rules` text in Node.
 * Must NEVER be reported as Firestore Emulator test execution.
 */
export function verifyPhase1ARulesInvariants(rulesSource: string): {
  mode: 'static_source_code_check';
  passed: boolean;
  checks: { id: number; description: string; passed: boolean }[];
} {
  const extractBlock = (source: string, header: string, nextHeader?: string): string => {
    const start = source.indexOf(header);
    if (start === -1) return '';
    if (!nextHeader) return source.slice(start);
    const end = source.indexOf(nextHeader, start);
    return end === -1 ? source.slice(start) : source.slice(start, end);
  };

  const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();

  const verifiedOwnershipsBlock = extractBlock(
    rulesSource,
    'match /verified_ownerships/{schoolSlug}',
    'match /ownership_claims/{claimId}'
  );
  const ownershipClaimsBlock = extractBlock(
    rulesSource,
    'match /ownership_claims/{claimId}',
    'match /ownership_disputes/{disputeId}'
  );
  const ownershipDisputesBlock = extractBlock(
    rulesSource,
    'match /ownership_disputes/{disputeId}',
    'match /verification_audit_logs/{logId}'
  );
  const auditLogsBlock = extractBlock(
    rulesSource,
    'match /verification_audit_logs/{logId}',
    'match /verification_challenges/{challengeId}'
  );

  const createVerifiedOwnershipBlock = normalize(
    extractBlock(verifiedOwnershipsBlock, 'allow create:', 'allow update:')
  );
  const createOwnershipClaimBlock = normalize(
    extractBlock(ownershipClaimsBlock, 'allow create:', 'allow update:')
  );
  const updateOwnershipClaimBlock = normalize(
    extractBlock(ownershipClaimsBlock, 'allow update:', 'allow delete:')
  );
  const createAuditLogBlock = normalize(
    extractBlock(auditLogsBlock, 'allow create:', 'allow update:')
  );
  const normalizedAuditLogsBlock = normalize(auditLogsBlock);

  const checks = [
    {
      id: 1,
      description:
        '[STATIC CHECK 1] Normal authenticated user cannot create an approved claim (ownership_claims allow create mandates incoming().status == "pending_review" and forbids reviewedBy/reviewNotes)',
      passed:
        createOwnershipClaimBlock.includes("incoming().status == 'pending_review'") &&
        !createOwnershipClaimBlock.includes("incoming().status == 'approved'") &&
        createOwnershipClaimBlock.includes("!('reviewedBy' in incoming())") &&
        createOwnershipClaimBlock.includes("!('reviewNotes' in incoming())") &&
        updateOwnershipClaimBlock.includes('isAdmin()'),
    },
    {
      id: 2,
      description:
        '[STATIC CHECK 2] Normal authenticated user cannot create a verified_ownerships document (verified_ownerships allow create strictly requires isAdmin())',
      passed:
        createVerifiedOwnershipBlock.includes('isVerifiedUser()') &&
        createVerifiedOwnershipBlock.includes('&& isAdmin();') &&
        !createVerifiedOwnershipBlock.includes("verificationMethod == 'phone_otp'") &&
        !rulesSource.includes('function isValidProofHash'),
    },
    {
      id: 3,
      description:
        '[STATIC CHECK 3] Custom-domain user cannot forge domain_match ownership or spoof claimantEmail (verified_ownerships create has no domain_match bypass; ownership_claims create enforces claimantEmail.lower() == request.auth.token.email.lower() and authEmailMatchesDomain(verifiedDomain))',
      passed:
        !createVerifiedOwnershipBlock.includes("verificationMethod == 'domain_match'") &&
        createOwnershipClaimBlock.includes(
          '!exists(/databases/$(database)/documents/verified_ownerships/$(incoming().schoolSlug))'
        ) &&
        createOwnershipClaimBlock.includes(
          'incoming().claimantEmail.lower() == request.auth.token.email.lower()'
        ) &&
        createOwnershipClaimBlock.includes('authEmailMatchesDomain(incoming().verifiedDomain)') &&
        createOwnershipClaimBlock.includes("incoming().status == 'pending_review'"),
    },
    {
      id: 4,
      description:
        '[STATIC CHECK 4] Normal authenticated user cannot create administrative audit events (verification_audit_logs allow create restricts non-admins to claim_submitted and dispute_opened)',
      passed:
        createAuditLogBlock.includes(
          "( isAdmin() || incoming().action in ['claim_submitted', 'dispute_opened'] )"
        ) &&
        normalizedAuditLogsBlock.includes('allow update: if false;') &&
        normalizedAuditLogsBlock.includes('allow delete: if false;'),
    },
    {
      id: 5,
      description:
        '[STATIC CHECK 5] Normal authenticated user can submit a pending ownership claim across admin_document_review, phone_otp, and domain_match',
      passed:
        createOwnershipClaimBlock.includes("incoming().verificationMethod == 'admin_document_review'") &&
        createOwnershipClaimBlock.includes("incoming().verificationMethod == 'phone_otp'") &&
        createOwnershipClaimBlock.includes("incoming().verificationMethod == 'domain_match'") &&
        createOwnershipClaimBlock.includes("incoming().status == 'pending_review'"),
    },
    {
      id: 6,
      description:
        '[STATIC CHECK 6] Legitimate administrator (isAdmin()) can approve a pending claim, create verified_ownerships, and write administrative audit logs',
      passed:
        rulesSource.includes('request.auth.token.email_verified == true') &&
        createVerifiedOwnershipBlock.includes('&& isAdmin();') &&
        updateOwnershipClaimBlock.includes('&& isAdmin() &&') &&
        createAuditLogBlock.includes('isAdmin()'),
    },
    {
      id: 7,
      description:
        '[STATIC CHECK 7] Existing dispute functionality remains permitted when verified_ownerships/{schoolSlug} exists and challenger != currentOwnerUid',
      passed:
        ownershipDisputesBlock.includes(
          'exists(/databases/$(database)/documents/verified_ownerships/$(incoming().schoolSlug))'
        ) &&
        ownershipDisputesBlock.includes('incoming().challengerUid == request.auth.uid') &&
        ownershipDisputesBlock.includes(
          'incoming().challengerEmail.lower() == request.auth.token.email.lower()'
        ) &&
        ownershipDisputesBlock.includes('incoming().challengerUid != incoming().currentOwnerUid') &&
        ownershipDisputesBlock.includes("incoming().status == 'open'"),
    },
  ];

  return {
    mode: 'static_source_code_check',
    passed: checks.every((c) => c.passed),
    checks,
  };
}

export function verifyPhase1BRulesInvariants(rulesSource: string): {
  mode: 'static_source_code_check';
  passed: boolean;
  checks: { id: number; description: string; passed: boolean }[];
} {
  const normalize = (s: string) => s.replace(/\s+/g, ' ').trim();
  const norm = normalize(rulesSource);

  const checks = [
    {
      id: 18,
      description:
        '[STATIC CHECK 18 & 20] Client cannot create, read, modify, consume, or reset verification_challenges (match /verification_challenges/{challengeId} enforces allow read, write: if false;)',
      passed: norm.includes(
        'match /verification_challenges/{challengeId} { allow read, write: if false; }'
      ),
    },
    {
      id: 19,
      description:
        '[STATIC CHECK 19] Client cannot create, read, or modify verification_proofs or verification_rate_limits (both enforce allow read, write: if false;)',
      passed:
        norm.includes('match /verification_proofs/{proofId} { allow read, write: if false; }') &&
        norm.includes('match /verification_rate_limits/{rateKey} { allow read, write: if false; }'),
    },
    {
      id: 21,
      description:
        '[STATIC CHECK 21] Part A domain subdomain matching in firestore.rules matches exact domain or dot-delimited subdomain while blocking webmail subdomains',
      passed:
        norm.includes('function emailDomainMatchesOfficialDomain(emailDomain, officialDomain)') &&
        norm.includes(
          "emailDomain[emailDomain.size() - officialDomain.size() - 1 : emailDomain.size()] == '.' + officialDomain"
        ) &&
        norm.includes('isNonWebmailDomain(emailDomain)') &&
        norm.includes('isNonWebmailDomain(officialDomain)'),
    },
  ];

  return {
    mode: 'static_source_code_check',
    passed: checks.every((c) => c.passed),
    checks,
  };
}

export interface BehavioralTestResult {
  id: string;
  name: string;
  passed: boolean;
  error?: string;
}

/**
 * Executes all Phase 1B Part A and Part K (#1–#17) behavioral tests in Node
 * against the real verification & approval logic.
 */
export async function runPhase1BBehavioralTests(): Promise<{
  passed: boolean;
  results: BehavioralTestResult[];
}> {
  const results: BehavioralTestResult[] = [];
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'nurserynet-phase1b-test-'));
  const storeFilePath = path.join(tmpDir, 'durable-store.json');

  const record = async (id: string, name: string, fn: () => Promise<void> | void) => {
    try {
      await fn();
      results.push({ id, name, passed: true });
    } catch (err: any) {
      results.push({ id, name, passed: false, error: err?.message || String(err) });
    }
  };

  try {
    const adapter = createDurableFileVerificationAdapter(storeFilePath);
    setVerificationPersistenceAdapterForTests(adapter);

    const seedClaim = async (claim: PersistentOwnershipClaimDoc) => {
      await adapter.runTransaction(async (tx) => {
        await tx.setDoc('ownership_claims', claim.claimId, claim);
      });
    };

    // -------------------------------------------------------------------------
    // PART A: Domain Consistency Tests (Exact, Subdomain, Lookalike, Webmail, Redefinition)
    // -------------------------------------------------------------------------
    await record(
      'Part A.1',
      'Part A: Exact domain match (user@school.co.za for https://www.school.co.za) succeeds',
      () => {
        const res = isOfficialEmailDomainMatch(
          'user@school.co.za',
          'https://www.school.co.za',
          'school.co.za'
        );
        if (!res.matched || res.officialDomain !== 'school.co.za') {
          throw new Error(`Expected exact domain match to succeed, got ${JSON.stringify(res)}`);
        }
      }
    );

    await record(
      'Part A.2',
      'Part A: Valid subdomain match (user@mail.school.co.za for https://school.co.za) succeeds consistently',
      () => {
        const res = isOfficialEmailDomainMatch(
          'user@mail.school.co.za',
          'https://school.co.za',
          'school.co.za'
        );
        if (
          !res.matched ||
          res.officialDomain !== 'school.co.za' ||
          res.emailDomain !== 'mail.school.co.za'
        ) {
          throw new Error(`Expected subdomain match to succeed, got ${JSON.stringify(res)}`);
        }
      }
    );

    await record(
      'Part A.3',
      'Part A: Arbitrary domain or lookalike suffix (user@fakeschool.co.za or user@not-school.co.za) is rejected',
      () => {
        const lookalike = isOfficialEmailDomainMatch(
          'user@fakeschool.co.za',
          'https://school.co.za'
        );
        const unrelated = isOfficialEmailDomainMatch(
          'user@otherdomain.co.za',
          'https://school.co.za'
        );
        if (lookalike.matched || unrelated.matched) {
          throw new Error('Lookalike or arbitrary domain must not match');
        }
      }
    );

    await record(
      'Part A.4',
      'Part A: Webmail domains and webmail subdomains (gmail.com, mail.gmail.com) are rejected',
      () => {
        if (!isFreeWebmailDomain('gmail.com') || !isFreeWebmailDomain('mail.gmail.com')) {
          throw new Error('isFreeWebmailDomain must reject both webmail and webmail subdomains');
        }
        const webmailRes = isOfficialEmailDomainMatch(
          'user@mail.gmail.com',
          'https://gmail.com'
        );
        if (webmailRes.matched || doesEmailDomainMatchOfficialDomain('mail.gmail.com', 'gmail.com')) {
          throw new Error('Webmail domain or subdomain must never match as an official school domain');
        }
      }
    );

    await record(
      'Part A.5',
      'Part A: Claimant cannot redefine the school authoritative domain via claimedDomain',
      () => {
        const res = isOfficialEmailDomainMatch(
          'attacker@attacker.co.za',
          'https://school.co.za',
          'attacker.co.za'
        );
        if (res.matched) {
          throw new Error('Claimant must not be allowed to redefine authoritative domain');
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #1: Valid OTP succeeds
    // -------------------------------------------------------------------------
    let validProofId = '';
    let validChallengeId = '';
    await record('K.1', 'Part K #1: Valid OTP succeeds and issues persistent server proof', async () => {
      const created = await createOtpChallenge({
        uid: 'uid_owner_1',
        schoolSlug: 'little-ashford-preschool',
        targetMasked: '+27 •• ••• 4521',
        targetRaw: '+27115554521',
      });
      if (!created.ok) throw new Error(created.error);
      validChallengeId = created.challengeId;

      const verified = await verifyOtpChallenge({
        challengeId: created.challengeId,
        uid: 'uid_owner_1',
        schoolSlug: 'little-ashford-preschool',
        code: created.code,
      });
      if (!verified.ok) {
        throw new Error(`Expected valid OTP verification, got: ${verified.error}`);
      }
      validProofId = verified.proofId;

      const storedChallenge = await adapter.getDoc<PersistentOtpChallengeRecord>(
        'verification_challenges',
        validChallengeId
      );
      if (!storedChallenge || !storedChallenge.consumed) {
        throw new Error('Challenge must be marked consumed in persistent storage');
      }
      if ((storedChallenge as any).code || storedChallenge.codeHash === created.code) {
        throw new Error('Plaintext OTP must never be stored in persistent challenge record');
      }
    });

    // -------------------------------------------------------------------------
    // PART K #2: Incorrect OTP fails (and increments persistent attempt counter)
    // -------------------------------------------------------------------------
    await record('K.2', 'Part K #2: Incorrect OTP fails and increments persistent attempt count', async () => {
      const created = await createOtpChallenge({
        uid: 'uid_owner_2',
        schoolSlug: 'acacia-tree-preschool',
        targetMasked: '+27 •• ••• 1111',
        targetRaw: '+27115551111',
      });
      if (!created.ok) throw new Error(created.error);

      const badAttempt = await verifyOtpChallenge({
        challengeId: created.challengeId,
        uid: 'uid_owner_2',
        schoolSlug: 'acacia-tree-preschool',
        code: '000000',
      });
      if (badAttempt.ok) {
        throw new Error('Incorrect OTP must not succeed');
      }
      const persisted = await adapter.getDoc<PersistentOtpChallengeRecord>(
        'verification_challenges',
        created.challengeId
      );
      if (!persisted || persisted.attemptCount !== 1) {
        throw new Error(`Expected persistent attemptCount === 1, got ${persisted?.attemptCount}`);
      }
    });

    // -------------------------------------------------------------------------
    // PART K #3: Expired OTP fails
    // -------------------------------------------------------------------------
    await record('K.3', 'Part K #3: Expired OTP fails', async () => {
      const created = await createOtpChallenge({
        uid: 'uid_owner_3',
        schoolSlug: 'nawi-learn-preschool',
        targetMasked: '+27 •• ••• 2222',
        targetRaw: '+27115552222',
      });
      if (!created.ok) throw new Error(created.error);

      const expiredAttempt = await verifyOtpChallenge({
        challengeId: created.challengeId,
        uid: 'uid_owner_3',
        schoolSlug: 'nawi-learn-preschool',
        code: created.code,
        nowOverride: created.expiresAt + 5000,
      });
      if (expiredAttempt.ok) {
        throw new Error('Expired OTP must fail');
      }
    });

    // -------------------------------------------------------------------------
    // PART K #4 & #7: Consumed OTP fails and OTP cannot be replayed
    // -------------------------------------------------------------------------
    await record('K.4_7', 'Part K #4 & #7: Consumed OTP fails and cannot be replayed', async () => {
      const created = await createOtpChallenge({
        uid: 'uid_owner_4',
        schoolSlug: 'johana-malan-preschool',
        targetMasked: '+27 •• ••• 3333',
        targetRaw: '+27115553333',
      });
      if (!created.ok) throw new Error(created.error);

      const first = await verifyOtpChallenge({
        challengeId: created.challengeId,
        uid: 'uid_owner_4',
        schoolSlug: 'johana-malan-preschool',
        code: created.code,
      });
      if (!first.ok) throw new Error('First OTP verification should succeed');

      const replay = await verifyOtpChallenge({
        challengeId: created.challengeId,
        uid: 'uid_owner_4',
        schoolSlug: 'johana-malan-preschool',
        code: created.code,
      });
      if (replay.ok) {
        throw new Error('Consumed OTP replay must fail');
      }
    });

    // -------------------------------------------------------------------------
    // PART K #5: OTP for another school fails
    // -------------------------------------------------------------------------
    await record('K.5', 'Part K #5: OTP for another school fails', async () => {
      const created = await createOtpChallenge({
        uid: 'uid_owner_5',
        schoolSlug: 'school-alpha',
        targetMasked: '+27 •• ••• 4444',
        targetRaw: '+27115554444',
      });
      if (!created.ok) throw new Error(created.error);

      const wrongSchool = await verifyOtpChallenge({
        challengeId: created.challengeId,
        uid: 'uid_owner_5',
        schoolSlug: 'school-beta',
        code: created.code,
      });
      if (wrongSchool.ok) {
        throw new Error('OTP bound to school-alpha must fail for school-beta');
      }
    });

    // -------------------------------------------------------------------------
    // PART K #6: OTP for another UID fails
    // -------------------------------------------------------------------------
    await record('K.6', 'Part K #6: OTP for another UID fails', async () => {
      const created = await createOtpChallenge({
        uid: 'uid_owner_6',
        schoolSlug: 'school-gamma',
        targetMasked: '+27 •• ••• 5555',
        targetRaw: '+27115555555',
      });
      if (!created.ok) throw new Error(created.error);

      const wrongUid = await verifyOtpChallenge({
        challengeId: created.challengeId,
        uid: 'uid_attacker_6',
        schoolSlug: 'school-gamma',
        code: created.code,
      });
      if (wrongUid.ok) {
        throw new Error('OTP bound to uid_owner_6 must fail for uid_attacker_6');
      }
    });

    // -------------------------------------------------------------------------
    // PART K #8: Multiple simultaneous verification attempts cannot both consume the same challenge
    // -------------------------------------------------------------------------
    await record(
      'K.8',
      'Part K #8: Multiple simultaneous verification attempts cannot both consume the same challenge',
      async () => {
        const created = await createOtpChallenge({
          uid: 'uid_race_1',
          schoolSlug: 'school-race-otp',
          targetMasked: '+27 •• ••• 6666',
          targetRaw: '+27115556666',
        });
        if (!created.ok) throw new Error(created.error);

        const [attemptA, attemptB] = await Promise.all([
          verifyOtpChallenge({
            challengeId: created.challengeId,
            uid: 'uid_race_1',
            schoolSlug: 'school-race-otp',
            code: created.code,
          }),
          verifyOtpChallenge({
            challengeId: created.challengeId,
            uid: 'uid_race_1',
            schoolSlug: 'school-race-otp',
            code: created.code,
          }),
        ]);

        const successCount = [attemptA, attemptB].filter((a) => a.ok).length;
        if (successCount !== 1) {
          throw new Error(
            `Expected exactly 1 concurrent verification to succeed, got ${successCount}`
          );
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #9: Sandbox OTP cannot become production verification evidence
    // -------------------------------------------------------------------------
    await record(
      'K.9',
      'Part K #9: Sandbox OTP cannot become production verification evidence',
      async () => {
        const prevAllowDevOtp = process.env.ALLOW_DEV_OTP_SANDBOX;
        try {
          process.env.ALLOW_DEV_OTP_SANDBOX = 'true';

          const created = await createOtpChallenge({
            uid: 'uid_sandbox_1',
            schoolSlug: 'school-sandbox-check',
            targetMasked: '+27 •• ••• 7777',
            targetRaw: '+27115557777',
          });
          if (!created.ok) throw new Error(created.error);
          await setOtpChallengeDeliveryMode(created.challengeId, 'sandbox_preview', 'sandbox_preview');

          const verified = await verifyOtpChallenge({
            challengeId: created.challengeId,
            uid: 'uid_sandbox_1',
            schoolSlug: 'school-sandbox-check',
            code: created.code,
          });
          if (!verified.ok) {
            throw new Error(`Dev sandbox challenge should verify when ALLOW_DEV_OTP_SANDBOX=true, got: ${verified.error}`);
          }

          // When sandbox mode is disallowed (as in production), sandbox_preview proofs are rejected
          process.env.ALLOW_DEV_OTP_SANDBOX = 'false';

          const prodEvidence = await getAuthoritativeVerificationEvidence({
            uid: 'uid_sandbox_1',
            schoolSlug: 'school-sandbox-check',
            verificationMethod: 'phone_otp',
            proofId: verified.proofId,
          });
          if (prodEvidence.valid) {
            throw new Error('sandbox_preview proof must be rejected when sandbox mode is disallowed');
          }

          const prodValidation = await validateVerificationProof(
            verified.proofId,
            'uid_sandbox_1',
            'school-sandbox-check',
            'phone_otp'
          );
          if (prodValidation !== null) {
            throw new Error('validateVerificationProof must reject sandbox_preview proof');
          }

          // Also verify that NODE_ENV=production unconditionally disables isSandboxOtpAllowed even if ALLOW_DEV_OTP_SANDBOX=true
          const prevNodeEnv = process.env.NODE_ENV;
          try {
            process.env.ALLOW_DEV_OTP_SANDBOX = 'true';
            (process.env as any).NODE_ENV = 'production';
            const { isSandboxOtpAllowed } = await import('./src/lib/otp-providers');
            if (isSandboxOtpAllowed()) {
              throw new Error('isSandboxOtpAllowed() must return false when NODE_ENV === "production"');
            }
          } finally {
            (process.env as any).NODE_ENV = prevNodeEnv;
          }
        } finally {
          if (prevAllowDevOtp === undefined) delete process.env.ALLOW_DEV_OTP_SANDBOX;
          else process.env.ALLOW_DEV_OTP_SANDBOX = prevAllowDevOtp;
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #10: Verification survives a server-process restart
    // -------------------------------------------------------------------------
    await record(
      'K.10',
      'Part K #10: Verification survives a server-process restart (independent child Node process)',
      async () => {
        const childScript = `
          import {
            createDurableFileVerificationAdapter,
            setVerificationPersistenceAdapterForTests,
            createOtpChallenge,
            verifyOtpChallenge,
          } from './src/lib/server-verification-store';

          async function run() {
            const adapter = createDurableFileVerificationAdapter(${JSON.stringify(storeFilePath)});
            setVerificationPersistenceAdapterForTests(adapter);
            const created = await createOtpChallenge({
              uid: 'uid_restart_test',
              schoolSlug: 'school-restart-survival',
              targetMasked: '+27 •• ••• 8888',
              targetRaw: '+27115558888',
            });
            if (!created.ok) throw new Error(created.error);
            const verified = await verifyOtpChallenge({
              challengeId: created.challengeId,
              uid: 'uid_restart_test',
              schoolSlug: 'school-restart-survival',
              code: created.code,
            });
            if (!verified.ok) throw new Error('Child verify failed');
            console.log(JSON.stringify({ proofId: verified.proofId, challengeId: created.challengeId }));
          }
          run().catch((e) => { console.error(e); process.exit(1); });
        `;

        const stdout = childProcess.execFileSync(
          'npx',
          ['tsx', '-e', childScript],
          { cwd: process.cwd(), encoding: 'utf8' }
        );
        const parsed = JSON.parse(stdout.trim().split('\n').pop() || '{}');
        if (!parsed.proofId) {
          throw new Error('Child process did not output a proofId');
        }

        // Now in the parent process (simulating a fresh server instance reading durable storage):
        const freshAdapter = createDurableFileVerificationAdapter(storeFilePath);
        setVerificationPersistenceAdapterForTests(freshAdapter);

        const evidenceAfterRestart = await getAuthoritativeVerificationEvidence({
          uid: 'uid_restart_test',
          schoolSlug: 'school-restart-survival',
          verificationMethod: 'phone_otp',
        });
        if (
          !evidenceAfterRestart.valid ||
          evidenceAfterRestart.proof.proofId !== parsed.proofId
        ) {
          throw new Error(
            'Parent process could not retrieve persistent proof created before child process exited'
          );
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #11: Verification evidence can be retrieved independently of the original request
    // -------------------------------------------------------------------------
    await record(
      'K.11',
      'Part K #11: Verification evidence can be retrieved independently of the original request without client proofId',
      async () => {
        const evidence = await getAuthoritativeVerificationEvidence({
          uid: 'uid_owner_1',
          schoolSlug: 'little-ashford-preschool',
          verificationMethod: 'phone_otp',
          // Omitting proofId intentionally to test independent server query by (uid, schoolSlug)
        });
        if (!evidence.valid || evidence.proof.proofId !== validProofId) {
          throw new Error(
            `Expected independent retrieval of proof ${validProofId}, got ${JSON.stringify(evidence)}`
          );
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #12: Valid phone verification can reach secure approval (without DSD/NPO/CIPC numbers)
    // -------------------------------------------------------------------------
    await record(
      'K.12',
      'Part K #12: Valid phone verification reaches secure approval without DSD/NPO/CIPC numbers and creates verified_ownerships lock',
      async () => {
        await seedClaim({
          claimId: 'claim_phone_valid_1',
          schoolSlug: 'little-ashford-preschool',
          schoolName: 'Little Ashford Preschool',
          claimantUid: 'uid_owner_1',
          claimantName: 'Ashford Principal',
          claimantEmail: 'owner1@gmail.com',
          claimantPhone: '+27 11 555 4521',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'phone_otp',
          status: 'pending_review',
          maskedTargetPhone: '+27 •• ••• 4521',
          verificationProofHash: validProofId,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const approval = await approveOwnershipClaimServer({
          claimId: 'claim_phone_valid_1',
          schoolSlug: 'little-ashford-preschool',
          actorUid: 'admin_uid_1',
          actorName: 'Platform Admin',
          actorEmail: 'somacebomedia@gmail.com',
          actorIsAdmin: true,
          reviewNotes: 'Approved via server-verified persistent OTP proof.',
        });

        if (!approval.ok || approval.verificationMethod !== 'phone_otp') {
          throw new Error(`Expected phone_otp approval to succeed, got ${JSON.stringify(approval)}`);
        }

        const lock = await adapter.getDoc<PersistentVerifiedOwnershipDoc>(
          'verified_ownerships',
          'little-ashford-preschool'
        );
        if (!lock || lock.ownerUid !== 'uid_owner_1' || lock.verificationMethod !== 'phone_otp') {
          throw new Error(`Expected verified_ownerships lock with phone_otp, got ${JSON.stringify(lock)}`);
        }

        // Proof must now be consumed and single-use
        const consumedProof = await adapter.getDoc<PersistentVerificationProofRecord>(
          'verification_proofs',
          validProofId
        );
        if (!consumedProof || !consumedProof.consumed || consumedProof.consumedByClaimId !== 'claim_phone_valid_1') {
          throw new Error('Verification proof must be atomically marked consumed upon claim approval');
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #13: Invalid/missing verification evidence cannot reach approval (fails closed)
    // -------------------------------------------------------------------------
    await record(
      'K.13',
      'Part K #13: Invalid or missing verification evidence cannot reach approval (fails closed even if DSD number is attached to phone_otp claim)',
      async () => {
        await seedClaim({
          claimId: 'claim_phone_missing_proof',
          schoolSlug: 'unverified-phone-school',
          schoolName: 'Unverified Phone School',
          claimantUid: 'uid_no_proof',
          claimantName: 'No Proof User',
          claimantEmail: 'noproof@gmail.com',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'phone_otp',
          status: 'pending_review',
          dsdNumber: 'DSD-SHOULD-NOT-BYPASS-OTP',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const approval = await approveOwnershipClaimServer({
          claimId: 'claim_phone_missing_proof',
          schoolSlug: 'unverified-phone-school',
          actorUid: 'admin_uid_1',
          actorName: 'Platform Admin',
          actorEmail: 'somacebomedia@gmail.com',
          actorIsAdmin: true,
          reviewNotes: 'Attempting to approve phone_otp without persistent OTP proof.',
        });

        if (approval.ok) {
          throw new Error('phone_otp claim without persistent OTP proof must fail closed');
        }
        const lock = await adapter.getDoc<PersistentVerifiedOwnershipDoc>(
          'verified_ownerships',
          'unverified-phone-school'
        );
        if (lock) {
          throw new Error('No ownership lock should be created when phone_otp proof is missing');
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #14: Client-created proof cannot reach approval
    // -------------------------------------------------------------------------
    await record(
      'K.14',
      'Part K #14: Client-supplied forged verificationProofHash cannot reach approval',
      async () => {
        await seedClaim({
          claimId: 'claim_forged_client_hash',
          schoolSlug: 'forged-hash-school',
          schoolName: 'Forged Hash School',
          claimantUid: 'uid_forger_1',
          claimantName: 'Client Hash Forger',
          claimantEmail: 'forger@gmail.com',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'phone_otp',
          status: 'pending_review',
          verificationProofHash: 'f'.repeat(64),
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const approval = await approveOwnershipClaimServer({
          claimId: 'claim_forged_client_hash',
          schoolSlug: 'forged-hash-school',
          actorUid: 'admin_uid_1',
          actorName: 'Platform Admin',
          actorEmail: 'somacebomedia@gmail.com',
          actorIsAdmin: true,
          reviewNotes: 'Testing forged client proof hash.',
        });

        if (approval.ok) {
          throw new Error('Client-manufactured verificationProofHash must never be accepted');
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #15: Existing ownership prevents another ownership lock (including concurrent race)
    // -------------------------------------------------------------------------
    await record(
      'K.15',
      'Part K #15: Existing ownership prevents another ownership lock and two simultaneous approvals cannot both succeed',
      async () => {
        // 15a: Sequential attempt on already-locked 'little-ashford-preschool'
        const created = await createOtpChallenge({
          uid: 'uid_second_claimant',
          schoolSlug: 'little-ashford-preschool',
          targetMasked: '+27 •• ••• 4521',
          targetRaw: '+27115554521',
          nowOverride: Date.now() + 20_000, // after 10s school burst cooldown
        });
        if (!created.ok) throw new Error(created.error);
        const verified = await verifyOtpChallenge({
          challengeId: created.challengeId,
          uid: 'uid_second_claimant',
          schoolSlug: 'little-ashford-preschool',
          code: created.code,
          nowOverride: Date.now() + 21_000,
        });
        if (!verified.ok) throw new Error('Verify failed');

        await seedClaim({
          claimId: 'claim_duplicate_lock',
          schoolSlug: 'little-ashford-preschool',
          schoolName: 'Little Ashford Preschool',
          claimantUid: 'uid_second_claimant',
          claimantName: 'Second Claimant',
          claimantEmail: 'second@gmail.com',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'phone_otp',
          status: 'pending_review',
          verificationProofHash: verified.proofId,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const dupApproval = await approveOwnershipClaimServer({
          claimId: 'claim_duplicate_lock',
          schoolSlug: 'little-ashford-preschool',
          actorUid: 'admin_uid_1',
          actorName: 'Platform Admin',
          actorEmail: 'somacebomedia@gmail.com',
          actorIsAdmin: true,
          reviewNotes: 'Attempt duplicate lock.',
          nowOverride: Date.now() + 22_000,
        });
        if (dupApproval.ok || dupApproval.status !== 409) {
          throw new Error(`Expected 409 Conflict for already-locked school, got ${JSON.stringify(dupApproval)}`);
        }

        // 15b: Concurrent approval race on a brand-new school
        await seedClaim({
          claimId: 'claim_race_a',
          schoolSlug: 'race-condition-preschool',
          schoolName: 'Race Condition Preschool',
          claimantUid: 'uid_race_a',
          claimantName: 'Claimant A',
          claimantEmail: 'a@gmail.com',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'admin_document_review',
          status: 'pending_review',
          dsdNumber: 'DSD-RACE-A',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });
        await seedClaim({
          claimId: 'claim_race_b',
          schoolSlug: 'race-condition-preschool',
          schoolName: 'Race Condition Preschool',
          claimantUid: 'uid_race_b',
          claimantName: 'Claimant B',
          claimantEmail: 'b@gmail.com',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'admin_document_review',
          status: 'pending_review',
          dsdNumber: 'DSD-RACE-B',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const [raceA, raceB] = await Promise.all([
          approveOwnershipClaimServer({
            claimId: 'claim_race_a',
            schoolSlug: 'race-condition-preschool',
            actorUid: 'admin_uid_1',
            actorName: 'Platform Admin',
            actorEmail: 'somacebomedia@gmail.com',
            actorIsAdmin: true,
            reviewNotes: 'Concurrent approval A with verified DSD document.',
          }),
          approveOwnershipClaimServer({
            claimId: 'claim_race_b',
            schoolSlug: 'race-condition-preschool',
            actorUid: 'admin_uid_1',
            actorName: 'Platform Admin',
            actorEmail: 'somacebomedia@gmail.com',
            actorIsAdmin: true,
            reviewNotes: 'Concurrent approval B with verified DSD document.',
          }),
        ]);

        const approvedCount = [raceA, raceB].filter((r) => r.ok).length;
        if (approvedCount !== 1) {
          throw new Error(`Expected exactly 1 concurrent claim approval to succeed, got ${approvedCount}`);
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #16: Manual document review remains functional
    // -------------------------------------------------------------------------
    await record(
      'K.16',
      'Part K #16: Manual document review (admin_document_review) remains functional and distinct',
      async () => {
        await seedClaim({
          claimId: 'claim_manual_doc_1',
          schoolSlug: 'manual-doc-preschool',
          schoolName: 'Manual Doc Preschool',
          claimantUid: 'uid_manual_1',
          claimantName: 'Manual Principal',
          claimantEmail: 'manual@gmail.com',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'admin_document_review',
          status: 'pending_review',
          dsdNumber: 'GP-DSD-2025-9981',
          proofNotes: 'Verified original DSD certificate.',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const manualApproval = await approveOwnershipClaimServer({
          claimId: 'claim_manual_doc_1',
          schoolSlug: 'manual-doc-preschool',
          actorUid: 'admin_uid_1',
          actorName: 'Platform Admin',
          actorEmail: 'somacebomedia@gmail.com',
          actorIsAdmin: true,
          reviewNotes: 'Inspected DSD registration certificate GP-DSD-2025-9981.',
        });

        if (!manualApproval.ok || manualApproval.verificationMethod !== 'admin_document_review') {
          throw new Error(
            `Expected admin_document_review approval to succeed, got ${JSON.stringify(manualApproval)}`
          );
        }

        const lock = await adapter.getDoc<PersistentVerifiedOwnershipDoc>(
          'verified_ownerships',
          'manual-doc-preschool'
        );
        if (!lock || lock.verificationMethod !== 'admin_document_review') {
          throw new Error('Ownership lock must record admin_document_review as verificationMethod');
        }
      }
    );

    // -------------------------------------------------------------------------
    // PART K #17: Domain verification remains authoritative
    // -------------------------------------------------------------------------
    await record(
      'K.17',
      'Part K #17: Domain verification remains authoritative (subdomain succeeds for authoritative school domain; mismatched domain fails closed)',
      async () => {
        // Legitimate subdomain claim (`principal@mail.school.co.za` for `https://www.school.co.za`)
        await seedClaim({
          claimId: 'claim_domain_subdomain_ok',
          schoolSlug: 'domain-verified-preschool',
          schoolName: 'Domain Verified Preschool',
          claimantUid: 'uid_domain_legit',
          claimantName: 'Domain Principal',
          claimantEmail: 'principal@mail.school.co.za',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'domain_match',
          verifiedDomain: 'school.co.za',
          status: 'pending_review',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const legitDomainApproval = await approveOwnershipClaimServer({
          claimId: 'claim_domain_subdomain_ok',
          schoolSlug: 'domain-verified-preschool',
          actorUid: 'admin_uid_1',
          actorName: 'Platform Admin',
          actorEmail: 'somacebomedia@gmail.com',
          actorIsAdmin: true,
          authoritativeWebsiteUrlOverrideForTests: 'https://www.school.co.za',
          reviewNotes: 'Approved subdomain email match.',
        });

        if (!legitDomainApproval.ok || legitDomainApproval.verifiedDomain !== 'school.co.za') {
          throw new Error(
            `Expected legitimate subdomain domain_match approval to succeed, got ${JSON.stringify(legitDomainApproval)}`
          );
        }

        // Forged domain_match claim where claimant email does not match school's authoritative domain
        await seedClaim({
          claimId: 'claim_domain_mismatch_1',
          schoolSlug: 'acacia-tree-preschool',
          schoolName: 'Acacia Tree Preschool',
          claimantUid: 'uid_domain_attacker',
          claimantName: 'Domain Attacker',
          claimantEmail: 'attacker@unrelated-custom-domain.co.za',
          claimantRole: 'Owner / Principal',
          verificationMethod: 'domain_match',
          verifiedDomain: 'unrelated-custom-domain.co.za',
          status: 'pending_review',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        });

        const badDomainApproval = await approveOwnershipClaimServer({
          claimId: 'claim_domain_mismatch_1',
          schoolSlug: 'acacia-tree-preschool',
          actorUid: 'admin_uid_1',
          actorName: 'Platform Admin',
          actorEmail: 'somacebomedia@gmail.com',
          actorIsAdmin: true,
          authoritativeWebsiteUrlOverrideForTests: 'https://www.acaciatree.co.za',
          reviewNotes: 'Testing forged domain_match approval.',
        });

        if (badDomainApproval.ok) {
          throw new Error('domain_match approval with non-authoritative domain must fail closed');
        }
      }
    );

    return {
      passed: results.length > 0 && results.every((r) => r.passed),
      results,
    };
  } finally {
    setVerificationPersistenceAdapterForTests(null);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}
