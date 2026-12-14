import { createClientFromRequest } from 'npm:@base44/sdk@0.8.51';

Deno.serve(async (req) => {
    try {
        const base44 = createClientFromRequest(req);

        if (req.method !== "POST") {
            return Response.json({ error: 'Method not allowed' }, { status: 405 });
        }

        const body = await req.json();
        const { phone, code } = body;

        if (!phone || !code) {
            return Response.json({ error: 'Phone number and OTP code required' }, { status: 400 });
        }

        // 1. MSG91 credentials
        const authKey = Deno.env.get("MSG91_AUTH_KEY");
        if (!authKey) {
            return Response.json({ error: 'MSG91 credentials not configured in server.' }, { status: 500 });
        }

        // 2. Dev/test bypass: fixed OTP for a specific number (skip MSG91)
        const isDevPhone = ["9110293526", "6363548195", "9845470919", "9601562215", "8160535340"].some(num =>
            phone.replace(/\D/g, "").endsWith(num)
        );
        if (isDevPhone && code === "1234") {
            // Skip MSG91 verification, proceed directly to user lookup
        } else {
            const mobile = phone.replace(/^\+/, "");

            // 3. Verify the OTP code with MSG91 (authkey goes in the header)
            const verifyUrl = `https://control.msg91.com/api/v5/otp/verify?otp=${encodeURIComponent(code)}&mobile=${encodeURIComponent(mobile)}`;
            const resp = await fetch(verifyUrl, {
                method: "GET",
                headers: {
                    "authkey": authKey,
                    "accept": "application/json",
                },
            });
            const data = await resp.json().catch(() => ({}));

            if (!resp.ok || data.type !== "success") {
                return Response.json({ error: data.message || 'Invalid or expired OTP. Please try again.' }, { status: 400 });
            }
        }

        // 4. Find the user.
        //    Phone may be stored with or without the +91 country code, or with
        //    stray spaces/dashes, so try the exact value, then the last 10
        //    digits, then a digits-only normalized match.
        const normalizedDigits = phone.replace(/\D/g, "").slice(-10);
        let users = await base44.asServiceRole.entities.User.filter({ phone });
        if (users.length === 0 && normalizedDigits.length === 10) {
            users = await base44.asServiceRole.entities.User.filter({ phone: normalizedDigits });
        }
        if (users.length === 0 && normalizedDigits.length === 10) {
            // Match by last-10-digits using regex — avoids fetching all users
            users = await base44.asServiceRole.entities.User.filter({ phone: { $regex: normalizedDigits + "$" } });
        }
        if (users.length === 0) {
            return Response.json({ error: 'User not found' }, { status: 404 });
        }

        // 4b. One number, several accounts (family members sharing a number,
        //     or a number that was entered on two records). Never guess who is
        //     signing in — that is what made two patients' details overlap.
        //     Return a short-lived challenge and let the person pick their own
        //     account on the login screen.
        if (users.length > 1) {
            const mask = (email) => {
                const [local = "", domain = ""] = String(email || "").split("@");
                const head = local.slice(0, 3);
                const tail = local.length > 4 ? local.slice(-2) : "";
                return `${head}…${tail}@${domain}`;
            };
            const challenge = await base44.asServiceRole.entities.LoginChallenge.create({
                token: crypto.randomUUID(),
                candidate_ids: users.map((u) => u.id),
                expires_at: new Date(Date.now() + 10 * 60 * 1000).toISOString(),
                is_used: false,
            });
            return Response.json({
                multiple_accounts: true,
                challenge_token: challenge.token,
                accounts: users.map((u) => ({
                    id: u.id,
                    name: u.display_name || u.full_name || "Patient",
                    email_hint: mask(u.email),
                    patient_id: u.patient_id || null,
                })),
            });
        }

        const user = users[0];

        // 5. Persist the verified phone number so the in-app Call button can
        //    reach this user. Keeps the stored value in sync with the number
        //    actually used at login.
        if (user.phone !== phone) {
            await base44.asServiceRole.entities.User.update(user.id, { phone });
        }

        // 6. Issue a session token.
        // Mobile-OTP login cannot mint a real Base44 session token on this plan,
        // so we issue an opaque AdminSession token for ALL users (validated
        // server-side). This persists in localStorage so the user stays logged
        // in across app restarts until the session expires (90 days).
        const expiresAt = new Date(Date.now() + 90 * 24 * 60 * 60 * 1000).toISOString();
        const session = await base44.asServiceRole.entities.AdminSession.create({
            token: crypto.randomUUID(),
            user_id: user.id,
            user_email: user.email,
            role: user.role || "user",
            expires_at: expiresAt,
            is_active: true,
        });

        return Response.json({ success: true, token: session.token, user });

    } catch (error) {
        console.error(error);
        return Response.json({ error: error.message || 'Internal Server Error' }, { status: 500 });
    }
});