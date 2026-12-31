import { GoogleGenAI, Type } from "@google/genai";

export { Type };

export const DEFAULT_MODEL = "gemini-3.5-flash-lite";
export const FALLBACK_MODELS = [
  "gemini-3.5-flash-lite",
  "gemini-3.1-flash-lite",
  "gemini-3.8-flash",
];

let aiClient: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error(
        "Environment variable GEMINI_API_KEY belum diatur. Tambahkan di Vercel Project Settings → Environment Variables."
      );
    }
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: 30000,
      },
    });
  }
  return aiClient;
}

export function safeParseJsonText(raw: string): any {
  const cleaned = (raw || "")
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  return JSON.parse(cleaned || "{}");
}

export async function generateContentWithRetry(params: any, maxRetries = 3) {
  let attempt = 0;
  const requestParams = { ...params };
  if (!requestParams.model) {
    requestParams.model = DEFAULT_MODEL;
  }

  while (true) {
    try {
      const ai = getAiClient();
      return await ai.models.generateContent(requestParams);
    } catch (error: any) {
      attempt++;
      const errorStr = String(error?.message || error || "");
      const statusStr = String(error?.status || error?.error?.status || "");
      const code = Number(error?.error?.code || error?.code || 0);

      const retryable =
        statusStr === "UNAVAILABLE" ||
        statusStr === "DEADLINE_EXCEEDED" ||
        statusStr === "RESOURCE_EXHAUSTED" ||
        code === 503 ||
        code === 504 ||
        code === 429 ||
        /503|504|429|UNAVAILABLE|DEADLINE|EXHAUSTED|quota|demand|timeout|fetch failed/i.test(
          errorStr
        );

      if (retryable && attempt < maxRetries) {
        const nextModel = FALLBACK_MODELS[attempt % FALLBACK_MODELS.length];
        requestParams.model = nextModel;
        const delay = Math.min(Math.pow(1.5, attempt) * 800 + Math.random() * 400, 2500);
        await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        throw error;
      }
    }
  }
}

export function parseBody(req: any): any {
  if (!req?.body) return {};
  if (typeof req.body === "string") {
    try {
      return JSON.parse(req.body);
    } catch {
      return {};
    }
  }
  return req.body;
}
