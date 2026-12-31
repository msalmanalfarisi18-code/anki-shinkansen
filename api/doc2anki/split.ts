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
    const { kind = "basic", fields = {} } = parseBody(req);
    const splitSchema = {
      type: Type.OBJECT,
      properties: {
        cards: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              kind: { type: Type.STRING, description: "Either 'basic' or 'cloze'" },
              Front: { type: Type.STRING, description: "Question for basic cards" },
              Back: { type: Type.STRING, description: "Concise answer for basic cards" },
              Text: {
                type: Type.STRING,
                description: "Cloze sentence using {{c1::answer}} if kind is cloze",
              },
              Extra: { type: Type.STRING, description: "Optional brief note" },
            },
            required: ["kind", "Front", "Back"],
          },
        },
      },
      required: ["cards"],
    };

    const prompt = `Split this flashcard into 2 to 4 crisp, atomic Anki flashcards (each testing exactly 1 fact). Keep the same language as the original.
For each card, set kind="basic" and ALWAYS fill both "Front" (question) and "Back" (concise answer).

Original kind: ${kind}
Original fields: ${JSON.stringify(fields)}`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction:
          "You refactor verbose flashcards into crisp, atomic Anki cards (20 Rules of Formulating Knowledge) in strict JSON.",
        responseMimeType: "application/json",
        responseSchema: splitSchema,
      },
    });

    const parsed = safeParseJsonText(response.text || "{}");
    const cards = (Array.isArray(parsed.cards) ? parsed.cards : [])
      .map((c: any) => {
        const k = c.kind === "cloze" ? "cloze" : "basic";
        return k === "cloze"
          ? {
              kind: "cloze",
              fields: {
                Text: String(c.Text || c.Front || "").trim(),
                Extra: String(c.Extra || fields.Extra || "").trim(),
              },
            }
          : {
              kind: "basic",
              fields: {
                Front: String(c.Front || "").trim(),
                Back: String(c.Back || "").trim(),
                Extra: String(c.Extra || fields.Extra || "").trim(),
              },
            };
      })
      .filter((c: any) =>
        c.kind === "cloze" ? Boolean(c.fields.Text) : Boolean(c.fields.Front && c.fields.Back)
      );

    res.status(200).json({ cards });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Gagal memecah kartu menjadi atomik." });
  }
}
