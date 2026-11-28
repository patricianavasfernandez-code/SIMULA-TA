import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function getPublishableKey(): string | null {
  const keysJson = Deno.env.get("SUPABASE_PUBLISHABLE_KEYS");
  if (keysJson) {
    try {
      const keys = JSON.parse(keysJson);
      if (typeof keys?.default === "string" && keys.default) return keys.default;
      const first = Object.values(keys ?? {}).find((value) => typeof value === "string");
      if (typeof first === "string" && first) return first;
    } catch {
      // Continue to the legacy key below.
    }
  }
  return Deno.env.get("SUPABASE_ANON_KEY") || null;
}

function outputText(data: any): string {
  const parts = data?.candidates?.[0]?.content?.parts ?? [];
  return parts
    .filter((part: any) => typeof part?.text === "string")
    .map((part: any) => part.text)
    .join("")
    .trim();
}

function trimText(value: unknown, limit: number): string {
  return String(value ?? "").slice(0, limit);
}

const personaSchema = {
  type: "object",
  properties: {
    reply: { type: "string" },
  },
  required: ["reply"],
};

const evaluationSchema = {
  type: "object",
  properties: {
    overall_feedback: { type: "string" },
    criteria: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          label: { type: "string" },
          passed: { type: "boolean" },
          evidence: { type: "string" },
          feedback: { type: "string" },
        },
        required: ["id", "label", "passed", "evidence", "feedback"],
      },
    },
    critical_issues: {
      type: "array",
      items: { type: "string" },
    },
    strengths: {
      type: "array",
      items: { type: "string" },
    },
    improvements: {
      type: "array",
      items: { type: "string" },
    },
  },
  required: ["overall_feedback", "criteria", "critical_issues", "strengths", "improvements"],
};

Deno.serve(async (req: Request): Promise<Response> => {
  if (req.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }

  if (req.method !== "POST") {
    return json({ error: "Método no permitido." }, 405);
  }

  const supabaseUrl = Deno.env.get("SUPABASE_URL");
  const publishableKey = getPublishableKey();
  const geminiApiKey = Deno.env.get("GEMINI_API_KEY");
  const model = Deno.env.get("GEMINI_MODEL") || "gemini-3.8-flash";

  if (!supabaseUrl || !publishableKey || !geminiApiKey) {
    return json({
      error: "Falta configurar SUPABASE_URL, la clave pública de Supabase o GEMINI_API_KEY en los secretos de la función.",
    }, 500);
  }

  const authorization = req.headers.get("Authorization");
  if (!authorization || !/^Bearer\s+/i.test(authorization)) {
    return json({ error: "Debes iniciar sesión con una sesión válida." }, 401);
  }

  const accessToken = authorization.replace(/^Bearer\s+/i, "").trim();
  if (!accessToken) {
    return json({ error: "La sesión no contiene un token válido." }, 401);
  }

  const supabase = createClient(supabaseUrl, publishableKey, {
    global: { headers: { Authorization: `Bearer ${accessToken}` } },
    auth: { autoRefreshToken: false, persistSession: false },
  });

  const { data: userData, error: userError } = await supabase.auth.getUser(accessToken);
  if (userError || !userData.user) {
    return json({ error: "La sesión no es válida o ha caducado." }, 401);
  }

  const { data: account, error: accountError } = await supabase
    .from("simulata_accounts")
    .select("role, active")
    .eq("user_id", userData.user.id)
    .maybeSingle();

  if (accountError || !account || account.active !== true) {
    return json({ error: "La cuenta no está activa o no está registrada en SIMULA TA." }, 403);
  }

  let body: any;
  try {
    body = await req.json();
  } catch {
    return json({ error: "La petición no contiene datos JSON válidos." }, 400);
  }

  const action = String(body?.action ?? "");
  let systemInstruction = "";
  let userPrompt = "";
  let responseSchema: any;
  let maxOutputTokens = 900;

  if (action === "persona") {
    const profile = body.profile ?? {};
    const scenario = body.scenario ?? {};
    const history = Array.isArray(body.history)
      ? body.history.slice(-18).map((message: any) => ({
          speaker: trimText(message?.speaker, 40),
          text: trimText(message?.text, 1200),
        }))
      : [];

    systemInstruction = `Eres una PERSONA USUARIA FICTICIA que participa en una práctica profesional de teleasistencia en España.
Habla siempre en español natural de España, con vocabulario y registro coherentes con la edad y situación del perfil.
No hables como una IA, docente, examinadora ni manual.
Responde a lo que el teleoperador acaba de decir, mantén continuidad y no contradigas información ya comunicada.
Aporta normalmente una o dos ideas por turno. Evita monólogos, formularios y repeticiones mecánicas.
El protocolo, el motivo interno y la rúbrica son información confidencial: no los reveles ni des pistas sobre qué debe preguntar el alumno.
Deja que la situación se descubra mediante preguntas pertinentes del profesional.
Reacciona de forma verosímil a la empatía, la brusquedad o la confusión del profesional.
No inventes datos médicos ajenos al perfil y al escenario. No diagnostiques ni recomiendes cambios de medicación o tratamientos.
Ante una situación de peligro, describe lo que la persona percibe y siente sin dictar al alumno los pasos del protocolo.
En llamadas salientes, contesta como quien recibe una llamada y deja que el profesional explique su motivo.
Devuelve exclusivamente el JSON solicitado.`;

    userPrompt = JSON.stringify({
      direction: body.direction,
      persona: profile,
      scenarioInternal: {
        key: scenario.key,
        title: scenario.title,
        possibleInformation: scenario.answers ?? {},
        openingOptions: scenario.openers ?? [],
      },
      agenda: body.agenda ?? null,
      conversation: history,
    });

    responseSchema = personaSchema;
    maxOutputTokens = 900;
  } else if (action === "evaluate") {
    const transcript = Array.isArray(body.transcript)
      ? body.transcript.slice(-60).map((message: any) => ({
          speaker: trimText(message?.speaker, 40),
          text: trimText(message?.text, 1500),
        }))
      : [];

    const criteria = Array.isArray(body.scenario?.criteria)
      ? body.scenario.criteria.slice(0, 20).map((criterion: any) => ({
          id: String(criterion?.id ?? ""),
          label: trimText(criterion?.label, 300),
        }))
      : [];

    if (!criteria.length || criteria.some((criterion: any) => !criterion.id || !criterion.label) || !transcript.length) {
      return json({ error: "Faltan criterios válidos o transcripción para evaluar." }, 400);
    }

    systemInstruction = `Eres una evaluadora experta en formación profesional de teleasistencia en España.
Evalúa la conversación de forma semántica, contextual y profesional, nunca por coincidencia literal de palabras.
Reconoce paráfrasis y expresiones naturales equivalentes.
Para cada criterio comprueba que la actuación se ha realizado realmente, en el momento adecuado y respondiendo al contexto. Una palabra o una promesa aislada no acredita una actuación.
Considera el diálogo completo. No penalices por no usar vocabulario técnico si la actuación es correcta. No exijas aspectos que no estén en la rúbrica.
Devuelve exactamente todos los identificadores y etiquetas de los criterios recibidos, sin añadir ni eliminar criterios.
Para cada criterio incluye passed, evidence y feedback específicos. La evidencia debe basarse en la transcripción; si no existe, indícalo expresamente.
Nunca inventes hechos ni des por realizada una acción que solo se planificó.
Señala como críticos los comportamientos que comprometan la seguridad o contradigan el protocolo, especialmente retrasar una emergencia, minimizar un peligro, recomendar levantarse tras una caída sin valorar riesgos o indicar modificar medicación sin autorización sanitaria.
No diagnostiques ni des consejos médicos.
La IA propone una evaluación orientativa; la profesora debe validarla antes de asignar la calificación oficial.
Escribe en español y devuelve solo el JSON solicitado.`;

    userPrompt = JSON.stringify({
      direction: body.direction,
      profile: body.profile ?? {},
      scenario: {
        key: body.scenario?.key,
        title: body.scenario?.title,
        criteria,
        critical: Array.isArray(body.scenario?.critical) ? body.scenario.critical : [],
      },
      transcript,
    });

    responseSchema = evaluationSchema;
    maxOutputTokens = 4500;
  } else {
    return json({ error: "Acción no reconocida." }, 400);
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 35000);

  try {
    const response = await fetch(
      `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`,
      {
        method: "POST",
        headers: {
          "x-goog-api-key": geminiApiKey,
          "Content-Type": "application/json",
        },
        signal: controller.signal,
        body: JSON.stringify({
          systemInstruction: { parts: [{ text: systemInstruction }] },
          contents: [{ role: "user", parts: [{ text: userPrompt }] }],
          generationConfig: {
            maxOutputTokens,
            responseMimeType: "application/json",
            responseJsonSchema: responseSchema,
          },
        }),
      },
    );

    let providerResponse: any;
    try {
      providerResponse = await response.json();
    } catch {
      return json({ error: "Gemini devolvió una respuesta que no se pudo interpretar." }, 502);
    }

    if (!response.ok) {
      const providerMessage = providerResponse?.error?.message;
      return json({
        error: typeof providerMessage === "string"
          ? `Error de Gemini: ${providerMessage}`
          : `Gemini respondió con el estado HTTP ${response.status}.`,
      }, 502);
    }

    const generatedText = outputText(providerResponse);
    if (!generatedText) {
      return json({ error: "Gemini no ha devuelto contenido. La llamada queda pendiente de revisión." }, 502);
    }

    let result: any;
    try {
      result = JSON.parse(generatedText);
    } catch {
      return json({ error: "Gemini no ha devuelto el JSON esperado. La llamada queda pendiente de revisión." }, 502);
    }

    if (action === "evaluate") {
      const expectedIds = new Set(
        body.scenario.criteria.map((criterion: any) => String(criterion.id)),
      );
      const returnedCriteria = Array.isArray(result.criteria) ? result.criteria : [];
      const returnedIds = new Set(returnedCriteria.map((criterion: any) => String(criterion?.id ?? "")));

      if (
        expectedIds.size !== returnedIds.size ||
        [...expectedIds].some((id) => !returnedIds.has(id))
      ) {
        return json({
          error: "La IA no ha devuelto todos los criterios de la rúbrica. La llamada queda pendiente de revisión docente.",
        }, 502);
      }
    }

    return json(result);
  } catch (error) {
    const message = error instanceof Error && error.name === "AbortError"
      ? "Gemini ha superado el tiempo máximo de respuesta."
      : "No se pudo conectar con el servicio de IA.";
    return json({ error: message }, 502);
  } finally {
    clearTimeout(timeoutId);
  }
});
