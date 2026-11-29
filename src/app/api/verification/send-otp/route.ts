import { NextRequest, NextResponse } from 'next/server';
import { loadAllPreschools } from '@/lib/preschool-pool';
import { maskPhoneNumber, normalizeSaPhoneNumber } from '@/lib/ownership-verification';
import {
  isPhoneOtpDispatchAvailable,
  isSandboxOtpAllowed,
} from '@/lib/otp-providers';
import {
  createOtpChallenge,
  deleteOtpChallenge,
  dispatchOtpCode,
  PrivilegedFirestorePermissionError,
  setOtpChallengeDeliveryMode,
  verifyFirebaseBearerToken,
} from '@/lib/server-verification-store';

export async function POST(req: NextRequest) {
  try {
    const caller = await verifyFirebaseBearerToken(req.headers.get('authorization'));
    if (!caller || !caller.emailVerified) {
      return NextResponse.json(
        { error: 'Please sign in with a verified Google account before requesting a verification code.' },
        { status: 401 }
      );
    }

    const body = await req.json();
    const schoolSlug = typeof body?.schoolSlug === 'string' ? body.schoolSlug.trim() : '';
    if (!schoolSlug) {
      return NextResponse.json({ error: 'Preschool slug is required.' }, { status: 400 });
    }

    // Fail closed immediately if no live SMS/WhatsApp provider is configured and dev sandbox is not explicitly enabled
    if (!isPhoneOtpDispatchAvailable()) {
      return NextResponse.json(
        {
          error:
            'Live phone OTP verification is currently unavailable because no SMS or WhatsApp provider is configured on the server. Please verify via Official Domain or Manual Document Review.',
        },
        { status: 503 }
      );
    }

    // Always look up the authoritative phone number from the directory pool (never trust client-supplied phone)
    const authoritative = loadAllPreschools().find(
      (s) => (s.slug || s.id) === schoolSlug || s.id === schoolSlug
    );
    if (!authoritative) {
      return NextResponse.json(
        { error: 'This preschool was not found in the authoritative directory. Please use Manual Document Review.' },
        { status: 404 }
      );
    }

    const normalizedPhone = normalizeSaPhoneNumber(authoritative.phone);
    const maskedPhone = maskPhoneNumber(authoritative.phone);
    if (!normalizedPhone || !maskedPhone) {
      return NextResponse.json(
        { error: 'This preschool has no valid public phone number on file. Please use Official Domain or Document Review.' },
        { status: 400 }
      );
    }

    const created = await createOtpChallenge({
      uid: caller.uid,
      schoolSlug,
      channel: 'phone_otp',
      targetRaw: normalizedPhone,
      targetMasked: maskedPhone,
    });

    if (!created.ok) {
      return NextResponse.json(
        { error: created.error, retryAfterSeconds: created.retryAfterSeconds },
        { status: 429 }
      );
    }

    const preferredChannel =
      body?.preferredChannel === 'sms' || body?.preferredChannel === 'whatsapp'
        ? body.preferredChannel
        : undefined;

    const delivery = await dispatchOtpCode({
      channel: 'phone_otp',
      targetRaw: normalizedPhone,
      schoolName: authoritative.name || schoolSlug,
      code: created.code,
      preferredChannel,
    });

    if (!delivery.ok) {
      // Purge undelivered challenge from persistent storage
      await deleteOtpChallenge(created.challengeId, caller.uid, schoolSlug);
      return NextResponse.json(
        {
          error:
            delivery.error ||
            'Could not deliver the verification message via the configured messaging provider.',
          provider: delivery.provider,
        },
        { status: delivery.provider === 'sandbox_preview' ? 503 : 502 }
      );
    }

    await setOtpChallengeDeliveryMode(
      created.challengeId,
      delivery.deliveryMode,
      delivery.provider
    );

    // Defense-in-depth: NEVER serialize sandboxPreviewCode in production or without explicit dev opt-in
    const includeDevSandboxCode =
      process.env.NODE_ENV !== 'production' &&
      isSandboxOtpAllowed() &&
      delivery.deliveryMode === 'sandbox_preview';

    return NextResponse.json({
      success: true,
      challengeId: created.challengeId,
      maskedPhone,
      expiresAt: created.expiresAt,
      cooldownSeconds: created.cooldownSeconds,
      deliveryMode: includeDevSandboxCode ? 'sandbox_preview' : 'live',
      provider: delivery.provider,
      providerLabel: delivery.providerLabel,
      providerNote: delivery.providerNote,
      ...(includeDevSandboxCode ? { sandboxPreviewCode: created.code } : {}),
    });
  } catch (err) {
    if (err instanceof PrivilegedFirestorePermissionError) {
      return NextResponse.json(
        {
          error:
            'Persistent server-side OTP storage is currently unavailable because the server runtime lacks Firestore IAM write permissions (roles/datastore.user). Failing closed.',
          code: err.code,
        },
        { status: 503 }
      );
    }
    console.error('[/api/verification/send-otp] error:', err);
    return NextResponse.json(
      { error: 'Failed to generate verification code. Please try again.' },
      { status: 500 }
    );
  }
}
