import { NextRequest, NextResponse } from 'next/server';
import { upsertCustomPreschool } from '@/lib/preschool-pool';
import {
  approveOwnershipClaimServer,
  PrivilegedFirestorePermissionError,
  verifyFirebaseBearerToken,
} from '@/lib/server-verification-store';

export async function POST(req: NextRequest) {
  try {
    const caller = await verifyFirebaseBearerToken(req.headers.get('authorization'));
    if (!caller || !caller.emailVerified) {
      return NextResponse.json(
        { error: 'Unauthorized: Sign in with a verified account to approve an ownership claim.' },
        { status: 401 }
      );
    }

    const body = await req.json();
    const claimId = typeof body?.claimId === 'string' ? body.claimId.trim() : '';
    const schoolSlug = typeof body?.schoolSlug === 'string' ? body.schoolSlug.trim() : '';
    const reviewNotes = typeof body?.reviewNotes === 'string' ? body.reviewNotes.trim() : '';
    const proofId = typeof body?.proofId === 'string' ? body.proofId.trim() : undefined;

    if (!claimId || !schoolSlug) {
      return NextResponse.json(
        { error: 'claimId and schoolSlug are required.' },
        { status: 400 }
      );
    }

    const result = await approveOwnershipClaimServer({
      claimId,
      schoolSlug,
      actorUid: caller.uid,
      actorName: caller.displayName,
      actorEmail: caller.email,
      actorIsAdmin: caller.isAdmin,
      reviewNotes,
      proofId,
    });

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error },
        { status: result.status }
      );
    }

    // Synchronize locked ownership into the server directory pool
    upsertCustomPreschool({
      slug: result.schoolSlug,
      id: result.schoolSlug,
      name: result.ownershipRecord.schoolName,
      city: result.ownershipRecord.city,
      province: result.ownershipRecord.province as any,
      phone: result.ownershipRecord.publicContactPhone || '',
      email: result.ownershipRecord.publicContactEmail || '',
      npoNumber: result.ownershipRecord.npoNumber,
      principal: `${result.ownershipRecord.ownerDisplayName} (${result.ownershipRecord.ownerRole})`,
      ownerUid: result.ownerUid,
      verificationMethod: result.verificationMethod,
      lockStatus: 'locked',
      isClaimed: true,
      isVerified: true,
    });

    return NextResponse.json({
      success: true,
      claimId: result.claimId,
      schoolSlug: result.schoolSlug,
      ownerUid: result.ownerUid,
      verificationMethod: result.verificationMethod,
      verifiedDomain: result.verifiedDomain,
      proofId: result.proofId,
    });
  } catch (err) {
    if (err instanceof PrivilegedFirestorePermissionError) {
      return NextResponse.json(
        {
          error:
            'Server-side ownership lock creation failed because the runtime service account lacks Firestore IAM permissions (roles/datastore.user). Refusing to fall back to client-side lock creation.',
          code: err.code,
        },
        { status: 503 }
      );
    }
    console.error('[/api/verification/approve-claim] error:', err);
    return NextResponse.json(
      { error: 'Failed to approve ownership claim on server.' },
      { status: 500 }
    );
  }
}
