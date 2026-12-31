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

  const { units = [], options = {} } = parseBody(req);
  if (!Array.isArray(units) || units.length === 0) {
    res
      .status(400)
      .json({ error: "Tidak ada halaman atau teks yang dikirim untuk diproses." });
    return;
  }

  const style = options.style || "auto";
  const density = options.density || "balanced";
  const language = options.language || "same";
  const customInstruction = String(options.customInstruction || "").trim();

  res.setHeader("Content-Type", "text/event-stream; charset=utf-8");
  res.setHeader("Cache-Control", "no-cache, no-transform");
  res.setHeader("Connection", "keep-alive");
  res.flushHeaders?.();

  const sendEvent = (obj: Record<string, any>) => {
    res.write(`data: ${JSON.stringify(obj)}\n\n`);
  };

  let closed = false;
  req.on?.("close", () => {
    closed = true;
  });

  const densityGuide =
    density === "high_yield"
      ? "Focus ONLY on the highest-yield, exam-critical concepts (typically 3-6 cards per page/unit)."
      : density === "exhaustive"
      ? "Extract thorough, detailed coverage of every important fact, definition, and relationship (typically 10-16 cards per page/unit)."
      : "Extract balanced, well-focused core concepts and definitions (typically 6-10 cards per page/unit).";

  const langGuide =
    language === "id"
      ? "Write ALL card content in natural Bahasa Indonesia (keeping technical terms where helpful)."
      : language === "en"
      ? "Write ALL card content in clear English."
      : language === "bilingual"
      ? "Provide bilingual Indonesian and English glosses."
      : "Match the primary language of the source document.";

  const styleGuide =
    style === "basic"
      ? 'Generate ONLY "basic" Q&A cards (Front, Back, Extra).'
      : style === "basic_reversed"
      ? 'Generate ONLY "basic_reversed" cards suited for bidirectional recall (Front, Back, Extra).'
      : style === "cloze"
      ? 'Generate ONLY "cloze" cards using valid Anki syntax {{c1::answer::optional hint}} inside the Text field (plus Extra).'
      : style === "japanese_vocab"
      ? 'Generate ONLY "japanese_vocab" cards with Word, Reading (hiragana/katakana), MeaningId, MeaningEn, BreakdownId, BreakdownEn.'
      : 'Intelligently mix "basic", "cloze", and (where clearly bidirectional) "basic_reversed" cards. Use "cloze" for formulas, sequences, or fill-in facts and "basic" for conceptual Q&A.';

  const cardSchema = {
    type: Type.OBJECT,
    properties: {
      cards: {
        type: Type.ARRAY,
        items: {
          type: Type.OBJECT,
          properties: {
            kind: {
              type: Type.STRING,
              description: "One of: basic, basic_reversed, cloze, japanese_vocab",
            },
            Front: { type: Type.STRING },
            Back: { type: Type.STRING },
            Text: { type: Type.STRING },
            Extra: { type: Type.STRING },
            Word: { type: Type.STRING },
            Reading: { type: Type.STRING },
            MeaningId: { type: Type.STRING },
            MeaningEn: { type: Type.STRING },
            BreakdownId: { type: Type.STRING },
            BreakdownEn: { type: Type.STRING },
            tags: {
              type: Type.ARRAY,
              items: { type: Type.STRING },
            },
          },
          required: ["kind", "tags"],
        },
      },
    },
    required: ["cards"],
  };

  let totalCards = 0;

  for (let i = 0; i < units.length; i++) {
    if (closed) break;
    const u = units[i];
    const unitId = String(u.id || `unit-${i}`);
    const label = String(u.label || `Unit ${i + 1}`);
    const filename = String(u.filename || "source");

    sendEvent({
      type: "progress",
      current: i + 1,
      total: units.length,
      unitId,
      label,
    });

    try {
      const promptParts: any[] = [];
      const instruction = `You are an elite Anki flashcard designer following the 20 Rules of Formulating Knowledge.
Convert the provided source (${filename} — ${label}) into atomic, high-retention Anki flashcards.

Rules:
1. ${styleGuide}
2. ${densityGuide}
3. ${langGuide}
4. ATOMIC: Each card tests exactly ONE fact/concept. Keep answers short, crisp, and unambiguous.
5. Format mathematical/chemical formulas using LaTeX ($...$ inline or $$...$$ display) and code using backticks.
6. Put brief context and source citation ("Sumber: ${filename} — ${label}") inside Extra.
7. Never invent facts not supported by the source. If the page is blank/cover-only/TOC with no testable facts, return {"cards": []}.
${customInstruction ? `8. Extra user instruction: ${customInstruction}` : ""}

${u.text ? `Extracted text from ${label}:\n"""\n${String(u.text).slice(0, 12000)}\n"""` : "Read the attached image carefully (including handwriting, tables, formulas, and diagrams)."}`;

      promptParts.push({ text: instruction });

      if (u.imageBase64 && typeof u.imageBase64 === "string") {
        promptParts.push({
          inlineData: {
            mimeType: String(u.mimeType || "image/jpeg"),
            data: u.imageBase64,
          },
        });
      }

      const response = await generateContentWithRetry({
        model: DEFAULT_MODEL,
        contents: promptParts,
        config: {
          systemInstruction:
            "You convert photos, scanned pages, PDFs, slides, and documents into crisp, atomic, exam-ready Anki flashcards in strict JSON.",
          responseMimeType: "application/json",
          responseSchema: cardSchema,
        },
      });

      const parsed = safeParseJsonText(response.text || "{}");
      const rawCards: any[] = Array.isArray(parsed.cards) ? parsed.cards : [];

      const normalizedCards = rawCards
        .map((c: any) => {
          const k = ["basic", "basic_reversed", "cloze", "japanese_vocab"].includes(
            c.kind
          )
            ? c.kind
            : style === "cloze"
            ? "cloze"
            : "basic";

          const fields: Record<string, string> =
            k === "cloze"
              ? {
                  Text: String(c.Text || c.Front || "").trim(),
                  Extra: String(c.Extra || `Sumber: ${filename} — ${label}`).trim(),
                }
              : k === "japanese_vocab"
              ? {
                  Word: String(c.Word || c.Front || "").trim(),
                  Reading: String(c.Reading || "").trim(),
                  MeaningId: String(c.MeaningId || c.Back || "").trim(),
                  MeaningEn: String(c.MeaningEn || "").trim(),
                  BreakdownId: String(c.BreakdownId || "").trim(),
                  BreakdownEn: String(c.BreakdownEn || "").trim(),
                }
              : {
                  Front: String(c.Front || c.Text || "").trim(),
                  Back: String(c.Back || "").trim(),
                  Extra: String(c.Extra || `Sumber: ${filename} — ${label}`).trim(),
                };

          return {
            kind: k,
            fields,
            tags: Array.isArray(c.tags)
              ? c.tags
                  .map((t: any) => String(t).trim().replace(/\s+/g, "-"))
                  .filter(Boolean)
              : [],
          };
        })
        .filter((c: any) => {
          if (c.kind === "cloze") return Boolean(c.fields.Text);
          if (c.kind === "japanese_vocab") return Boolean(c.fields.Word);
          return Boolean(c.fields.Front && c.fields.Back);
        });

      totalCards += normalizedCards.length;
      sendEvent({
        type: "cards",
        unitId,
        label,
        cards: normalizedCards,
      });
    } catch (err: any) {
      sendEvent({
        type: "unit_error",
        unitId,
        label,
        error: err?.message || "Gagal memproses unit ini.",
      });
    }
  }

  sendEvent({ type: "done", totalCards });
  res.end();
}
