import { createClient } from "https://esm.sh/@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(data: unknown, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function defaultSupabaseKey(envName: string): string | null {
  const raw = Deno.env.get(envName);
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") {
      const value = parsed.default || Object.values(parsed)[0];
      return typeof value === "string" && value ? value : null;
    }
  } catch {
    // Older Supabase projects expose plain legacy key variables instead.
  }
  return null;
}

Deno.serve(async (req: Request) => {
  if (req.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (req.method !== "POST") return json({ error: "Método no permitido." }, 405);

  const projectUrl = Deno.env.get("SUPABASE_URL");
  const publishableKey = Deno.env.get("SIMULATA_PUBLISHABLE_KEY") || defaultSupabaseKey("SUPABASE_PUBLISHABLE_KEYS") || Deno.env.get("SUPABASE_ANON_KEY");
  const secretKey = Deno.env.get("SIMULATA_SECRET_KEY") || defaultSupabaseKey("SUPABASE_SECRET_KEYS") || Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");

  if (!projectUrl || !publishableKey || !secretKey) {
    return json({ error: "Faltan secretos de configuración en la función." }, 500);
  }

  const authHeader = req.headers.get("Authorization");
  if (!authHeader || !/^Bearer\s+/i.test(authHeader)) return json({ error: "Debes iniciar sesión con una sesión válida." }, 401);
  const accessToken = authHeader.replace(/^Bearer\s+/i, "").trim();
  if (!accessToken) return json({ error: "La sesión no contiene un token válido." }, 401);

  const userClient = createClient(projectUrl, publishableKey, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
  const adminClient = createClient(projectUrl, secretKey, {
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: userData, error: userError } = await userClient.auth.getUser(accessToken);
  if (userError || !userData.user) return json({ error: "Sesión no válida." }, 401);

  const { data: actor, error: actorError } = await adminClient
    .from("simulata_accounts")
    .select("role, active")
    .eq("user_id", userData.user.id)
    .maybeSingle();

  if (actorError || !actor || actor.role !== "admin" || !actor.active) {
    return json({ error: "Solo la administradora puede gestionar cuentas." }, 403);
  }

  let body: Record<string, unknown>;
  try {
    body = await req.json();
  } catch {
    return json({ error: "La solicitud no contiene JSON válido." }, 400);
  }

  const action = String(body.action || "");

  if (action === "create") {
    const name = String(body.name || "").trim();
    const username = String(body.username || "").trim().toLowerCase();
    const password = String(body.password || "");

    if (name.length < 2 || name.length > 100) return json({ error: "Escribe el nombre completo de la alumna." }, 400);
    if (!/^[a-z0-9._-]{3,32}$/.test(username)) return json({ error: "El usuario debe tener 3–32 caracteres: letras minúsculas, números, punto, guion o guion bajo." }, 400);
    if (password.length < 10 || password.length > 72) return json({ error: "La contraseña debe tener entre 10 y 72 caracteres." }, 400);

    const email = `${username}@alumnos.simulata.invalid`;
    const { data: created, error: createError } = await adminClient.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
      user_metadata: { username, display_name: name, simulata_role: "student" },
    });

    if (createError || !created.user) {
      return json({ error: createError?.message || "No se pudo crear la cuenta de acceso." }, 400);
    }

    const { error: insertError } = await adminClient.from("simulata_accounts").insert({
      user_id: created.user.id,
      username,
      display_name: name,
      role: "student",
      active: true,
    });

    if (insertError) {
      await adminClient.auth.admin.deleteUser(created.user.id);
      return json({ error: insertError.message }, 400);
    }

    return json({ ok: true, username, display_name: name });
  }

  if (action === "reset_password") {
    const userId = String(body.user_id || "");
    const password = String(body.password || "");
    if (!userId || password.length < 10 || password.length > 72) {
      return json({ error: "Identificador o contraseña no válidos." }, 400);
    }
    const { data: target, error: targetError } = await adminClient
      .from("simulata_accounts")
      .select("role")
      .eq("user_id", userId)
      .maybeSingle();
    if (targetError || !target || target.role !== "student") return json({ error: "No se encuentra esa cuenta de alumna." }, 404);

    const { error } = await adminClient.auth.admin.updateUserById(userId, { password });
    if (error) return json({ error: error.message }, 400);
    return json({ ok: true });
  }

  if (action === "set_active") {
    const userId = String(body.user_id || "");
    const active = body.active === true;
    if (!userId) return json({ error: "Falta el identificador de la cuenta." }, 400);
    const { data: target, error: targetError } = await adminClient
      .from("simulata_accounts")
      .select("role")
      .eq("user_id", userId)
      .maybeSingle();
    if (targetError || !target || target.role !== "student") return json({ error: "No se encuentra esa cuenta de alumna." }, 404);

    const { error } = await adminClient
      .from("simulata_accounts")
      .update({ active })
      .eq("user_id", userId);
    if (error) return json({ error: error.message }, 400);
    return json({ ok: true, active });
  }

  return json({ error: "Acción no reconocida." }, 400);
});
