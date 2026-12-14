import { createClientFromRequest } from 'npm:@base44/sdk@0.8.51';

// Completes a sign-in that matched more than one account on the same mobile
// number. The person picks the account they own; we issue the session for
// exactly that account so two patients on one number never share a view.

export default async function(req: Request): Promise<Response> {
  try {
    if (req.method !== 'POST') {
      return Response.json({ error: 'Method not allowed' }, { status: 405 });
    }

    const base44 = createClientFromRequest(req);
    const { challengeToken, userId } = await req.json();

    if (!challengeToken || !userId) {
      return Response.json({ error: 'challengeToken and userId are required' }, { status: 400 });
    }

    const found = await base44.asServiceRole.entities.LoginChallenge.filter({
      token: challengeToken,
      is_used: false,
    });
    const challenge = (found?.items || found || [])[0];
    if (!challenge) {
      return Response.json({ error: 'This sign-in has expired. Please request a new OTP.' }, { status: 401 });
    }
    if (new Date(challenge.expires_at) < new Date()) {
      return Response.json({ error: 'This sign-in has expired. Please request a new OTP.' }, { status: 401 });
    }
    if (!(challenge.candidate_ids || []).includes(userId)) {
      return Response.json({ error: 'That account is not part of this sign-in.' }, { status: 403 });
    }

    await base44.asServiceRole.entities.LoginChallenge.update(challenge.id, { is_used: true });

    const userFound = await base44.asServiceRole.entities.User.filter({ id: userId });
    const user = (userFound?.items || userFound || [])[0];
    if (!user) {
      return Response.json({ error: 'User not found' }, { status: 404 });
    }

    const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
    const session = await base44.asServiceRole.entities.AdminSession.create({
      token: crypto.randomUUID(),
      user_id: user.id,
      user_email: user.email,
      role: user.role || 'user',
      expires_at: expiresAt,
      is_active: true,
    });

    return Response.json({ success: true, token: session.token, user });
  } catch (error) {
    console.error(error);
    return Response.json({ error: error.message || 'Internal Server Error' }, { status: 500 });
  }
}