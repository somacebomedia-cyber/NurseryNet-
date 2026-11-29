import { NextRequest, NextResponse } from 'next/server';
import { removeCustomPreschoolBySlug, upsertCustomPreschool } from '@/lib/preschool-pool';
import {
  getVerificationPersistenceAdapter,
  type PersistentVerifiedOwnershipDoc,
  PrivilegedFirestorePermissionError,
  validateVerificationProof,
  verifyFirebaseBearerToken,
} from '@/lib/server-verification-store';
import { sanitizeFirestoreId } from '@/lib/ownership-verification';

export async function POST(req: NextRequest) {
  try {
    const caller = await verifyFirebaseBearerToken(req.headers.get('authorization'));
    if (!caller || !caller.emailVerified) {
      return NextResponse.json(
        { error: 'Unauthorized: Sign in with a verified account to update a claimed preschool listing.' },
        { status: 401 }
      );
    }

    const body = await req.json();
    const {
      nurserySlug,
      previousSlug,
      previousName,
      nurseryName,
      ownerName,
      ownerEmail,
      ownerPhone,
      role,
      verificationMethod,
      verificationProofHash,
      preschoolData,
      ownerUidOverride,
    } = body || {};

    if (!nurserySlug || typeof nurserySlug !== 'string') {
      return NextResponse.json(
        { error: 'Preschool identifier is required.' },
        { status: 400 }
      );
    }

    const cleanSlug = sanitizeFirestoreId(nurserySlug);
    const adapter = getVerificationPersistenceAdapter();

    let existingLock: PersistentVerifiedOwnershipDoc | null = null;
    try {
      existingLock = await adapter.getDoc<PersistentVerifiedOwnershipDoc>(
        'verified_ownerships',
        cleanSlug
      );
    } catch (err) {
      if (!(err instanceof PrivilegedFirestorePermissionError) || !caller.isAdmin) {
        throw err;
      }
    }

    let validProof = null;
    if (verificationProofHash && typeof verificationProofHash === 'string') {
      try {
        validProof = await validateVerificationProof(
          verificationProofHash,
          caller.uid,
          cleanSlug
        );
      } catch (err) {
        if (!(err instanceof PrivilegedFirestorePermissionError) || !caller.isAdmin) {
          throw err;
        }
      }
    }

    // Authorization gate:
    // 1. Platform Admin can publish approved manual claims or ownership transfers.
    // 2. Already-verified owner of this slug in verified_ownerships can publish listing edits.
    // 3. New claim must present a valid persistent server-stored verification proof bound to (caller.uid, cleanSlug).
    const isExistingOwner = Boolean(existingLock && existingLock.ownerUid === caller.uid);

    if (!caller.isAdmin && !isExistingOwner && !validProof) {
      return NextResponse.json(
        {
          error:
            existingLock && existingLock.ownerUid !== caller.uid
              ? 'This preschool listing is locked to another verified owner. Please submit an Ownership Dispute if you represent this school.'
              : 'Authoritative server verification proof required. Complete Official Domain Match, Listed Phone OTP, or wait for Admin approval before publishing.',
        },
        { status: 403 }
      );
    }

    const effectiveOwnerUid =
      caller.isAdmin && typeof ownerUidOverride === 'string' && ownerUidOverride.trim()
        ? ownerUidOverride.trim()
        : existingLock?.ownerUid || caller.uid;

    const resolvedMethod =
      validProof?.verificationMethod ||
      existingLock?.verificationMethod ||
      (caller.isAdmin && verificationMethod ? verificationMethod : 'admin_document_review');

    let savedPreschool: any = null;
    if (preschoolData && typeof preschoolData === 'object') {
      savedPreschool = upsertCustomPreschool(
        {
          ...preschoolData,
          slug: cleanSlug,
          id: cleanSlug,
          previousSlug,
          previousName,
          replaceAllForOwner: false,
          name: preschoolData.name || nurseryName || cleanSlug,
          phone: preschoolData.phone || ownerPhone || '',
          email: preschoolData.email || ownerEmail || '',
          principal: ownerName
            ? `${ownerName} (${role || 'Owner / Principal'})`
            : preschoolData.principal || 'Verified Principal',
          ownerUid: effectiveOwnerUid,
          verificationMethod: resolvedMethod,
          lockStatus: 'locked',
          isClaimed: true,
          isVerified: true,
        },
        previousSlug
      );
    }

    return NextResponse.json(
      {
        success: true,
        status: 'approved',
        ownerUid: effectiveOwnerUid,
        preschool: savedPreschool,
        message: 'Verified ownership listing synchronized.',
      },
      { status: 200 }
    );
  } catch (err) {
    if (err instanceof PrivilegedFirestorePermissionError) {
      return NextResponse.json(
        {
          error:
            'Server-side ownership verification check failed because the runtime service account lacks Firestore IAM permissions (roles/datastore.user). Failing closed.',
          code: err.code,
        },
        { status: 503 }
      );
    }
    console.error('[/api/claim] error:', err);
    return NextResponse.json({ error: 'Failed to process verified listing update.' }, { status: 500 });
  }
}

export async function DELETE(req: NextRequest) {
  try {
    const caller = await verifyFirebaseBearerToken(req.headers.get('authorization'));
    if (!caller || !caller.emailVerified) {
      return NextResponse.json({ error: 'Unauthorized.' }, { status: 401 });
    }

    const { searchParams } = new URL(req.url);
    const slug = searchParams.get('slug');
    if (!slug) {
      return NextResponse.json({ error: 'Slug is required.' }, { status: 400 });
    }

    const cleanSlug = sanitizeFirestoreId(slug);
    const adapter = getVerificationPersistenceAdapter();

    let existingLock: PersistentVerifiedOwnershipDoc | null = null;
    try {
      existingLock = await adapter.getDoc<PersistentVerifiedOwnershipDoc>(
        'verified_ownerships',
        cleanSlug
      );
    } catch (err) {
      if (!(err instanceof PrivilegedFirestorePermissionError) || !caller.isAdmin) {
        throw err;
      }
    }

    if (!caller.isAdmin && (!existingLock || existingLock.ownerUid !== caller.uid)) {
      return NextResponse.json(
        { error: 'Only a Platform Admin or the verified owner may remove this custom listing.' },
        { status: 403 }
      );
    }

    removeCustomPreschoolBySlug(cleanSlug);
    return NextResponse.json({ success: true, removedSlug: cleanSlug });
  } catch (err) {
    if (err instanceof PrivilegedFirestorePermissionError) {
      return NextResponse.json(
        {
          error:
            'Server-side ownership check failed because the runtime service account lacks Firestore IAM permissions (roles/datastore.user).',
          code: err.code,
        },
        { status: 503 }
      );
    }
    return NextResponse.json({ error: 'Failed to remove listing.' }, { status: 500 });
  }
}

export async function GET(req: NextRequest) {
  const { searchParams } = new URL(req.url);
  const slug = searchParams.get('slug');

  if (!slug) {
    return NextResponse.json({ error: 'slug query parameter is required.' }, { status: 400 });
  }

  try {
    const cleanSlug = sanitizeFirestoreId(slug);
    const adapter = getVerificationPersistenceAdapter();
    const lock = await adapter.getDoc<PersistentVerifiedOwnershipDoc>(
      'verified_ownerships',
      cleanSlug
    );
    if (!lock) {
      return NextResponse.json({ claimed: false });
    }
    return NextResponse.json({
      claimed: true,
      schoolSlug: lock.schoolSlug,
      verificationMethod: lock.verificationMethod,
      updatedAt: lock.updatedAt,
    });
  } catch (err) {
    if (err instanceof PrivilegedFirestorePermissionError) {
      return NextResponse.json(
        { claimed: false, persistentStoreUnavailable: true },
        { status: 503 }
      );
    }
    return NextResponse.json({ claimed: false }, { status: 500 });
  }
}
