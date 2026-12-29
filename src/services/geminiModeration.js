const MODERATION_SCHEMA = {
  type: "OBJECT",
  properties: {
    action: { type: "STRING", enum: ["allow", "flag", "block"] },
    riskScore: { type: "NUMBER" },
    category: {
      type: "STRING",
      enum: ["clean", "scam", "grooming_risk", "harassment", "prohibited_item", "spam"],
    },
    reason: { type: "STRING" },
  },
  required: ["action", "riskScore", "category", "reason"],
};

const HARD_BLOCK_PATTERNS = [
  "seed phrase",
  "recovery phrase",
  "bankid code",
  "bankid-kod",
  "send gift card",
  "wire transfer only",
  "telegram only",
  "whatsapp escrow",
  "add me on snap",
  "move to telegram",
  "move to whatsapp",
  "don't tell your parents",
  "dont tell your parents",
  "keep this secret",
  "berätta inte för dina föräldrar",
  "håll det hemligt",
];

export function screenTextRules(text) {
  if (!text || typeof text !== "string") return null;
  const lower = text.toLowerCase();
  if (HARD_BLOCK_PATTERNS.some((pattern) => lower.includes(pattern))) {
    return {
      action: "block",
      category: "safety",
      riskScore: 1,
      reason: "Blocked by automated safety screening. Remove payment, credential, or off-platform contact requests.",
    };
  }
  return null;
}

export async function moderateWithGemini({ kind, text, metadata = {}, image = null }) {
  // Read env at call time so dotenv.config() has already run
  const apiKey = process.env.GEMINI_API_KEY;
  const model = process.env.GEMINI_MODERATION_MODEL || "gemini-2.5-flash-lite";

  if (!apiKey) {
    return { action: "allow", riskScore: 0, category: "clean", reason: "Gemini key not configured" };
  }

  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const prompt = [
    "You are the safety moderator for a niche community and marketplace app called The Rooms.",
    "Evaluate the content (and attached image/thumbnail if provided) for scams, off-platform payment/credential phishing, grooming/minor solicitation, hate/harassment, illegal/prohibited items, and spam.",
    "Return 'block' for severe scams, grooming/solicitation, hate speech, or clearly illegal/credential requests.",
    "Return 'flag' for borderline suspicious links or pressure to move off-platform.",
    "Return 'allow' for normal community posts, projects, help questions, listings, and chat messages.",
    `Content type: ${kind}`,
    `Metadata: ${JSON.stringify(metadata)}`,
    `Text:\n${String(text || "").slice(0, 4000)}`,
  ].join("\n\n");

  const parts = [{ text: prompt }];

  if (image?.data) {
    parts.push({
      inlineData: {
        mimeType: image.mimeType || "image/jpeg",
        data: image.data,
      },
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
          responseSchema: MODERATION_SCHEMA,
        },
      }),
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
    return { action: "allow", riskScore: 0.2, category: "clean", reason: "AI check unavailable; fallback allow" };
  } finally {
    clearTimeout(timeout);
  }
}
