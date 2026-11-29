import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import { getApp, getApps, initializeApp } from 'firebase-admin/app';
import { FieldValue, getFirestore, Timestamp } from 'firebase-admin/firestore';
import firebaseAppletConfig from '../../firebase-applet-config.json';
import {
  BOOTSTRAP_ADMIN_EMAILS,
  extractOfficialSchoolDomain,
  isOfficialEmailDomainMatch,
  sanitizeFirestoreId,
  truncateString,
  type VerificationMethod,
} from '@/lib/ownership-verification';
import {
  dispatchPhoneOtpDirect,
  isSandboxOtpAllowed,
  type DirectProviderId,
  type DispatchOtpResult,
} from '@/lib/otp-providers';
import { loadAllPreschools } from '@/lib/preschool-pool';

export interface VerifiedFirebaseCaller {
  uid: string;
  email: string;
  emailVerified: boolean;
  displayName: string;
  isAdmin: boolean;
}

export interface PersistentOtpChallengeRecord {
  challengeId: string;
  uid: string;
  schoolSlug: string;
  verificationMethod: 'phone_otp';
  targetMaskedPhone: string;
  targetPhoneHash: string;
  codeHash: string;
  createdAt: number;
  expiresAt: number;
  attemptCount: number;
  maxAttempts: number;
  consumed: boolean;
  consumedAt: number | null;
  proofId: string | null;
  deliveryMode: 'live' | 'sandbox_preview';
  provider: DirectProviderId | string;
  cooldownUntil: number;
  rateLimitKey: string;
}

export interface PersistentVerificationProofRecord {
  proofId: string;
  proofHash: string;
  uid: string;
  schoolSlug: string;
  verificationMethod: 'phone_otp' | 'domain_match';
  challengeId: string | null;
  targetIdentity: string;
  targetIdentityHash: string;
  verifiedDomain: string | null;
  maskedTargetPhone: string | null;
  deliveryMode: 'live' | 'sandbox_preview';
  verifiedAt: number;
  expiresAt: number;
  consumed: boolean;
  consumedAt: number | null;
  consumedByClaimId: string | null;
}

export interface PersistentRateLimitRecord {
  rateKey: string;
  scope: 'user_school' | 'school' | 'user';
  uid: string | null;
  schoolSlug: string | null;
  lastChallengeAt: number;
  cooldownUntil: number;
  windowStartedAt: number;
  challengesInWindow: number;
  failedAttemptsInWindow: number;
  lockedUntil: number | null;
  updatedAt: number;
}

export interface PersistentOwnershipClaimDoc {
  claimId: string;
  schoolSlug: string;
  schoolName: string;
  city?: string;
  province?: string;
  claimantUid: string;
  claimantName: string;
  claimantEmail: string;
  claimantPhone?: string;
  claimantRole: string;
  verificationMethod: VerificationMethod;
  status: 'pending_review' | 'approved' | 'rejected';
  dsdNumber?: string;
  npoNumber?: string;
  cipcNumber?: string;
  proofNotes?: string;
  verifiedDomain?: string;
  maskedTargetPhone?: string;
  verificationProofHash?: string;
  reviewNotes?: string;
  reviewedBy?: string;
  createdAt?: unknown;
  updatedAt?: unknown;
}

export interface PersistentVerifiedOwnershipDoc {
  schoolSlug: string;
  schoolName: string;
  ownerUid: string;
  ownerDisplayName: string;
  ownerRole: string;
  verificationMethod: VerificationMethod;
  verifiedDomain?: string;
  sourceClaimId: string;
  verificationProofHash?: string;
  lockStatus: 'locked' | 'disputed';
  activeDisputeId?: string;
  city?: string;
  province?: string;
  address?: string;
  monthlyFeeZAR?: number;
  operatingHours?: string;
  curriculum?: string;
  websiteUrl?: string;
  npoNumber?: string;
  publicContactPhone?: string;
  publicContactEmail?: string;
  images?: string[];
  verifiedAt?: unknown;
  updatedAt?: unknown;
}

export interface PersistentAuditLogDoc {
  logId: string;
  schoolSlug: string;
  schoolName: string;
  action:
    | 'claim_submitted'
    | 'claim_auto_verified'
    | 'claim_approved'
    | 'claim_rejected'
    | 'dispute_opened'
    | 'dispute_upheld'
    | 'ownership_transferred'
    | 'ownership_revoked';
  actorUid: string;
  actorName: string;
  details: string;
  createdAt?: unknown;
}

export const OTP_TTL_MS = 10 * 60 * 1000; // 10 minutes
export const PROOF_TTL_MS = 30 * 60 * 1000; // 30 minutes
export const OTP_RESEND_COOLDOWN_MS = 45 * 1000; // 45 seconds per user+school
export const SCHOOL_OTP_BURST_COOLDOWN_MS = 10 * 1000; // 10 seconds per school across all users
export const USER_RAPID_CHALLENGE_COOLDOWN_MS = 15 * 1000; // 15 seconds per user across all schools
export const RATE_LIMIT_WINDOW_MS = 60 * 60 * 1000; // 1 hour rolling window
export const MAX_CHALLENGES_PER_USER_SCHOOL_WINDOW = 5;
export const MAX_CHALLENGES_PER_SCHOOL_WINDOW = 10;
export const MAX_CHALLENGES_PER_USER_WINDOW = 8;
export const MAX_FAILED_ATTEMPTS_PER_USER_SCHOOL_WINDOW = 10;
export const BRUTE_FORCE_LOCKOUT_MS = 15 * 60 * 1000; // 15 minutes lockout
export const OTP_MAX_ATTEMPTS = 5;

const DEV_TEST_FALLBACK_SECRET = 'nurserynet-dev-only-non-prod-hmac-secret-key-2026';

export class PrivilegedFirestorePermissionError extends Error {
  public readonly code = 'PRIVILEGED_FIRESTORE_PERMISSION_DENIED';
  constructor(message: string) {
    super(message);
    this.name = 'PrivilegedFirestorePermissionError';
  }
}

/**
 * Returns the HMAC secret used for hashing OTP challenges and verification proofs.
 *
 * Security invariant (Phase 1B Part B):
 * - Production (`NODE_ENV === 'production'`) strictly requires `OTP_HMAC_SECRET` to be configured
 *   and never falls back to an ephemeral or default secret.
 */
export function getHmacSecret(): string {
  const configured = (process.env.OTP_HMAC_SECRET || '').trim();
  if (configured.length >= 16) {
    return configured;
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error(
      'OTP_HMAC_SECRET environment variable (minimum 16 characters) is required in production. Refusing to use an insecure fallback secret.'
    );
  }
  return configured || DEV_TEST_FALLBACK_SECRET;
}

export function hmacSha256(input: string): string {
  return crypto.createHmac('sha256', getHmacSecret()).update(input).digest('hex');
}

function timingSafeHexEqual(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

// ============================================================================
// Transactional Persistent Store Abstraction (Firestore Admin SDK by default)
// ============================================================================

export type CollectionName =
  | 'verification_challenges'
  | 'verification_proofs'
  | 'verification_rate_limits'
  | 'verified_ownerships'
  | 'ownership_claims'
  | 'verification_audit_logs';

export interface VerificationTransactionContext {
  getDoc<T>(collectionName: CollectionName, docId: string): Promise<T | null>;
  findUnconsumedProofs(params: {
    uid: string;
    schoolSlug: string;
    verificationMethod: 'phone_otp' | 'domain_match';
  }): Promise<PersistentVerificationProofRecord[]>;
  setDoc<T extends object>(collectionName: CollectionName, docId: string, data: T): Promise<void>;
  updateDoc(
    collectionName: CollectionName,
    docId: string,
    partial: Record<string, unknown>
  ): Promise<void>;
  deleteDoc(collectionName: CollectionName, docId: string): Promise<void>;
}

export interface VerificationPersistenceAdapter {
  readonly kind: 'firebase_admin_firestore' | 'durable_file_test_store';
  runTransaction<R>(fn: (tx: VerificationTransactionContext) => Promise<R>): Promise<R>;
  getDoc<T>(collectionName: CollectionName, docId: string): Promise<T | null>;
  findUnconsumedProofs(params: {
    uid: string;
    schoolSlug: string;
    verificationMethod: 'phone_otp' | 'domain_match';
  }): Promise<PersistentVerificationProofRecord[]>;
}

function getFirebaseAdminFirestore() {
  const app = getApps().length
    ? getApp()
    : initializeApp({
        projectId: firebaseAppletConfig.projectId,
      });

  const dbId = firebaseAppletConfig.firestoreDatabaseId;
  if (dbId && dbId !== '(default)') {
    return getFirestore(app, dbId);
  }
  return getFirestore(app);
}

function wrapFirestoreAdminError(err: unknown): never {
  const anyErr = err as { code?: number | string; message?: string };
  const msg = String(anyErr?.message || err || '');
  if (
    anyErr?.code === 7 ||
    anyErr?.code === 'PERMISSION_DENIED' ||
    msg.includes('PERMISSION_DENIED') ||
    msg.includes('Missing or insufficient permissions')
  ) {
    throw new PrivilegedFirestorePermissionError(
      'Server-side privileged Firestore access failed with PERMISSION_DENIED. The runtime service account requires roles/datastore.user on the target Firebase project to persist or validate server-only verification records.'
    );
  }
  throw err instanceof Error ? err : new Error(msg);
}

class AdminFirestoreVerificationAdapter implements VerificationPersistenceAdapter {
  public readonly kind = 'firebase_admin_firestore' as const;

  private prepareFirestorePayload(
    collectionName: CollectionName,
    data: Record<string, unknown>
  ): Record<string, unknown> {
    const out: Record<string, unknown> = { ...data };
    if (
      collectionName === 'verified_ownerships' ||
      collectionName === 'ownership_claims' ||
      collectionName === 'verification_audit_logs'
    ) {
      for (const tsKey of ['createdAt', 'updatedAt', 'verifiedAt']) {
        if (out[tsKey] === 'SERVER_TIMESTAMP') {
          out[tsKey] = FieldValue.serverTimestamp();
        } else if (typeof out[tsKey] === 'number') {
          out[tsKey] = Timestamp.fromMillis(out[tsKey] as number);
        }
      }
    }
    return out;
  }

  async runTransaction<R>(fn: (tx: VerificationTransactionContext) => Promise<R>): Promise<R> {
    const db = getFirebaseAdminFirestore();
    try {
      return await db.runTransaction(async (firestoreTx) => {
        const txCtx: VerificationTransactionContext = {
          getDoc: async <T>(collectionName: CollectionName, docId: string): Promise<T | null> => {
            const ref = db.collection(collectionName).doc(docId);
            const snap = await firestoreTx.get(ref);
            if (!snap.exists) return null;
            return snap.data() as T;
          },
          findUnconsumedProofs: async ({ uid, schoolSlug, verificationMethod }) => {
            const q = db
              .collection('verification_proofs')
              .where('uid', '==', uid)
              .where('schoolSlug', '==', schoolSlug)
              .where('verificationMethod', '==', verificationMethod)
              .where('consumed', '==', false);
            const snap = await firestoreTx.get(q);
            const list: PersistentVerificationProofRecord[] = [];
            snap.forEach((docSnap) => {
              list.push(docSnap.data() as PersistentVerificationProofRecord);
            });
            list.sort((a, b) => b.verifiedAt - a.verifiedAt);
            return list;
          },
          setDoc: async <T extends object>(
            collectionName: CollectionName,
            docId: string,
            data: T
          ) => {
            const ref = db.collection(collectionName).doc(docId);
            const payload = this.prepareFirestorePayload(
              collectionName,
              data as Record<string, unknown>
            );
            firestoreTx.set(ref, payload);
          },
          updateDoc: async (
            collectionName: CollectionName,
            docId: string,
            partial: Record<string, unknown>
          ) => {
            const ref = db.collection(collectionName).doc(docId);
            const payload = this.prepareFirestorePayload(collectionName, partial);
            firestoreTx.update(ref, payload);
          },
          deleteDoc: async (collectionName: CollectionName, docId: string) => {
            const ref = db.collection(collectionName).doc(docId);
            firestoreTx.delete(ref);
          },
        };
        return await fn(txCtx);
      });
    } catch (err) {
      wrapFirestoreAdminError(err);
    }
  }

  async getDoc<T>(collectionName: CollectionName, docId: string): Promise<T | null> {
    const db = getFirebaseAdminFirestore();
    try {
      const snap = await db.collection(collectionName).doc(docId).get();
      if (!snap.exists) return null;
      return snap.data() as T;
    } catch (err) {
      wrapFirestoreAdminError(err);
    }
  }

  async findUnconsumedProofs(params: {
    uid: string;
    schoolSlug: string;
    verificationMethod: 'phone_otp' | 'domain_match';
  }): Promise<PersistentVerificationProofRecord[]> {
    const db = getFirebaseAdminFirestore();
    try {
      const snap = await db
        .collection('verification_proofs')
        .where('uid', '==', params.uid)
        .where('schoolSlug', '==', params.schoolSlug)
        .where('verificationMethod', '==', params.verificationMethod)
        .where('consumed', '==', false)
        .get();
      const list: PersistentVerificationProofRecord[] = [];
      snap.forEach((docSnap) => {
        list.push(docSnap.data() as PersistentVerificationProofRecord);
      });
      list.sort((a, b) => b.verifiedAt - a.verifiedAt);
      return list;
    } catch (err) {
      wrapFirestoreAdminError(err);
    }
  }
}

interface DurableFileShape {
  verification_challenges: Record<string, PersistentOtpChallengeRecord>;
  verification_proofs: Record<string, PersistentVerificationProofRecord>;
  verification_rate_limits: Record<string, PersistentRateLimitRecord>;
  verified_ownerships: Record<string, PersistentVerifiedOwnershipDoc>;
  ownership_claims: Record<string, PersistentOwnershipClaimDoc>;
  verification_audit_logs: Record<string, PersistentAuditLogDoc>;
}

/**
 * Durable disk-backed transactional store used ONLY in automated Node test suites
 * (including multi-process restart tests and concurrency tests) when the Firebase
 * Java Emulator is unavailable. Strictly forbidden in production runtime.
 */
export function createDurableFileVerificationAdapter(
  filePath: string
): VerificationPersistenceAdapter {
  if (process.env.NODE_ENV === 'production') {
    throw new Error('Durable file test adapter is strictly forbidden in production.');
  }

  let txQueue: Promise<unknown> = Promise.resolve();

  const emptyState = (): DurableFileShape => ({
    verification_challenges: {},
    verification_proofs: {},
    verification_rate_limits: {},
    verified_ownerships: {},
    ownership_claims: {},
    verification_audit_logs: {},
  });

  const readDisk = (): DurableFileShape => {
    try {
      if (!fs.existsSync(filePath)) {
        return emptyState();
      }
      const raw = fs.readFileSync(filePath, 'utf8');
      if (!raw.trim()) return emptyState();
      const parsed = JSON.parse(raw) as Partial<DurableFileShape>;
      return {
        verification_challenges: parsed.verification_challenges || {},
        verification_proofs: parsed.verification_proofs || {},
        verification_rate_limits: parsed.verification_rate_limits || {},
        verified_ownerships: parsed.verified_ownerships || {},
        ownership_claims: parsed.ownership_claims || {},
        verification_audit_logs: parsed.verification_audit_logs || {},
      };
    } catch {
      return emptyState();
    }
  };

  const writeDisk = (state: DurableFileShape): void => {
    const dir = path.dirname(filePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random()
      .toString(36)
      .slice(2)}.tmp`;
    fs.writeFileSync(tmpPath, JSON.stringify(state, null, 2), 'utf8');
    fs.renameSync(tmpPath, filePath);
  };

  return {
    kind: 'durable_file_test_store',
    runTransaction<R>(fn: (tx: VerificationTransactionContext) => Promise<R>): Promise<R> {
      const next = txQueue.then(async () => {
        const snapshot = readDisk();
        const working: DurableFileShape = JSON.parse(JSON.stringify(snapshot));

        const txCtx: VerificationTransactionContext = {
          getDoc: async <T>(collectionName: CollectionName, docId: string): Promise<T | null> => {
            const col = working[collectionName] as Record<string, unknown>;
            const found = col[docId];
            return found ? (JSON.parse(JSON.stringify(found)) as T) : null;
          },
          findUnconsumedProofs: async ({ uid, schoolSlug, verificationMethod }) => {
            const all = Object.values(working.verification_proofs);
            return all
              .filter(
                (p) =>
                  p.uid === uid &&
                  p.schoolSlug === schoolSlug &&
                  p.verificationMethod === verificationMethod &&
                  p.consumed === false
              )
              .map((p) => JSON.parse(JSON.stringify(p)) as PersistentVerificationProofRecord)
              .sort((a, b) => b.verifiedAt - a.verifiedAt);
          },
          setDoc: async <T extends object>(
            collectionName: CollectionName,
            docId: string,
            data: T
          ) => {
            const col = working[collectionName] as Record<string, unknown>;
            col[docId] = JSON.parse(JSON.stringify(data));
          },
          updateDoc: async (
            collectionName: CollectionName,
            docId: string,
            partial: Record<string, unknown>
          ) => {
            const col = working[collectionName] as Record<string, Record<string, unknown>>;
            if (!col[docId]) {
              throw new Error(`Document ${collectionName}/${docId} does not exist.`);
            }
            col[docId] = {
              ...col[docId],
              ...JSON.parse(JSON.stringify(partial)),
            };
          },
          deleteDoc: async (collectionName: CollectionName, docId: string) => {
            const col = working[collectionName] as Record<string, unknown>;
            delete col[docId];
          },
        };

        const result = await fn(txCtx);
        writeDisk(working);
        return result;
      });

      txQueue = next.catch(() => {});
      return next;
    },
    async getDoc<T>(collectionName: CollectionName, docId: string): Promise<T | null> {
      const state = readDisk();
      const col = state[collectionName] as Record<string, unknown>;
      const found = col[docId];
      return found ? (JSON.parse(JSON.stringify(found)) as T) : null;
    },
    async findUnconsumedProofs({ uid, schoolSlug, verificationMethod }) {
      const state = readDisk();
      return Object.values(state.verification_proofs)
        .filter(
          (p) =>
            p.uid === uid &&
            p.schoolSlug === schoolSlug &&
            p.verificationMethod === verificationMethod &&
            p.consumed === false
        )
        .sort((a, b) => b.verifiedAt - a.verifiedAt);
    },
  };
}

const defaultAdminAdapter = new AdminFirestoreVerificationAdapter();
let customTestAdapter: VerificationPersistenceAdapter | null = null;

export function setVerificationPersistenceAdapterForTests(
  adapter: VerificationPersistenceAdapter | null
): void {
  if (process.env.NODE_ENV === 'production' && adapter !== null) {
    throw new Error('Cannot override verification persistence adapter in production.');
  }
  customTestAdapter = adapter;
}

export function getVerificationPersistenceAdapter(): VerificationPersistenceAdapter {
  if (process.env.NODE_ENV !== 'production') {
    if (customTestAdapter) return customTestAdapter;
    const envTestDbPath = (process.env.NURSERYNET_TEST_VERIFICATION_DB_PATH || '').trim();
    if (envTestDbPath) {
      return createDurableFileVerificationAdapter(envTestDbPath);
    }
  }
  return defaultAdminAdapter;
}

// ============================================================================
// Firebase Bearer Token Verification
// ============================================================================

/**
 * Verifies a Firebase Auth ID token sent in the Authorization: Bearer header
 * via Firebase Identity Toolkit accounts:lookup (requires no IAM / works on Starter Tier).
 */
export async function verifyFirebaseBearerToken(
  authHeader: string | null
): Promise<VerifiedFirebaseCaller | null> {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return null;
  }
  const idToken = authHeader.slice('Bearer '.length).trim();
  if (!idToken || idToken.length > 4096) {
    return null;
  }

  try {
    const res = await fetch(
      `https://identitytoolkit.googleapis.com/v1/accounts:lookup?key=${encodeURIComponent(
        firebaseAppletConfig.apiKey
      )}`,
      {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ idToken }),
        cache: 'no-store',
      }
    );

    if (!res.ok) return null;
    const data = await res.json();
    const user = Array.isArray(data?.users) ? data.users[0] : null;
    if (!user || !user.localId || !user.email) return null;

    const email = String(user.email).trim();
    const emailVerified = Boolean(user.emailVerified);
    const isAdmin =
      emailVerified && BOOTSTRAP_ADMIN_EMAILS.includes(email.toLowerCase());

    return {
      uid: String(user.localId),
      email,
      emailVerified,
      displayName: String(user.displayName || email.split('@')[0] || 'Verified User'),
      isAdmin,
    };
  } catch (err) {
    console.error('[verifyFirebaseBearerToken] lookup failed:', err);
    return null;
  }
}

// ============================================================================
// Rate-Limit Key Helpers
// ============================================================================

function makeRateLimitKey(
  scope: 'user_school' | 'school' | 'user',
  uid: string | null,
  schoolSlug: string | null
): string {
  const cleanUid = uid ? sanitizeFirestoreId(uid, 'uid') : 'none';
  const cleanSlug = schoolSlug ? sanitizeFirestoreId(schoolSlug, 'school') : 'none';
  if (scope === 'user_school') {
    return sanitizeFirestoreId(`rl_us_${cleanUid}_${cleanSlug}`).slice(0, 128);
  }
  if (scope === 'school') {
    return sanitizeFirestoreId(`rl_s_${cleanSlug}`).slice(0, 128);
  }
  return sanitizeFirestoreId(`rl_u_${cleanUid}`).slice(0, 128);
}

function computeNextRateRecord(
  existing: PersistentRateLimitRecord | null,
  params: {
    rateKey: string;
    scope: 'user_school' | 'school' | 'user';
    uid: string | null;
    schoolSlug: string | null;
    now: number;
    cooldownMs: number;
  }
): PersistentRateLimitRecord {
  const windowExpired =
    !existing || params.now - existing.windowStartedAt >= RATE_LIMIT_WINDOW_MS;
  return {
    rateKey: params.rateKey,
    scope: params.scope,
    uid: params.uid,
    schoolSlug: params.schoolSlug,
    lastChallengeAt: params.now,
    cooldownUntil: params.now + params.cooldownMs,
    windowStartedAt: windowExpired ? params.now : existing.windowStartedAt,
    challengesInWindow: windowExpired ? 1 : existing.challengesInWindow + 1,
    failedAttemptsInWindow: windowExpired ? 0 : existing.failedAttemptsInWindow,
    lockedUntil:
      existing?.lockedUntil && existing.lockedUntil > params.now ? existing.lockedUntil : null,
    updatedAt: params.now,
  };
}

// ============================================================================
// Part B & Part E: Persistent OTP Challenge Creation & Persistent Rate Limiting
// ============================================================================

export async function createOtpChallenge(params: {
  uid: string;
  schoolSlug: string;
  channel?: 'phone_otp';
  targetRaw: string;
  targetMasked: string;
  nowOverride?: number;
  codeOverrideForTests?: string;
}): Promise<
  | {
      ok: true;
      challengeId: string;
      code: string;
      expiresAt: number;
      cooldownSeconds: number;
    }
  | { ok: false; error: string; retryAfterSeconds?: number }
> {
  const now = typeof params.nowOverride === 'number' ? params.nowOverride : Date.now();
  const cleanUid = sanitizeFirestoreId(params.uid);
  const cleanSlug = sanitizeFirestoreId(params.schoolSlug);

  const userSchoolKey = makeRateLimitKey('user_school', cleanUid, cleanSlug);
  const schoolKey = makeRateLimitKey('school', null, cleanSlug);
  const userKey = makeRateLimitKey('user', cleanUid, null);

  const challengeId = `otp_${crypto.randomBytes(12).toString('hex')}`;
  const code =
    process.env.NODE_ENV !== 'production' &&
    params.codeOverrideForTests &&
    /^\d{6}$/.test(params.codeOverrideForTests)
      ? params.codeOverrideForTests
      : String(crypto.randomInt(100000, 1000000));

  const codeHash = hmacSha256(
    `otp_v1:${challengeId}:${cleanUid}:${cleanSlug}:phone_otp:${code}`
  );
  const targetPhoneHash = hmacSha256(`phone_v1:${params.targetRaw.trim().toLowerCase()}`);
  const expiresAt = now + OTP_TTL_MS;
  const cooldownUntil = now + OTP_RESEND_COOLDOWN_MS;

  const adapter = getVerificationPersistenceAdapter();

  return await adapter.runTransaction(async (tx) => {
    const [userSchoolRl, schoolRl, userRl] = await Promise.all([
      tx.getDoc<PersistentRateLimitRecord>('verification_rate_limits', userSchoolKey),
      tx.getDoc<PersistentRateLimitRecord>('verification_rate_limits', schoolKey),
      tx.getDoc<PersistentRateLimitRecord>('verification_rate_limits', userKey),
    ]);

    // 1. Check brute-force lockout for user+school
    if (userSchoolRl?.lockedUntil && now < userSchoolRl.lockedUntil) {
      const retryAfterSeconds = Math.ceil((userSchoolRl.lockedUntil - now) / 1000);
      return {
        ok: false as const,
        error: `Too many failed verification attempts for this preschool. Please wait ${retryAfterSeconds}s before requesting a new code.`,
        retryAfterSeconds,
      };
    }

    // 2. Check user+school resend cooldown (45s)
    if (userSchoolRl && now < userSchoolRl.cooldownUntil) {
      const retryAfterSeconds = Math.ceil((userSchoolRl.cooldownUntil - now) / 1000);
      return {
        ok: false as const,
        error: `Please wait ${retryAfterSeconds}s before requesting a new verification code.`,
        retryAfterSeconds,
      };
    }

    // 3. Check user+school hourly challenge quota
    if (
      userSchoolRl &&
      now - userSchoolRl.windowStartedAt < RATE_LIMIT_WINDOW_MS &&
      userSchoolRl.challengesInWindow >= MAX_CHALLENGES_PER_USER_SCHOOL_WINDOW
    ) {
      const retryAfterSeconds = Math.ceil(
        (userSchoolRl.windowStartedAt + RATE_LIMIT_WINDOW_MS - now) / 1000
      );
      return {
        ok: false as const,
        error:
          'Maximum verification code requests reached for this preschool in the past hour. Please try again later or use Manual Document Review.',
        retryAfterSeconds,
      };
    }

    // 4. Check rapid challenge creation by same user across schools (15s burst + 8/hr cap)
    if (userRl && now < userRl.cooldownUntil) {
      const retryAfterSeconds = Math.ceil((userRl.cooldownUntil - now) / 1000);
      return {
        ok: false as const,
        error: `Please wait ${retryAfterSeconds}s before requesting another verification code.`,
        retryAfterSeconds,
      };
    }
    if (
      userRl &&
      now - userRl.windowStartedAt < RATE_LIMIT_WINDOW_MS &&
      userRl.challengesInWindow >= MAX_CHALLENGES_PER_USER_WINDOW
    ) {
      const retryAfterSeconds = Math.ceil(
        (userRl.windowStartedAt + RATE_LIMIT_WINDOW_MS - now) / 1000
      );
      return {
        ok: false as const,
        error: 'Too many verification code requests from this account. Please try again later.',
        retryAfterSeconds,
      };
    }

    // 5. Check school-level OTP rate limit across all users (10s burst + 10/hr cap)
    if (schoolRl && now < schoolRl.cooldownUntil) {
      const retryAfterSeconds = Math.ceil((schoolRl.cooldownUntil - now) / 1000);
      return {
        ok: false as const,
        error: `A verification code was just requested for this school. Please wait ${retryAfterSeconds}s and try again.`,
        retryAfterSeconds,
      };
    }
    if (
      schoolRl &&
      now - schoolRl.windowStartedAt < RATE_LIMIT_WINDOW_MS &&
      schoolRl.challengesInWindow >= MAX_CHALLENGES_PER_SCHOOL_WINDOW
    ) {
      const retryAfterSeconds = Math.ceil(
        (schoolRl.windowStartedAt + RATE_LIMIT_WINDOW_MS - now) / 1000
      );
      return {
        ok: false as const,
        error:
          'This preschool has reached its hourly verification message limit. Please try again later or submit Manual Document Review.',
        retryAfterSeconds,
      };
    }

    const challengeRecord: PersistentOtpChallengeRecord = {
      challengeId,
      uid: cleanUid,
      schoolSlug: cleanSlug,
      verificationMethod: 'phone_otp',
      targetMaskedPhone: truncateString(params.targetMasked, 40),
      targetPhoneHash,
      codeHash,
      createdAt: now,
      expiresAt,
      attemptCount: 0,
      maxAttempts: OTP_MAX_ATTEMPTS,
      consumed: false,
      consumedAt: null,
      proofId: null,
      deliveryMode: 'live',
      provider: 'pending_dispatch',
      cooldownUntil,
      rateLimitKey: userSchoolKey,
    };

    await tx.setDoc('verification_challenges', challengeId, challengeRecord);
    await tx.setDoc(
      'verification_rate_limits',
      userSchoolKey,
      computeNextRateRecord(userSchoolRl, {
        rateKey: userSchoolKey,
        scope: 'user_school',
        uid: cleanUid,
        schoolSlug: cleanSlug,
        now,
        cooldownMs: OTP_RESEND_COOLDOWN_MS,
      })
    );
    await tx.setDoc(
      'verification_rate_limits',
      schoolKey,
      computeNextRateRecord(schoolRl, {
        rateKey: schoolKey,
        scope: 'school',
        uid: null,
        schoolSlug: cleanSlug,
        now,
        cooldownMs: SCHOOL_OTP_BURST_COOLDOWN_MS,
      })
    );
    await tx.setDoc(
      'verification_rate_limits',
      userKey,
      computeNextRateRecord(userRl, {
        rateKey: userKey,
        scope: 'user',
        uid: cleanUid,
        schoolSlug: null,
        now,
        cooldownMs: USER_RAPID_CHALLENGE_COOLDOWN_MS,
      })
    );

    return {
      ok: true as const,
      challengeId,
      code,
      expiresAt,
      cooldownSeconds: Math.ceil(OTP_RESEND_COOLDOWN_MS / 1000),
    };
  });
}

export async function setOtpChallengeDeliveryMode(
  challengeId: string,
  deliveryMode: 'live' | 'sandbox_preview',
  provider: DirectProviderId | string = 'live'
): Promise<void> {
  const adapter = getVerificationPersistenceAdapter();
  await adapter.runTransaction(async (tx) => {
    const rec = await tx.getDoc<PersistentOtpChallengeRecord>(
      'verification_challenges',
      challengeId
    );
    if (!rec) return;
    await tx.updateDoc('verification_challenges', challengeId, {
      deliveryMode,
      provider,
    });
  });
}

export async function deleteOtpChallenge(
  challengeId: string,
  uid?: string,
  schoolSlug?: string
): Promise<void> {
  const adapter = getVerificationPersistenceAdapter();
  await adapter.runTransaction(async (tx) => {
    await tx.deleteDoc('verification_challenges', challengeId);
    if (uid && schoolSlug) {
      const cleanUid = sanitizeFirestoreId(uid);
      const cleanSlug = sanitizeFirestoreId(schoolSlug);
      const userSchoolKey = makeRateLimitKey('user_school', cleanUid, cleanSlug);
      const existingRl = await tx.getDoc<PersistentRateLimitRecord>(
        'verification_rate_limits',
        userSchoolKey
      );
      if (existingRl) {
        await tx.updateDoc('verification_rate_limits', userSchoolKey, {
          cooldownUntil: 0,
          challengesInWindow: Math.max(0, existingRl.challengesInWindow - 1),
        });
      }
    }
  });
}

// ============================================================================
// Part C, Part D, Part F: Atomic OTP Verification & Persistent Proof Creation
// ============================================================================

export async function verifyOtpChallenge(params: {
  challengeId: string;
  uid: string;
  schoolSlug: string;
  code: string;
  nowOverride?: number;
}): Promise<
  | {
      ok: true;
      proofId: string;
      proofHash: string;
      channel: 'phone_otp';
      deliveryMode: 'live' | 'sandbox_preview';
      targetMasked: string;
      expiresAt: number;
    }
  | { ok: false; error: string; locked?: boolean; remainingAttempts?: number }
> {
  const now = typeof params.nowOverride === 'number' ? params.nowOverride : Date.now();
  const cleanUid = sanitizeFirestoreId(params.uid);
  const cleanSlug = sanitizeFirestoreId(params.schoolSlug);
  const cleanChallengeId = (params.challengeId || '').trim();

  if (!cleanChallengeId) {
    return {
      ok: false,
      error: 'Verification challenge ID is required.',
    };
  }

  const cleanCode = (params.code || '').replace(/\D/g, '');
  if (cleanCode.length !== 6) {
    return { ok: false, error: 'Please enter the full 6-digit verification code.' };
  }

  const adapter = getVerificationPersistenceAdapter();
  const userSchoolKey = makeRateLimitKey('user_school', cleanUid, cleanSlug);

  return await adapter.runTransaction(async (tx) => {
    const record = await tx.getDoc<PersistentOtpChallengeRecord>(
      'verification_challenges',
      cleanChallengeId
    );
    if (!record) {
      return {
        ok: false as const,
        error: 'Verification code expired or not found. Please request a new code.',
      };
    }

    if (record.uid !== cleanUid || record.schoolSlug !== cleanSlug) {
      return {
        ok: false as const,
        error: 'Verification challenge does not match this account or preschool.',
      };
    }

    if (record.deliveryMode === 'sandbox_preview' && !isSandboxOtpAllowed()) {
      await tx.deleteDoc('verification_challenges', cleanChallengeId);
      return {
        ok: false as const,
        error: 'Sandbox OTP challenges are disabled in production.',
      };
    }

    if (record.consumed) {
      return {
        ok: false as const,
        error: 'This verification code has already been used.',
      };
    }

    if (now > record.expiresAt) {
      return {
        ok: false as const,
        error: 'Verification code has expired. Please request a new 6-digit code.',
      };
    }

    const userSchoolRl = await tx.getDoc<PersistentRateLimitRecord>(
      'verification_rate_limits',
      userSchoolKey
    );
    if (userSchoolRl?.lockedUntil && now < userSchoolRl.lockedUntil) {
      return {
        ok: false as const,
        error: 'Too many failed attempts. Please wait before trying again.',
        locked: true,
        remainingAttempts: 0,
      };
    }

    if (record.attemptCount >= record.maxAttempts) {
      return {
        ok: false as const,
        error: 'Too many failed attempts. Please request a fresh verification code.',
        locked: true,
        remainingAttempts: 0,
      };
    }

    const candidateHash = hmacSha256(
      `otp_v1:${record.challengeId}:${cleanUid}:${cleanSlug}:phone_otp:${cleanCode}`
    );

    if (!timingSafeHexEqual(candidateHash, record.codeHash)) {
      const nextAttempts = record.attemptCount + 1;
      const remaining = Math.max(0, record.maxAttempts - nextAttempts);
      await tx.updateDoc('verification_challenges', cleanChallengeId, {
        attemptCount: nextAttempts,
      });

      if (userSchoolRl) {
        const windowExpired = now - userSchoolRl.windowStartedAt >= RATE_LIMIT_WINDOW_MS;
        const nextFailedInWindow = windowExpired ? 1 : userSchoolRl.failedAttemptsInWindow + 1;
        const shouldLockout = nextFailedInWindow >= MAX_FAILED_ATTEMPTS_PER_USER_SCHOOL_WINDOW;
        await tx.updateDoc('verification_rate_limits', userSchoolKey, {
          windowStartedAt: windowExpired ? now : userSchoolRl.windowStartedAt,
          failedAttemptsInWindow: nextFailedInWindow,
          lockedUntil: shouldLockout ? now + BRUTE_FORCE_LOCKOUT_MS : userSchoolRl.lockedUntil,
          updatedAt: now,
        });
      }

      return {
        ok: false as const,
        error:
          remaining > 0
            ? `Incorrect code. ${remaining} attempt${remaining === 1 ? '' : 's'} remaining.`
            : 'Too many incorrect attempts. Please request a new verification code.',
        locked: remaining === 0,
        remainingAttempts: remaining,
      };
    }

    // Valid OTP! Atomically mark challenge consumed and create single-use persistent proof
    const effectiveDeliveryMode = record.deliveryMode || 'live';
    const nonce = crypto.randomBytes(16).toString('hex');
    const proofHash = hmacSha256(
      `proof_v1:${cleanUid}:${cleanSlug}:phone_otp:${record.challengeId}:${now}:${nonce}`
    );
    const proofId = proofHash; // 64-char hex ID compatible with verificationProofHash field
    const proofExpiresAt = now + PROOF_TTL_MS;

    const proofRecord: PersistentVerificationProofRecord = {
      proofId,
      proofHash,
      uid: cleanUid,
      schoolSlug: cleanSlug,
      verificationMethod: 'phone_otp',
      challengeId: record.challengeId,
      targetIdentity: record.targetMaskedPhone,
      targetIdentityHash: record.targetPhoneHash,
      verifiedDomain: null,
      maskedTargetPhone: record.targetMaskedPhone,
      deliveryMode: effectiveDeliveryMode,
      verifiedAt: now,
      expiresAt: proofExpiresAt,
      consumed: false,
      consumedAt: null,
      consumedByClaimId: null,
    };

    await tx.updateDoc('verification_challenges', cleanChallengeId, {
      consumed: true,
      consumedAt: now,
      proofId,
    });
    await tx.setDoc('verification_proofs', proofId, proofRecord);

    return {
      ok: true as const,
      proofId,
      proofHash,
      channel: 'phone_otp' as const,
      deliveryMode: effectiveDeliveryMode,
      targetMasked: record.targetMaskedPhone,
      expiresAt: proofExpiresAt,
    };
  });
}

export async function issueVerificationProof(params: {
  uid: string;
  schoolSlug: string;
  method: 'domain_match' | 'phone_otp';
  challengeId?: string | null;
  deliveryMode?: 'live' | 'sandbox_preview';
  verifiedDomain?: string;
  maskedTargetPhone?: string;
  nowOverride?: number;
}): Promise<{ proofId: string; proofHash: string; expiresAt: number }> {
  const now = typeof params.nowOverride === 'number' ? params.nowOverride : Date.now();
  const cleanUid = sanitizeFirestoreId(params.uid);
  const cleanSlug = sanitizeFirestoreId(params.schoolSlug);
  const effectiveDeliveryMode = params.deliveryMode || 'live';

  if (effectiveDeliveryMode === 'sandbox_preview' && !isSandboxOtpAllowed()) {
    throw new Error('Cannot issue sandbox verification proof when sandbox mode is disallowed.');
  }

  const nonce = crypto.randomBytes(16).toString('hex');
  const proofHash = hmacSha256(
    `proof_v1:${cleanUid}:${cleanSlug}:${params.method}:${params.challengeId || 'direct'}:${now}:${nonce}`
  );
  const proofId = proofHash;
  const expiresAt = now + PROOF_TTL_MS;
  const targetIdentity =
    params.method === 'domain_match'
      ? (params.verifiedDomain || '').trim().toLowerCase()
      : (params.maskedTargetPhone || '').trim();
  const targetIdentityHash = hmacSha256(`target_v1:${targetIdentity.toLowerCase()}`);

  const proofRecord: PersistentVerificationProofRecord = {
    proofId,
    proofHash,
    uid: cleanUid,
    schoolSlug: cleanSlug,
    verificationMethod: params.method,
    challengeId: params.challengeId || null,
    targetIdentity,
    targetIdentityHash,
    verifiedDomain: params.verifiedDomain ? params.verifiedDomain.trim().toLowerCase() : null,
    maskedTargetPhone: params.maskedTargetPhone ? params.maskedTargetPhone.trim() : null,
    deliveryMode: effectiveDeliveryMode,
    verifiedAt: now,
    expiresAt,
    consumed: false,
    consumedAt: null,
    consumedByClaimId: null,
  };

  const adapter = getVerificationPersistenceAdapter();
  await adapter.runTransaction(async (tx) => {
    await tx.setDoc('verification_proofs', proofId, proofRecord);
  });

  return { proofId, proofHash, expiresAt };
}

/**
 * Authoritatively retrieves and validates persistent server-side verification evidence.
 *
 * Security invariants (Phase 1B Parts C, D, F):
 * - A client-supplied `proofId` / `verificationProofHash` is NEVER trusted on its own.
 * - Even if `proofId` is omitted, the server can independently retrieve active verification
 *   evidence for `(uid, schoolSlug, verificationMethod)` from `verification_proofs`.
 * - For `phone_otp`, also verifies the linked `verification_challenges/{challengeId}` record
 *   to ensure a genuine OTP challenge was completed for the same `(uid, schoolSlug)`.
 */
export async function getAuthoritativeVerificationEvidence(params: {
  uid: string;
  schoolSlug: string;
  verificationMethod: 'phone_otp' | 'domain_match';
  proofId?: string | null;
  nowOverride?: number;
}): Promise<
  | {
      valid: true;
      proof: PersistentVerificationProofRecord;
      challenge: PersistentOtpChallengeRecord | null;
    }
  | {
      valid: false;
      reason: string;
    }
> {
  const now = typeof params.nowOverride === 'number' ? params.nowOverride : Date.now();
  const cleanUid = sanitizeFirestoreId(params.uid);
  const cleanSlug = sanitizeFirestoreId(params.schoolSlug);
  const adapter = getVerificationPersistenceAdapter();

  let candidateProof: PersistentVerificationProofRecord | null = null;
  const trimmedProofId = (params.proofId || '').trim();

  if (trimmedProofId) {
    candidateProof = await adapter.getDoc<PersistentVerificationProofRecord>(
      'verification_proofs',
      trimmedProofId
    );
    if (!candidateProof) {
      return {
        valid: false,
        reason: 'Verification proof record was not found in server-controlled storage.',
      };
    }
  } else {
    const unconsumed = await adapter.findUnconsumedProofs({
      uid: cleanUid,
      schoolSlug: cleanSlug,
      verificationMethod: params.verificationMethod,
    });
    candidateProof = unconsumed[0] || null;
    if (!candidateProof) {
      return {
        valid: false,
        reason: `No active server-side ${params.verificationMethod} verification record exists for this user and school.`,
      };
    }
  }

  if (candidateProof.uid !== cleanUid || candidateProof.schoolSlug !== cleanSlug) {
    return {
      valid: false,
      reason: 'Verification proof does not belong to this authenticated claimant or school.',
    };
  }

  if (candidateProof.verificationMethod !== params.verificationMethod) {
    return {
      valid: false,
      reason: `Verification proof method (${candidateProof.verificationMethod}) does not match required method (${params.verificationMethod}).`,
    };
  }

  if (candidateProof.consumed) {
    return {
      valid: false,
      reason: 'Verification proof has already been consumed and cannot be reused.',
    };
  }

  if (now > candidateProof.expiresAt) {
    return {
      valid: false,
      reason: 'Verification proof has expired. Please complete a fresh verification challenge.',
    };
  }

  if (candidateProof.deliveryMode === 'sandbox_preview' && !isSandboxOtpAllowed()) {
    return {
      valid: false,
      reason: 'Sandbox verification proofs cannot be used as production verification evidence.',
    };
  }

  if (params.verificationMethod === 'phone_otp') {
    if (!candidateProof.challengeId) {
      return {
        valid: false,
        reason: 'Phone OTP proof is missing its bound challengeId.',
      };
    }
    const challenge = await adapter.getDoc<PersistentOtpChallengeRecord>(
      'verification_challenges',
      candidateProof.challengeId
    );
    if (!challenge) {
      return {
        valid: false,
        reason: 'Originating OTP challenge record does not exist in server-controlled storage.',
      };
    }
    if (
      challenge.uid !== cleanUid ||
      challenge.schoolSlug !== cleanSlug ||
      !challenge.consumed ||
      challenge.proofId !== candidateProof.proofId
    ) {
      return {
        valid: false,
        reason: 'Originating OTP challenge binding does not match this verification proof.',
      };
    }
    if (challenge.deliveryMode === 'sandbox_preview' && !isSandboxOtpAllowed()) {
      return {
        valid: false,
        reason: 'Sandbox OTP challenges cannot be used as production verification evidence.',
      };
    }
    return {
      valid: true,
      proof: candidateProof,
      challenge,
    };
  }

  return {
    valid: true,
    proof: candidateProof,
    challenge: null,
  };
}

export async function validateVerificationProof(
  proofHash: string | undefined | null,
  uid: string,
  schoolSlug: string,
  expectedMethod?: 'phone_otp' | 'domain_match'
): Promise<PersistentVerificationProofRecord | null> {
  if (!proofHash) return null;
  const adapter = getVerificationPersistenceAdapter();
  const record = await adapter.getDoc<PersistentVerificationProofRecord>(
    'verification_proofs',
    proofHash.trim()
  );
  if (!record) return null;
  const check = await getAuthoritativeVerificationEvidence({
    uid,
    schoolSlug,
    verificationMethod: expectedMethod || record.verificationMethod,
    proofId: proofHash.trim(),
  });
  return check.valid ? check.proof : null;
}

// ============================================================================
// Part G, Part H, Part I: Server-Authoritative Claim Approval & Ownership Lock
// ============================================================================

export interface ApproveOwnershipClaimInput {
  claimId: string;
  schoolSlug: string;
  actorUid: string;
  actorName: string;
  actorEmail: string;
  actorIsAdmin: boolean;
  reviewNotes?: string;
  proofId?: string | null;
  authoritativeWebsiteUrlOverrideForTests?: string | null;
  nowOverride?: number;
}

export type ApproveOwnershipClaimResult =
  | {
      ok: true;
      claimId: string;
      schoolSlug: string;
      ownerUid: string;
      verificationMethod: VerificationMethod;
      verifiedDomain?: string;
      proofId?: string;
      ownershipRecord: PersistentVerifiedOwnershipDoc;
    }
  | {
      ok: false;
      status: 400 | 401 | 403 | 404 | 409 | 500;
      error: string;
    };

/**
 * Atomically validates server-side verification evidence, consumes single-use proof,
 * approves the ownership claim, creates `verified_ownerships/{schoolSlug}`, and logs
 * the audit event inside a single Firestore transaction.
 */
export async function approveOwnershipClaimServer(
  input: ApproveOwnershipClaimInput
): Promise<ApproveOwnershipClaimResult> {
  const now = typeof input.nowOverride === 'number' ? input.nowOverride : Date.now();
  const cleanClaimId = sanitizeFirestoreId(input.claimId);
  const cleanSlug = sanitizeFirestoreId(input.schoolSlug);
  const cleanActorUid = sanitizeFirestoreId(input.actorUid);
  const trimmedNotes = (input.reviewNotes || '').trim();

  const adapter = getVerificationPersistenceAdapter();

  return await adapter.runTransaction(async (tx) => {
    // 1. Ensure school is not already owned (Part H #1 & Part K #15)
    const existingLock = await tx.getDoc<PersistentVerifiedOwnershipDoc>(
      'verified_ownerships',
      cleanSlug
    );
    if (existingLock) {
      return {
        ok: false as const,
        status: 409 as const,
        error: `Preschool "${cleanSlug}" is already locked to a verified owner.`,
      };
    }

    // 2. Load the pending claim (Part H #3, #4, #5)
    const claim = await tx.getDoc<PersistentOwnershipClaimDoc>('ownership_claims', cleanClaimId);
    if (!claim) {
      return {
        ok: false as const,
        status: 404 as const,
        error: 'Ownership claim not found.',
      };
    }

    if (sanitizeFirestoreId(claim.schoolSlug) !== cleanSlug) {
      return {
        ok: false as const,
        status: 400 as const,
        error: 'Claim schoolSlug does not match the target preschool.',
      };
    }

    if (claim.status !== 'pending_review') {
      return {
        ok: false as const,
        status: 409 as const,
        error: `Ownership claim has already been ${claim.status} and cannot be reused.`,
      };
    }

    const cleanClaimantUid = sanitizeFirestoreId(claim.claimantUid);

    // Caller must either be a Platform Admin or the authenticated claimant themselves (for phone_otp / domain_match)
    if (!input.actorIsAdmin && cleanActorUid !== cleanClaimantUid) {
      return {
        ok: false as const,
        status: 403 as const,
        error: 'You are not authorized to approve a claim belonging to another user.',
      };
    }

    let resolvedMethod: VerificationMethod = claim.verificationMethod;
    let resolvedDomain: string | undefined;
    let consumedProofId: string | undefined;

    // 3. Validate verification evidence strictly by method (Part G & Part I)
    if (claim.verificationMethod === 'phone_otp') {
      // Retrieve persistent proof from verification_proofs inside the transaction
      let proof: PersistentVerificationProofRecord | null = null;
      const candidateProofId = (input.proofId || claim.verificationProofHash || '').trim();

      if (candidateProofId) {
        proof = await tx.getDoc<PersistentVerificationProofRecord>(
          'verification_proofs',
          candidateProofId
        );
      }
      if (!proof) {
        const unconsumed = await tx.findUnconsumedProofs({
          uid: cleanClaimantUid,
          schoolSlug: cleanSlug,
          verificationMethod: 'phone_otp',
        });
        proof = unconsumed[0] || null;
      }

      if (!proof) {
        return {
          ok: false as const,
          status: 403 as const,
          error:
            'Cannot approve phone_otp claim: No persistent server-side OTP verification evidence exists for this claimant and preschool.',
        };
      }

      if (
        proof.uid !== cleanClaimantUid ||
        proof.schoolSlug !== cleanSlug ||
        proof.verificationMethod !== 'phone_otp'
      ) {
        return {
          ok: false as const,
          status: 403 as const,
          error:
            'Cannot approve phone_otp claim: Verification evidence does not match the claimant UID, schoolSlug, or phone_otp method.',
        };
      }

      if (proof.consumed) {
        return {
          ok: false as const,
          status: 409 as const,
          error: 'Cannot approve phone_otp claim: Verification proof has already been consumed.',
        };
      }

      if (now > proof.expiresAt) {
        return {
          ok: false as const,
          status: 403 as const,
          error:
            'Cannot approve phone_otp claim: Persistent OTP verification evidence has expired.',
        };
      }

      if (proof.deliveryMode === 'sandbox_preview' && !isSandboxOtpAllowed()) {
        return {
          ok: false as const,
          status: 403 as const,
          error: 'Sandbox OTP proofs cannot be used for production ownership approval.',
        };
      }

      if (!proof.challengeId) {
        return {
          ok: false as const,
          status: 403 as const,
          error: 'Phone OTP proof is missing its originating challenge reference.',
        };
      }

      const challenge = await tx.getDoc<PersistentOtpChallengeRecord>(
        'verification_challenges',
        proof.challengeId
      );
      if (
        !challenge ||
        challenge.uid !== cleanClaimantUid ||
        challenge.schoolSlug !== cleanSlug ||
        !challenge.consumed ||
        challenge.proofId !== proof.proofId
      ) {
        return {
          ok: false as const,
          status: 403 as const,
          error:
            'Cannot approve phone_otp claim: Originating OTP challenge could not be verified in server storage.',
        };
      }

      if (challenge.deliveryMode === 'sandbox_preview' && !isSandboxOtpAllowed()) {
        return {
          ok: false as const,
          status: 403 as const,
          error: 'Sandbox OTP challenges cannot be used for production ownership approval.',
        };
      }

      // Atomically mark the single-use proof consumed
      await tx.updateDoc('verification_proofs', proof.proofId, {
        consumed: true,
        consumedAt: now,
        consumedByClaimId: cleanClaimId,
      });

      resolvedMethod = 'phone_otp';
      consumedProofId = proof.proofId;
    } else if (claim.verificationMethod === 'domain_match') {
      // Authoritative server-side domain check (never trust client-supplied verifiedDomain or proofHash)
      const directorySchool = loadAllPreschools().find(
        (s) => (s.slug || s.id) === cleanSlug || s.id === cleanSlug
      );
      const authoritativeWebsite =
        process.env.NODE_ENV !== 'production' &&
        input.authoritativeWebsiteUrlOverrideForTests !== undefined
          ? input.authoritativeWebsiteUrlOverrideForTests
          : directorySchool?.websiteUrl || null;

      const officialDomain = extractOfficialSchoolDomain(authoritativeWebsite);
      const domainCheck = isOfficialEmailDomainMatch(
        claim.claimantEmail,
        authoritativeWebsite,
        claim.verifiedDomain || null
      );

      if (!officialDomain || !domainCheck.matched || domainCheck.isWebmail) {
        return {
          ok: false as const,
          status: 403 as const,
          error: `Domain verification failed: Claimant email (${claim.claimantEmail}) does not match the school's authoritative domain (${
            officialDomain ? '@' + officialDomain : 'no official website on file'
          }).`,
        };
      }

      // If a persistent domain_match proof record exists, mark it consumed as well
      const candidateProofId = (input.proofId || claim.verificationProofHash || '').trim();
      if (candidateProofId) {
        const existingProof = await tx.getDoc<PersistentVerificationProofRecord>(
          'verification_proofs',
          candidateProofId
        );
        if (
          existingProof &&
          existingProof.uid === cleanClaimantUid &&
          existingProof.schoolSlug === cleanSlug &&
          existingProof.verificationMethod === 'domain_match' &&
          !existingProof.consumed
        ) {
          await tx.updateDoc('verification_proofs', existingProof.proofId, {
            consumed: true,
            consumedAt: now,
            consumedByClaimId: cleanClaimId,
          });
          consumedProofId = existingProof.proofId;
        }
      }

      resolvedMethod = 'domain_match';
      resolvedDomain = officialDomain;
    } else if (claim.verificationMethod === 'admin_document_review') {
      // Manual document review strictly requires a Platform Admin and documentary evidence
      if (!input.actorIsAdmin) {
        return {
          ok: false as const,
          status: 403 as const,
          error: 'Only a verified Platform Administrator can approve a manual document review claim.',
        };
      }
      if (trimmedNotes.length < 10) {
        return {
          ok: false as const,
          status: 400 as const,
          error:
            'Administrator review notes (minimum 10 characters) are required to approve a manual document claim.',
        };
      }
      const hasManualIds = Boolean(
        (claim.dsdNumber && claim.dsdNumber.trim().length >= 3) ||
          (claim.npoNumber && claim.npoNumber.trim().length >= 3) ||
          (claim.cipcNumber && claim.cipcNumber.trim().length >= 3)
      );
      const hasManualNotes = Boolean(claim.proofNotes && claim.proofNotes.trim().length >= 10);
      if (!hasManualIds && !hasManualNotes) {
        return {
          ok: false as const,
          status: 400 as const,
          error:
            'Cannot approve manual document claim without DSD/NPO/CIPC registration numbers or supporting proof notes.',
        };
      }
      resolvedMethod = 'admin_document_review';
    } else {
      return {
        ok: false as const,
        status: 400 as const,
        error: 'Unsupported verification method.',
      };
    }

    const effectiveNotes =
      trimmedNotes ||
      (resolvedMethod === 'phone_otp'
        ? `Server-verified listed phone OTP proof (${consumedProofId}).`
        : `Server-verified official domain match (@${resolvedDomain}).`);

    const ownershipDoc: PersistentVerifiedOwnershipDoc = {
      schoolSlug: cleanSlug,
      schoolName: truncateString(claim.schoolName, 160),
      ownerUid: cleanClaimantUid,
      ownerDisplayName: truncateString(claim.claimantName, 120),
      ownerRole: truncateString(claim.claimantRole, 80),
      verificationMethod: resolvedMethod,
      sourceClaimId: cleanClaimId,
      lockStatus: 'locked',
      city: truncateString(claim.city, 100),
      province: truncateString(claim.province, 80),
      npoNumber: truncateString(claim.npoNumber, 64),
      publicContactPhone: truncateString(claim.claimantPhone, 32),
      publicContactEmail: truncateString(claim.claimantEmail, 200),
      verifiedAt: 'SERVER_TIMESTAMP',
      updatedAt: 'SERVER_TIMESTAMP',
    };
    if (resolvedMethod === 'domain_match' && resolvedDomain) {
      ownershipDoc.verifiedDomain = truncateString(resolvedDomain, 160);
    }
    if (consumedProofId) {
      ownershipDoc.verificationProofHash = truncateString(consumedProofId, 64);
    }

    const logId = sanitizeFirestoreId(
      `log_${now}_${crypto.randomBytes(6).toString('hex')}`
    );
    const auditDoc: PersistentAuditLogDoc = {
      logId,
      schoolSlug: cleanSlug,
      schoolName: truncateString(claim.schoolName, 160),
      action: input.actorIsAdmin ? 'claim_approved' : 'claim_auto_verified',
      actorUid: cleanActorUid,
      actorName: truncateString(input.actorName, 120),
      details: truncateString(
        `Approved ownership claim ${cleanClaimId} for ${claim.claimantName} (authoritative server method: ${resolvedMethod}${
          resolvedDomain ? ` @${resolvedDomain}` : ''
        }${consumedProofId ? `, proof: ${consumedProofId.slice(0, 12)}...` : ''}). Notes: ${effectiveNotes}`,
        600
      ),
      createdAt: 'SERVER_TIMESTAMP',
    };

    await tx.updateDoc('ownership_claims', cleanClaimId, {
      status: 'approved',
      reviewNotes: truncateString(effectiveNotes, 1000),
      reviewedBy: cleanActorUid,
      updatedAt: 'SERVER_TIMESTAMP',
    });
    await tx.setDoc('verified_ownerships', cleanSlug, ownershipDoc);
    await tx.setDoc('verification_audit_logs', logId, auditDoc);

    return {
      ok: true as const,
      claimId: cleanClaimId,
      schoolSlug: cleanSlug,
      ownerUid: cleanClaimantUid,
      verificationMethod: resolvedMethod,
      verifiedDomain: resolvedDomain,
      proofId: consumedProofId,
      ownershipRecord: ownershipDoc,
    };
  });
}

/**
 * Dispatches OTP via configured direct providers (Meta WhatsApp, Twilio, Clickatell).
 * Fails closed in production when no live provider keys are configured.
 */
export async function dispatchOtpCode(params: {
  channel: 'phone_otp';
  targetRaw: string;
  schoolName: string;
  code: string;
  preferredChannel?: 'whatsapp' | 'sms';
}): Promise<DispatchOtpResult> {
  return dispatchPhoneOtpDirect({
    toE164: params.targetRaw,
    schoolName: params.schoolName,
    code: params.code,
    preferredChannel: params.preferredChannel,
  });
}
