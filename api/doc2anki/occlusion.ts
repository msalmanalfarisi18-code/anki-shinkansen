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
    const { imageBase64, mimeType = "image/jpeg", headerHint = "" } = parseBody(req);
    if (!imageBase64 || typeof imageBase64 !== "string") {
      res
        .status(400)
        .json({ error: "Gambar wajib dikirim untuk deteksi Image Occlusion." });
      return;
    }

    const occlusionSchema = {
      type: Type.OBJECT,
      properties: {
        header: { type: Type.STRING },
        extra: { type: Type.STRING },
        masks: {
          type: Type.ARRAY,
          items: {
            type: Type.OBJECT,
            properties: {
              label: { type: Type.STRING },
              box_2d: {
                type: Type.ARRAY,
                items: { type: Type.NUMBER },
                description: "[ymin, xmin, ymax, xmax] normalized 0 to 1000",
              },
            },
            required: ["label", "box_2d"],
          },
        },
      },
      required: ["header", "extra", "masks"],
    };

    const prompt = `Identify the distinct text labels, callouts, diagram annotations, or key terms in this image that are great candidates for Anki Image Occlusion flashcards.
Return bounding boxes as box_2d = [ymin, xmin, ymax, xmax] scaled from 0 to 1000 tightly covering ONLY each label text (not the entire diagram).
Aim for 3 to 15 clean, non-overlapping boxes.
${headerHint ? `Title/context hint: ${headerHint}` : ""}`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: [
        { text: prompt },
        { inlineData: { mimeType: String(mimeType), data: imageBase64 } },
      ],
      config: {
        systemInstruction:
          "You are a precision diagram analyzer producing tight [ymin, xmin, ymax, xmax] bounding boxes (0-1000) for Anki Image Occlusion.",
        responseMimeType: "application/json",
        responseSchema: occlusionSchema,
      },
    });

    const parsed = safeParseJsonText(response.text || "{}");
    const clamp01 = (n: number) => Math.min(1, Math.max(0, Number.isFinite(n) ? n : 0));

    const masks = (Array.isArray(parsed.masks) ? parsed.masks : [])
      .map((m: any, idx: number) => {
        const box = Array.isArray(m.box_2d) ? m.box_2d : [];
        if (box.length < 4) return null;
        const [ymin, xmin, ymax, xmax] = box.map((v: any) => Number(v));
        const x = clamp01(xmin / 1000);
        const y = clamp01(ymin / 1000);
        const width = clamp01((xmax - xmin) / 1000);
        const height = clamp01((ymax - ymin) / 1000);
        if (width < 0.015 || height < 0.015) return null;
        return {
          id: `occ-${Date.now()}-${idx}`,
          label: String(m.label || `Label ${idx + 1}`).trim(),
          clozeIndex: idx + 1,
          x: Number(x.toFixed(4)),
          y: Number(y.toFixed(4)),
          width: Number(Math.min(1 - x, width).toFixed(4)),
          height: Number(Math.min(1 - y, height).toFixed(4)),
        };
      })
      .filter(Boolean);

    res.status(200).json({
      header: String(parsed.header || headerHint || "Image Occlusion").trim(),
      extra: String(parsed.extra || "").trim(),
      masks,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Gagal mendeteksi label occlusion." });
  }
}
