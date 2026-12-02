// admin-password-account
//
// Admin-only. Creates or resets a password-based ("external") account. JWT
// verification stays on: the caller's own session is checked against is_app_admin()
// FIRST, using the caller's JWT, and only after that passes does this function touch
// the service role. The service role key never reaches the frontend — it only ever
// lives in this function's own environment.

import { createClient } from "npm:@supabase/supabase-js@2";

const cors = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const json = (b: unknown, s = 200) =>
  new Response(JSON.stringify(b), { status: s, headers: { ...cors, "Content-Type": "application/json" } });

// The Supabase project's password policy requires at least one character from
// each of these four classes. A purely random draw from the combined alphabet
// can land on, say, zero symbols — which is exactly what the old
// letters+digits-only alphabet here always did, so every generated password
// was guaranteed to fail that policy. Positions 0-3 are overwritten with one
// guaranteed character from each class (using a second batch of random bytes,
// so they're still unpredictable) — the rest stay randomly drawn from the full set.
function tempPassword(len = 16) {
  const lower = "abcdefghijkmnpqrstuvwxyz";
  const upper = "ABCDEFGHJKLMNPQRSTUVWXYZ";
  const digits = "23456789";
  const symbols = "!@#$%^&*()_+-=";
  const all = lower + upper + digits + symbols;
  const bytes = crypto.getRandomValues(new Uint32Array(len));
  const chars = Array.from(bytes, (b) => all[b % all.length]);
  const classBytes = crypto.getRandomValues(new Uint32Array(4));
  chars[0] = lower[classBytes[0] % lower.length];
  chars[1] = upper[classBytes[1] % upper.length];
  chars[2] = digits[classBytes[2] % digits.length];
  chars[3] = symbols[classBytes[3] % symbols.length];
  return chars.join("");
}

Deno.serve(async (req) => {
  // TEMP DIAGNOSTIC — unconditional, proves which deployed version is actually running.
  console.log("admin-password-account build marker", "2026-12-02-v2");
  if (req.method === "OPTIONS") return new Response("ok", { headers: cors });
  if (req.method !== "POST") return json({ error: "Method not allowed" }, 405);

  const auth = req.headers.get("Authorization");
  if (!auth) return json({ error: "Not signed in" }, 401);

  const url = Deno.env.get("SUPABASE_URL")!;
  const caller = createClient(url, Deno.env.get("SUPABASE_ANON_KEY")!, {
    global: { headers: { Authorization: auth } },
  });

  // 1. Gate: the caller must be an approved admin.
  const { data: isAdmin, error: adminErr } = await caller.rpc("is_app_admin");
  if (adminErr || isAdmin !== true) return json({ error: "Admins only" }, 403);

  // 2. Only now use the service role.
  const admin = createClient(url, Deno.env.get("SUPABASE_SERVICE_ROLE_KEY")!, {
    auth: { persistSession: false, autoRefreshToken: false },
  });

  let body: any;
  try { body = await req.json(); } catch { return json({ error: "Bad request" }, 400); }

  if (body.action === "create") {
    const email = String(body.email ?? "").trim().toLowerCase();
    if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) return json({ error: "Invalid email address" }, 400);

    const { data: domains } = await caller.rpc("list_auto_approve_domains");
    const domain = email.split("@")[1];
    if ((domains ?? []).some((d: any) => d.domain === domain)) {
      return json({ error: "This domain signs in with Microsoft. Use an invite instead." }, 400);
    }

    // Admin can type a specific password instead of getting a generated one —
    // still subject to the same Supabase project password policy, so a bad
    // one surfaces createErr.message (e.g. the "one of each character class"
    // requirement) back to the form exactly like any other createUser failure.
    const customPassword = typeof body.password === "string" ? body.password.trim() : "";
    const pw = customPassword || tempPassword();
    // TEMP DIAGNOSTIC — remove once the password-policy mismatch is understood.
    // Never logs the raw password, just enough to prove (or disprove) that it
    // actually satisfies each character class before it's sent to Supabase.
    console.log("tempPassword diagnostic", {
      usedCustomPassword: !!customPassword,
      length: pw.length,
      hasLower: /[a-z]/.test(pw),
      hasUpper: /[A-Z]/.test(pw),
      hasDigit: /[0-9]/.test(pw),
      hasSymbol: /[!@#$%^&*()_+\-=[\]{};'\\:"|<>?,./`~]/.test(pw),
    });
    const { data: created, error: createErr } = await admin.auth.admin.createUser({
      email, password: pw, email_confirm: true,
      app_metadata: { created_via: "platform_admin" },
    });
    if (createErr) {
      console.log("createUser error", { message: createErr.message, status: (createErr as any).status, code: (createErr as any).code, name: createErr.name });
      return json({ error: createErr.message }, 400); // e.g. already registered
    }

    // The trigger has inserted a 'pending' app_users row. Approve with the caller's JWT so is_app_admin() is enforced.
    const { error: apprErr } = await caller.rpc("approve_user", {
      p_user: created.user.id, p_assignments: body.assignments ?? {},
    });
    if (apprErr) {
      await admin.auth.admin.deleteUser(created.user.id); // roll back the account
      return json({ error: `Could not approve: ${apprErr.message}` }, 400);
    }

    await admin.from("app_users").update({ must_change_password: true }).eq("user_id", created.user.id);
    return json({ ok: true, email, tempPassword: pw });
  }

  if (body.action === "reset") {
    const userId = String(body.userId ?? "");
    const { data: target, error: getErr } = await admin.auth.admin.getUserById(userId);
    if (getErr || !target?.user) return json({ error: "User not found" }, 404);

    // Never touch Microsoft accounts.
    const providers: string[] = target.user.app_metadata?.providers ?? [target.user.app_metadata?.provider];
    if (!providers.includes("email") || providers.includes("azure")) {
      return json({ error: "Only password accounts can be reset here" }, 400);
    }

    const pw = tempPassword();
    const { error: updErr } = await admin.auth.admin.updateUserById(userId, { password: pw });
    if (updErr) return json({ error: updErr.message }, 400);
    await admin.from("app_users").update({ must_change_password: true }).eq("user_id", userId);
    return json({ ok: true, email: target.user.email, tempPassword: pw });
  }

  return json({ error: "Unknown action" }, 400);
});
