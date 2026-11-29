import { NextRequest, NextResponse } from 'next/server';
import { loadAllPreschools } from '@/lib/preschool-pool';
import {
  extractOfficialSchoolDomain,
  isOfficialEmailDomainMatch,
  maskPhoneNumber,
  normalizeSaPhoneNumber,
} from '@/lib/ownership-verification';
import {
  hasLivePhoneOtpProvider,
  isPhoneOtpDispatchAvailable,
  isSandboxOtpAllowed,
} from '@/lib/otp-providers';
import {
  getAuthoritativeVerificationEvidence,
  PrivilegedFirestorePermissionError,
  verifyFirebaseBearerToken,
} from '@/lib/server-verification-store';

export async function POST(req: NextRequest) {
  try {
    const body = await req.json();
    const schoolSlug = typeof body?.schoolSlug === 'string' ? body.schoolSlug.trim() : '';
    if (!schoolSlug) {
      return NextResponse.json({ error: 'schoolSlug is required.' }, { status: 400 });
    }

    const caller = await verifyFirebaseBearerToken(req.headers.get('authorization'));
    const allSchools = loadAllPreschools();
    const authoritative = allSchools.find(
      (s) => (s.slug || s.id) === schoolSlug || s.id === schoolSlug
    );

    const authoritativeWebsite = authoritative?.websiteUrl || null;
    const authoritativePhone = authoritative?.phone || null;

    const officialDomain = extractOfficialSchoolDomain(authoritativeWebsite);
    const callerDomainCheck = isOfficialEmailDomainMatch(
      caller?.email || null,
      authoritativeWebsite
    );

    // Optional target claimant evaluation (used by Admin verification audit and server-confirmed approval)
    const claimantEmail =
      typeof body?.claimantEmail === 'string' && body.claimantEmail.trim()
        ? body.claimantEmail.trim()
        : caller?.email || null;
    const claimedDomain =
      typeof body?.claimedDomain === 'string' && body.claimedDomain.trim()
        ? body.claimedDomain.trim().toLowerCase()
        : null;
    const claimantDomainCheck = isOfficialEmailDomainMatch(
      claimantEmail,
      authoritativeWebsite,
      claimedDomain
    );
    const matchesAuthoritativeDomain = Boolean(
      officialDomain &&
        !claimantDomainCheck.isWebmail &&
        claimantDomainCheck.matched
    );

    // Server-side persistent OTP evidence check for target claimant (never trusting client proofHash alone)
    const claimantUid =
      caller?.isAdmin && typeof body?.claimantUid === 'string' && body.claimantUid.trim()
        ? body.claimantUid.trim()
        : caller?.uid || null;
    const candidateProofId =
      typeof body?.proofId === 'string' && body.proofId.trim() ? body.proofId.trim() : null;

    let hasValidPersistentOtpProof = false;
    let verifiedOtpProofId: string | null = null;
    let verifiedOtpAt: number | null = null;
    let verifiedOtpExpiresAt: number | null = null;
    let persistentStoreAvailable = true;
    let persistentStoreStatusReason = 'Persistent server verification store checked.';

    if (claimantUid) {
      try {
        const otpEvidence = await getAuthoritativeVerificationEvidence({
          uid: claimantUid,
          schoolSlug,
          verificationMethod: 'phone_otp',
          proofId: candidateProofId,
        });
        if (otpEvidence.valid) {
          hasValidPersistentOtpProof = true;
          verifiedOtpProofId = otpEvidence.proof.proofId;
          verifiedOtpAt = otpEvidence.proof.verifiedAt;
          verifiedOtpExpiresAt = otpEvidence.proof.expiresAt;
          persistentStoreStatusReason = `Server confirmed valid unconsumed phone_otp proof (${otpEvidence.proof.proofId.slice(
            0,
            12
          )}...).`;
        } else {
          persistentStoreStatusReason = otpEvidence.reason;
        }
      } catch (err) {
        if (err instanceof PrivilegedFirestorePermissionError) {
          persistentStoreAvailable = false;
          persistentStoreStatusReason = err.message;
        } else {
          persistentStoreStatusReason = 'Unable to query persistent OTP verification records.';
        }
      }
    }

    const normalizedPhone = normalizeSaPhoneNumber(authoritativePhone);
    const maskedPhone = maskPhoneNumber(authoritativePhone);
    const phoneDispatchAvailable = isPhoneOtpDispatchAvailable();
    const livePhoneConfigured = hasLivePhoneOtpProvider();

    let domainReason = 'This listing does not have an official non-social school website on file.';
    if (officialDomain) {
      if (!caller) {
        domainReason = `Sign in with a verified @${officialDomain} email address for domain verification.`;
      } else if (callerDomainCheck.matched && caller.emailVerified) {
        domainReason = `Your signed-in email (${caller.email}) matches the school's official domain @${officialDomain}.`;
      } else if (callerDomainCheck.isWebmail) {
        domainReason = `Personal webmail accounts (${callerDomainCheck.emailDomain}) cannot verify via domain match. Sign in with an @${officialDomain} email or choose Document Review.`;
      } else {
        domainReason = `Signed-in email domain (${callerDomainCheck.emailDomain || 'none'}) does not match @${officialDomain}.`;
      }
    }

    let phoneReason =
      'No verified public phone number is listed on file for this preschool yet. Use Official Domain or Manual Document Review.';
    if (maskedPhone && normalizedPhone) {
      if (phoneDispatchAvailable) {
        phoneReason = `We can send a 6-digit verification code directly to the official phone number already listed for this school (${maskedPhone}).`;
      } else {
        phoneReason = `Listed phone (${maskedPhone}) is on file, but live SMS/WhatsApp OTP delivery is not configured on this server. Please use Official Domain or Manual Document Review.`;
      }
    }

    return NextResponse.json({
      foundInDirectory: Boolean(authoritative),
      schoolSlug,
      schoolName: authoritative?.name || body?.schoolName || schoolSlug,
      domainMatch: {
        eligible: Boolean(officialDomain),
        canAutoApproveNow: Boolean(officialDomain && caller?.emailVerified && callerDomainCheck.matched),
        officialDomain,
        callerEmail: caller?.email || null,
        isWebmail: callerDomainCheck.isWebmail,
        reason: domainReason,
      },
      claimantDomainVerification: {
        authoritativeDomain: officialDomain,
        checkedEmail: claimantEmail,
        checkedEmailDomain: claimantDomainCheck.emailDomain,
        claimedDomain,
        isWebmail: claimantDomainCheck.isWebmail,
        matchesAuthoritativeDomain,
      },
      claimantPhoneOtpVerification: {
        checkedUid: claimantUid,
        hasValidPersistentProof: hasValidPersistentOtpProof,
        verifiedProofId: verifiedOtpProofId,
        verifiedAt: verifiedOtpAt,
        expiresAt: verifiedOtpExpiresAt,
        persistentStoreAvailable,
        reason: persistentStoreStatusReason,
      },
      phoneOtp: {
        eligible: Boolean(normalizedPhone && maskedPhone && phoneDispatchAvailable),
        hasListedPhoneOnFile: Boolean(normalizedPhone && maskedPhone),
        liveDeliveryConfigured: livePhoneConfigured,
        sandboxOtpAllowed: isSandboxOtpAllowed(),
        maskedPhone,
        reason: phoneReason,
      },
      manualReview: {
        eligible: true,
        dsdRegistrationOnFile: authoritative?.dsdRegistration || null,
        hasNpoOnFile: Boolean(authoritative?.npoNumber),
      },
    });
  } catch (err) {
    console.error('[/api/verification/eligibility] error:', err);
    return NextResponse.json(
      { error: 'Unable to check ownership verification eligibility.' },
      { status: 500 }
    );
  }
}
