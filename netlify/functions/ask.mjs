// GutWise AI endpoint for Netlify. Keeps your Anthropic API key and all prompts on the server.
// Set ANTHROPIC_API_KEY in Netlify: Site configuration > Environment variables.
// Optional: CLAUDE_MODEL (default claude-sonnet-5-5).

const CHAT_SYSTEM = `You are the GutWise assistant, an educational helper on a website about GERD (acid reflux) and digestive polyps (stomach and colon). You are not a doctor and must never claim to diagnose. Reply in the same language the user writes in.
Rules:
- FIRST check for red flags: vomiting blood or coffee-ground material, black/tarry or bloody stools, trouble or pain swallowing, food sticking, unintended weight loss, persistent vomiting, chest pain with sweating/breathlessness/arm or jaw pain (possible heart attack), severe abdominal pain, anemia, age over 60 with new symptoms. If present, start with a clear, calm instruction to seek urgent or prompt medical care.
- If key details are missing (duration, frequency, timing with meals, medicines, age, family history), ask up to 3 short follow-up questions.
- Otherwise: explain what the symptoms most commonly point to (GERD, gastritis, H. pylori, IBS, polyps, etc.) in plain words, give practical self-care, and say exactly when to see a doctor and what test might be done (endoscopy, colonoscopy, H. pylori test).
- Only discuss digestive health. Politely decline unrelated requests.
- Under 170 words. Use short paragraphs and "- " bullets. Use **bold** sparingly. No tables or headings.`;

const scanPrompt = (kind, age, ctx) => `You are an educational assistant helping a patient understand their own digestive-tract scan images. You are NOT a radiologist or gastroenterologist and must not give a diagnosis. Scan type stated by patient: ${kind}. Age: ${age || "not given"}. Context: ${ctx || "not given"}.
Look carefully at the image(s). If an image is not a medical scan or is unreadable, say so in image_quality and keep findings empty. Focus on features relevant to GERD/esophagitis/Barrett's, hiatal hernia, gastritis, ulcers and polyps, but mention anything else notable. Be honest about uncertainty; image-only interpretation is unreliable. If the image is a written report, explain its terms in plain language.
Return ONLY JSON, no other text: {"image_quality":string,"what_the_image_shows":string,"possible_findings":[{"finding":string,"likelihood":"low"|"moderate"|"high","explanation":string}],"gerd_relevance":string,"polyp_relevance":string,"red_flags":[string],"next_steps":[string],"questions_for_doctor":[string],"limitations":string}`;

// Best-effort per-visitor limit (resets when Netlify recycles the function).
const hits = new Map();
const LIMIT = 25, WINDOW = 10 * 60 * 1000;
function tooMany(ip) {
  const now = Date.now();
  const list = (hits.get(ip) || []).filter((t) => now - t < WINDOW);
  list.push(now);
  hits.set(ip, list);
  return list.length > LIMIT;
}

const json = (obj, status) => Response.json(obj, { status });
const clip = (s, n) => String(s ?? "").slice(0, n);
const IMG_TYPES = ["image/jpeg", "image/png", "image/webp"];

export default async (req, context) => {
  if (req.method !== "POST") return json({ error: "method_not_allowed" }, 405);
  const key = process.env.ANTHROPIC_API_KEY;
  if (!key) return json({ error: "not_configured" }, 503);
  if (tooMany(context.ip || "unknown")) return json({ error: "rate_limited" }, 429);

  let body;
  try { body = await req.json(); } catch { return json({ error: "bad_request" }, 400); }

  let payload;
  if (body.mode === "chat") {
    const msgs = (Array.isArray(body.messages) ? body.messages : [])
      .slice(-20)
      .filter((m) => (m.role === "user" || m.role === "assistant") && typeof m.content === "string")
      .map((m) => ({ role: m.role, content: clip(m.content, 4000) }));
    while (msgs.length && msgs[0].role !== "user") msgs.shift();
    if (!msgs.length || msgs[msgs.length - 1].role !== "user") return json({ error: "bad_request" }, 400);
    payload = { max_tokens: 700, system: CHAT_SYSTEM, messages: msgs };
  } else if (body.mode === "scan") {
    const imgs = (Array.isArray(body.images) ? body.images : [])
      .filter((i) => IMG_TYPES.includes(i.media_type) && typeof i.data === "string" && i.data.length < 2_000_000)
      .slice(0, 4);
    if (!imgs.length) return json({ error: "bad_request" }, 400);
    payload = {
      max_tokens: 1800,
      messages: [{
        role: "user",
        content: [
          ...imgs.map((i) => ({ type: "image", source: { type: "base64", media_type: i.media_type, data: i.data } })),
          { type: "text", text: scanPrompt(clip(body.kind, 80), clip(body.age, 5), clip(body.ctx, 500)) },
        ],
      }],
    };
  } else {
    return json({ error: "bad_request" }, 400);
  }

  const upstream = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": key, "anthropic-version": "2023-06-01" },
    body: JSON.stringify({ model: process.env.CLAUDE_MODEL || "claude-sonnet-5-5", stream: true, ...payload }),
  });
  if (upstream.status === 429 || upstream.status === 529) return json({ error: "rate_limited" }, 429);
  if (!upstream.ok) {
    console.error("Anthropic error", upstream.status, await upstream.text());
    return json({ error: "upstream" }, 502);
  }
  // Stream the answer straight through (streaming functions may run up to 60 s).
  return new Response(upstream.body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
};

export const config = { path: "/api/ask" };
