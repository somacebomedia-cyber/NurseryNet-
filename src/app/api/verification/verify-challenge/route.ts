import { NextRequest, NextResponse } from 'next/server';
import { loadAllPreschools } from '@/lib/preschool-pool';
import { isOfficialEmailDomainMatch } from '@/lib/ownership-verification';
import {
  getAuthoritativeVerificationEvidence,
  issueVerificationProof,
  PrivilegedFirestorePermissionError,
  verifyFirebaseBearerToken,
  verifyOtpChallenge,
} from '@/lib/server-verification-store';

export async function POST(req: NextRequest) {
  try {
    const caller = await verifyFirebaseBearerToken(req.headers.get('authorization'));
    if (!caller || !caller.emailVerified) {
      return NextResponse.json(
        { error: 'Authentication with a verified account is required.' },
        { status: 401 }
      );
    }

    const body = await req.json();
    const schoolSlug = typeof body?.schoolSlug === 'string' ? body.schoolSlug.trim() : '';
    const method = body?.method;

    if (!schoolSlug || (method !== 'domain_match' && method !== 'phone_otp')) {
      return NextResponse.json(
        { error: 'Valid schoolSlug and verification method are required.' },
        { status: 400 }
      );
    }

    const authoritative = loadAllPreschools().find(
      (s) => (s.slug || s.id) === schoolSlug || s.id === schoolSlug
    );
    if (!authoritative) {
      return NextResponse.json(
        { error: 'Preschool not found in authoritative directory. Please submit Manual Document Review.' },
        { status: 404 }
      );
    }

    if (method === 'domain_match') {
      const check = isOfficialEmailDomainMatch(caller.email, authoritative.websiteUrl);
      if (!check.officialDomain) {
        return NextResponse.json(
          { error: 'This school does not have an eligible official website domain on file.' },
          { status: 400 }
        );
      }
      if (check.isWebmail) {
        return NextResponse.json(
          {
            error: `Consumer email providers (${check.emailDomain}) cannot be used for instant domain verification.`,
          },
          { status: 403 }
        );
      }
      if (!check.matched) {
        return NextResponse.json(
          {
            error: `Your signed-in email (${caller.email}) must match @${check.officialDomain} (or a valid subdomain) to verify via domain match.`,
          },
          { status: 403 }
        );
      }

      const issued = await issueVerificationProof({
        uid: caller.uid,
        schoolSlug,
        method: 'domain_match',
        verifiedDomain: check.officialDomain,
      });

      return NextResponse.json({
        verified: true,
        method: 'domain_match',
        verifiedDomain: check.officialDomain,
        verificationId: issued.proofId,
        verificationProofHash: issued.proofHash,
        expiresAt: issued.expiresAt,
      });
    }

    // method === 'phone_otp'
    const challengeId = typeof body?.challengeId === 'string' ? body.challengeId.trim() : '';
    const code = typeof body?.code === 'string' ? body.code.trim() : '';

    if (!challengeId || !code) {
      return NextResponse.json(
        { error: 'Challenge ID and 6-digit verification code are required.' },
        { status: 400 }
      );
    }

    const result = await verifyOtpChallenge({
      challengeId,
      uid: caller.uid,
      schoolSlug,
      code,
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          verified: false,
          error: result.error,
          locked: result.locked,
          remainingAttempts: result.remainingAttempts,
        },
        { status: 400 }
      );
    }

    return NextResponse.json({
      verified: true,
      method: 'phone_otp',
      maskedTargetPhone: result.targetMasked,
      verificationId: result.proofId,
      verificationProofHash: result.proofHash,
      expiresAt: result.expiresAt,
    });
  } catch (err) {
    if (err instanceof PrivilegedFirestorePermissionError) {
      return NextResponse.json(
        {
          verified: false,
          error:
            'Persistent server-side verification storage is currently unavailable because the server runtime lacks Firestore IAM write permissions (roles/datastore.user). Failing closed.',
          code: err.code,
        },
        { status: 503 }
      );
    }
    console.error('[/api/verification/verify-challenge] error:', err);
    return NextResponse.json(
      { error: 'Verification check failed. Please try again.' },
      { status: 500 }
    );
  }
}

/**
 * Authoritatively answers:
 * "Did authenticated user X genuinely verify control of the authoritative phone/domain for school Y?"
 * directly from persistent server-controlled verification storage.
 */
export async function GET(req: NextRequest) {
  try {
    const caller = await verifyFirebaseBearerToken(req.headers.get('authorization'));
    if (!caller || !caller.emailVerified) {
      return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const schoolSlug = (searchParams.get('schoolSlug') || '').trim();
    const method = searchParams.get('method') === 'domain_match' ? 'domain_match' : 'phone_otp';
    const proofId = searchParams.get('proofId');
    const requestedUid = (searchParams.get('uid') || '').trim();

    if (!schoolSlug) {
      return NextResponse.json({ error: 'schoolSlug is required.' }, { status: 400 });
    }

    // Only a Platform Admin can query verification evidence for another UID
    const targetUid = caller.isAdmin && requestedUid ? requestedUid : caller.uid;

    const evidence = await getAuthoritativeVerificationEvidence({
      uid: targetUid,
      schoolSlug,
      verificationMethod: method,
      proofId,
    });

    if (!evidence.valid) {
      return NextResponse.json({
        verified: false,
        uid: targetUid,
        schoolSlug,
        method,
        reason: evidence.reason,
      });
    }

    return NextResponse.json({
      verified: true,
      uid: evidence.proof.uid,
      schoolSlug: evidence.proof.schoolSlug,
      method: evidence.proof.verificationMethod,
      verificationId: evidence.proof.proofId,
      targetIdentity: evidence.proof.targetIdentity,
      verifiedAt: evidence.proof.verifiedAt,
      expiresAt: evidence.proof.expiresAt,
      consumed: evidence.proof.consumed,
      deliveryMode: evidence.proof.deliveryMode,
    });
  } catch (err) {
    if (err instanceof PrivilegedFirestorePermissionError) {
      return NextResponse.json(
        {
          verified: false,
          error: err.message,
          code: err.code,
        },
        { status: 503 }
      );
    }
    return NextResponse.json(
      { verified: false, error: 'Failed to retrieve authoritative verification evidence.' },
      { status: 500 }
    );
  }
}
