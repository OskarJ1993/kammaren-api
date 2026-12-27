const GEMINI_API_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODERATION_MODEL || "gemini-3.5-flash-lite";

const MODERATION_SCHEMA = {
  type: "OBJECT",
  properties: {
    action: { type: "STRING", enum: ["allow", "flag", "block"] },
    riskScore: { type: "NUMBER" },
    category: {
      type: "STRING",
      enum: ["clean", "scam", "grooming_risk", "harassment", "prohibited_item", "spam"]
    },
    reason: { type: "STRING" }
  },
  required: ["action", "riskScore", "category", "reason"]
};

export async function moderateWithGemini({ kind, text, metadata = {}, image = null }) {
  if (!GEMINI_API_KEY) {
    // Fail-safe fallback om env saknas i lokal dev
    return { action: "allow", riskScore: 0, category: "clean", reason: "Gemini key not configured" };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent?key=${encodeURIComponent(GEMINI_API_KEY)}`;

  const prompt = [
    "You are the safety moderator for a marketplace and community app called The Rooms.",
    "Evaluate the content (and attached image/thumbnail if provided) for scams, off-platform payment/credential phishing, grooming/minor solicitation, hate/harassment, illegal/prohibited items, and spam.",
    "Return 'block' for severe scams, grooming/solicitation, or clearly illegal/credential requests.",
    "Return 'flag' for borderline suspicious links or pressure to move off-platform.",
    "Return 'allow' for normal listings and chat messages.",
    `Content type: ${kind}`,
    `Metadata: ${JSON.stringify(metadata)}`,
    `Text:\n${text}`
  ].join("\n\n");

  const parts = [{ text: prompt }];

  if (image?.data) {
    parts.push({
      inlineData: {
        mimeType: image.mimeType || "image/jpeg",
        data: image.data
      }
    });
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ role: "user", parts }],
        generationConfig: {
          temperature: 0.1,
          responseMimeType: "application/json",
          responseSchema: MODERATION_SCHEMA
        }
      })
    });

    if (!res.ok) {
      throw new Error(`Gemini HTTP ${res.status}`);
    }

    const data = await res.json();
    const rawJson = data?.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawJson) {
      throw new Error("Empty Gemini moderation response");
    }

    return JSON.parse(rawJson);
  } catch (err) {
    console.error("Gemini moderation fallback:", err.message);
    // Vid timeout/5xx: flagga hellre än att krascha flödet, eller blockera vid kända hårda mönster
    return { action: "flag", riskScore: 0.5, category: "spam", reason: "AI check unavailable; queued for review" };
  } finally {
    clearTimeout(timeout);
  }
}
