import {
  DEFAULT_MODEL,
  Type,
  generateContentWithRetry,
  parseBody,
  safeParseJsonText,
} from "../_gemini";

export default async function handler(req: any, res: any) {
  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    res.status(405).json({ error: "Method Not Allowed" });
    return;
  }

  try {
    const { kind = "basic", fields = {}, lapses = 0 } = parseBody(req);
    const schema = {
      type: Type.OBJECT,
      properties: {
        diagnosis: {
          type: Type.STRING,
          description: "Why the learner likely keeps forgetting this card (Indonesian)",
        },
        suggestion: {
          type: Type.STRING,
          description: "Actionable mnemonic or reformulation strategy (Indonesian)",
        },
        Front: { type: Type.STRING },
        Back: { type: Type.STRING },
        Text: { type: Type.STRING },
        Extra: { type: Type.STRING },
      },
      required: ["diagnosis", "suggestion"],
    };

    const prompt = `A learner has forgotten this Anki flashcard ${lapses} times (Leech).
Diagnose why it keeps failing (too vague, interference, missing mnemonic, or too verbose) and rewrite it to be sharper, atomic, and memorable using a vivid mnemonic or analogy in Bahasa Indonesia.

Card kind: ${kind}
Current fields: ${JSON.stringify(fields)}

Return diagnosis, suggestion, and improved field values matching the card kind.`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction:
          "You are a memory science & Anki coach helping Indonesian learners fix Leech flashcards in strict JSON.",
        responseMimeType: "application/json",
        responseSchema: schema,
      },
    });

    const parsed = safeParseJsonText(response.text || "{}");
    const improvedFields: Record<string, string> = {};
    if (kind === "cloze") {
      if (parsed.Text) improvedFields.Text = String(parsed.Text).trim();
      if (parsed.Extra) improvedFields.Extra = String(parsed.Extra).trim();
    } else if (kind === "japanese_vocab" || kind === "japanese_bunpou") {
      improvedFields.BreakdownId = String(parsed.Extra || parsed.suggestion || "").trim();
    } else {
      if (parsed.Front) improvedFields.Front = String(parsed.Front).trim();
      if (parsed.Back) improvedFields.Back = String(parsed.Back).trim();
      if (parsed.Extra) improvedFields.Extra = String(parsed.Extra).trim();
    }

    res.status(200).json({
      diagnosis: String(
        parsed.diagnosis ||
          "Kartu kemungkinan kurang spesifik atau belum memiliki jembatan keledai."
      ).trim(),
      suggestion: String(
        parsed.suggestion || "Persingkat jawaban dan tambahkan contoh konkret."
      ).trim(),
      improvedFields,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Gagal memperbaiki kartu leech." });
  }
}
