import express from "express";
import path from "path";
import { createServer as createViteServer } from "vite";
import { GoogleGenAI, Type } from "@google/genai";
import dotenv from "dotenv";

dotenv.config();

const app = express();
app.use(express.json({ limit: "50mb" }));
app.use(express.urlencoded({ limit: "50mb", extended: true }));

const PORT = Number(process.env.PORT) || 3000;

// Lazy initialization of Gemini client with user-agent for telemetry as mandated
let aiClient: GoogleGenAI | null = null;

function getAiClient(): GoogleGenAI {
  if (!aiClient) {
    const apiKey = process.env.GEMINI_API_KEY;
    if (!apiKey) {
      throw new Error("GEMINI_API_KEY environment variable is not defined or is empty. Please configure it in your Settings menu in AI Studio.");
    }
    aiClient = new GoogleGenAI({
      apiKey,
      httpOptions: {
        timeout: 30000,
        headers: {
          'User-Agent': 'aistudio-build',
        }
      }
    });
  }
  return aiClient;
}

// Robust helper with exponential backoff & jitter for Gemini calls experiencing high load/503s

async function callGroqFallback(params: any) {
  const groqApiKey = process.env.GROQ_API_KEY;
  if (!groqApiKey) {
    throw new Error("Groq API key not configured");
  }

  const messages = [];
  if (params.config && params.config.systemInstruction) {
    messages.push({ role: 'system', content: params.config.systemInstruction });
  }
  let userContent = "";
  if (typeof params.contents === "string") {
    userContent = params.contents;
  } else if (Array.isArray(params.contents)) {
    const hasInlineMedia = params.contents.some((part: any) => part && part.inlineData);
    if (hasInlineMedia) {
      throw new Error("Groq text fallback does not support image/media inputs");
    }
    userContent = params.contents
      .map((part: any) => (typeof part === "string" ? part : part?.text || ""))
      .filter(Boolean)
      .join("\n\n");
  } else {
    userContent = String(params.contents || "");
  }
  messages.push({ role: 'user', content: userContent });

  const payload: any = {
    model: 'llama-3.3-70b-versatile',
    messages,
  };

  if (params.config && params.config.responseMimeType === 'application/json') {
    payload.response_format = { type: 'json_object' };
    messages[messages.length - 1].content += "\n\nCRITICAL: You must output a valid JSON object matching this exact JSON schema: " + (params.config.responseSchema ? JSON.stringify(params.config.responseSchema) : "{}") + ". Do not wrap the JSON in Markdown backticks.";
  }

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${groqApiKey}`
    },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq API error: ${res.status} ${errText}`);
  }

  const data = await res.json();
  let text = data.choices?.[0]?.message?.content || "";
  if (params.config && params.config.responseMimeType === "application/json") {
    text = text.replace(/```json/g, "").replace(/```/g, "").trim();
  }
  return { text };
}

async function* callGroqFallbackStream(params: any) {
  const groqApiKey = process.env.GROQ_API_KEY;
  if (!groqApiKey) {
    throw new Error("Groq API key not configured");
  }

  const messages = [];
  if (params.config && params.config.systemInstruction) {
    messages.push({ role: 'system', content: params.config.systemInstruction });
  }
  let userContent = "";
  if (typeof params.contents === "string") {
    userContent = params.contents;
  } else if (Array.isArray(params.contents)) {
    const hasInlineMedia = params.contents.some((part: any) => part && part.inlineData);
    if (hasInlineMedia) {
      throw new Error("Groq text fallback does not support image/media inputs");
    }
    userContent = params.contents
      .map((part: any) => (typeof part === "string" ? part : part?.text || ""))
      .filter(Boolean)
      .join("\n\n");
  } else {
    userContent = String(params.contents || "");
  }
  messages.push({ role: 'user', content: userContent });

  const payload: any = {
    model: 'llama-3.3-70b-versatile',
    messages,
    stream: true
  };

  const res = await fetch("https://api.groq.com/openai/v1/chat/completions", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": `Bearer ${groqApiKey}`
    },
    body: JSON.stringify(payload)
  });

  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Groq API error: ${res.status} ${errText}`);
  }
  
  const body = res.body as any;
  if (!body) throw new Error("No response body");
  
  const decoder = new TextDecoder("utf-8");
  let buffer = "";
  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    let lines = buffer.split('\n');
    buffer = lines.pop() || "";
    for (const line of lines) {
      if (line.startsWith("data: ")) {
        const dataStr = line.slice(6).trim();
        if (dataStr === "[DONE]") return;
        try {
          const data = JSON.parse(dataStr);
          const chunkText = data.choices?.[0]?.delta?.content;
          if (chunkText) {
            yield { text: chunkText };
          }
        } catch (e) {}
      }
    }
  }
}

const DEFAULT_MODEL = "gemini-3.5-flash-lite";
const FALLBACK_MODELS = ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite", "gemini-3.8-flash"];

async function* generateContentStreamWithRetry(params: any, maxRetries = 4) {
  let attempt = 0;
  const requestParams = { ...params };
  if (!requestParams.model) {
    requestParams.model = DEFAULT_MODEL;
  }

  while (true) {
    try {
      const ai = getAiClient();
      const responseStream = await ai.models.generateContentStream(requestParams);
      // We will yield from this stream. If it throws during yield, it's harder to retry, but usually 503/429 happens on the initial await.
      for await (const chunk of responseStream) {
        yield chunk;
      }
      return;
    } catch (error: any) {
      attempt++;
      
      const errorStr = String(error?.message || error || "");
      const errorStatusStr = String(error?.status || "");
      const errorNestedStatusStr = String(error?.error?.status || "");
      const errorNestedCode = error?.error?.code || error?.code;

      const isRateLimitOrUnavailable = 
        errorStatusStr === "UNAVAILABLE" || 
        errorNestedStatusStr === "UNAVAILABLE" ||
        errorStatusStr === "DEADLINE_EXCEEDED" || 
        errorNestedStatusStr === "DEADLINE_EXCEEDED" ||
        errorStatusStr === "503" ||
        errorNestedStatusStr === "503" ||
        errorStatusStr === "504" ||
        errorNestedStatusStr === "504" ||
        errorNestedCode === 503 ||
        errorNestedCode === 504 ||
        errorNestedCode === 429 ||
        String(errorNestedCode) === "429" ||
        String(errorNestedCode) === "504" ||
        errorStatusStr === "RESOURCE_EXHAUSTED" ||
        errorNestedStatusStr === "RESOURCE_EXHAUSTED" ||
        errorStr.includes("503") ||
        errorStr.includes("504") ||
        errorStr.includes("429") ||
        errorStr.includes("UNAVAILABLE") ||
        errorStr.includes("DEADLINE") ||
        errorStr.toLowerCase().includes("deadline") ||
        errorStr.includes("EXHAUSTED") ||
        errorStr.includes("demand") ||
        errorStr.toLowerCase().includes("exhausted") ||
        errorStr.toLowerCase().includes("quota") ||
        errorStr.includes("temporary") ||
        errorStr.includes("fetch failed") ||
        errorStr.includes("timeout") ||
        errorStr.includes("Timeout");

      console.log(`[Gemini Stream] Request retry ${attempt}/${maxRetries} (Model: ${requestParams.model}, Status: ${errorStatusStr || errorNestedStatusStr}, Code: ${errorNestedCode}).`);

      if (isRateLimitOrUnavailable && attempt < maxRetries) {
        // Cascade to the next model in the fallback list to avoid hitting repeated 429 quota or 503 load spikes
        const nextModel = FALLBACK_MODELS[attempt % FALLBACK_MODELS.length];
        if (nextModel) {
          console.log(`[Gemini Stream Fallback] Cascading from ${requestParams.model} to ${nextModel}...`);
          requestParams.model = nextModel;
        }
        const delay = Math.min(Math.pow(1.5, attempt) * 1000 + Math.random() * 500, 3000);
        console.log(`[Gemini Stream Retry] Waiting ${delay.toFixed(0)}ms before attempt ${attempt + 1}...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        if (isRateLimitOrUnavailable && process.env.GROQ_API_KEY) {
          console.log(`[Gemini Stream Quota/Load] Giving up on Gemini after ${attempt} attempts. Falling back to Groq Llama 3.`);
          yield* callGroqFallbackStream(requestParams);
          return;
        }
        console.error(`[Gemini Stream Error] Final failure after ${attempt} attempts:`, errorStr);
        throw error;
      }
    }
  }
}

async function generateContentWithRetry(params: any, maxRetries = 4) {
  let attempt = 0;
  // Clone matching parameters to prevent modifying original inputs in-place across parallel requests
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
      const errorStatusStr = String(error?.status || "");
      const errorNestedStatusStr = String(error?.error?.status || "");
      const errorNestedCode = error?.error?.code || error?.code;

      const isRateLimitOrUnavailable = 
        errorStatusStr === "UNAVAILABLE" || 
        errorNestedStatusStr === "UNAVAILABLE" ||
        errorStatusStr === "DEADLINE_EXCEEDED" || 
        errorNestedStatusStr === "DEADLINE_EXCEEDED" ||
        errorStatusStr === "503" ||
        errorNestedStatusStr === "503" ||
        errorStatusStr === "504" ||
        errorNestedStatusStr === "504" ||
        errorNestedCode === 503 ||
        errorNestedCode === 504 ||
        errorNestedCode === 429 ||
        String(errorNestedCode) === "429" ||
        String(errorNestedCode) === "504" ||
        errorStatusStr === "RESOURCE_EXHAUSTED" ||
        errorNestedStatusStr === "RESOURCE_EXHAUSTED" ||
        errorStr.includes("503") ||
        errorStr.includes("504") ||
        errorStr.includes("429") ||
        errorStr.includes("UNAVAILABLE") ||
        errorStr.includes("DEADLINE") ||
        errorStr.toLowerCase().includes("deadline") ||
        errorStr.includes("EXHAUSTED") ||
        errorStr.includes("demand") ||
        errorStr.toLowerCase().includes("exhausted") ||
        errorStr.toLowerCase().includes("quota") ||
        errorStr.includes("temporary") ||
        errorStr.includes("fetch failed") ||
        errorStr.includes("timeout") ||
        errorStr.includes("Timeout");

      // Log attempts cleanly with model context
      console.log(`[Gemini API] Request retry ${attempt}/${maxRetries} (Model: ${requestParams.model}, Status: ${errorStatusStr || errorNestedStatusStr || "Unknown"}, Code: ${errorNestedCode || "Unknown"}).`);

      if (isRateLimitOrUnavailable && attempt < maxRetries) {
        // Cascade to the next model in the fallback list to avoid hitting repeated 429 quota or 503 load spikes
        const nextModel = FALLBACK_MODELS[attempt % FALLBACK_MODELS.length];
        if (nextModel) {
          console.log(`[Gemini Fallback] Cascading from ${requestParams.model} to ${nextModel}...`);
          requestParams.model = nextModel;
        }
        const delay = Math.min(Math.pow(1.5, attempt) * 1000 + Math.random() * 500, 3000);
        console.log(`[Gemini Retry] Waiting ${delay.toFixed(0)}ms before attempt ${attempt + 1}...`);
        await new Promise((resolve) => setTimeout(resolve, delay));
      } else {
        // If we ran out of retries, or it's not a temporary/rate limit error, throw the error
        if (isRateLimitOrUnavailable && process.env.GROQ_API_KEY) {
          console.log(`[Gemini Quota/Load] Giving up on Gemini after ${attempt} attempts. Falling back to Groq Llama 3.`);
          return await callGroqFallback(requestParams);
        }
        
        console.error(`[Gemini API Error] Final failure after ${attempt} attempts:`, errorStr);
        throw error;
      }
    }
  }
}

// AI Flashcard Generation Endpoint
app.post("/api/generate-deck", async (req, res) => {
  const { topic } = req.body;
  if (!topic || typeof topic !== "string") {
    return res.status(400).json({ error: "Topic is required and must be a string." });
  }

  try {
    const prompt = `Generate a set of 8-10 professional Japanese language flashcards on the theme: "${topic}". Target standard daily vocabulary suitable for general review (like JLPT N5 to N3 vocabulary). Provide both English and Indonesian translations, pronunciation readings, and simple grammar/kanji component breakdowns.`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction: "You are an expert Japanese vocabulary coach and bilingual dictionary editor. Create accurate, high-utility flashcards featuring highly relevant words, their Kana readings, and clear translations in both English and Indonesian. Provide logical kanji/kana component breakdowns that help learners remember them.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            cards: {
              type: Type.ARRAY,
              description: "Array of Japanese flashcards matching the request topic.",
              items: {
                type: Type.OBJECT,
                properties: {
                  word: { type: Type.STRING, description: "The Japanese word (using Kanji where appropriate, or Kana), e.g. '初めて'" },
                  reading: { type: Type.STRING, description: "The hiragana/katakana pronunciation reading of the word, e.g. 'はじめて'" },
                  definitionEn: { type: Type.STRING, description: "English definition/translation, with alternative meanings or parts of speech if applicable." },
                  definitionId: { type: Type.STRING, description: "Indonesian definition/translation (terjemahan bahasa Indonesia yang akurat)." },
                  breakdownEn: { type: Type.STRING, description: "English character breakdown or study note explaining kanji or visual elements, e.g., '初 - beginning, first time'" },
                  breakdownId: { type: Type.STRING, description: "Indonesian character breakdown or study note, e.g., '初 - permulaan, pertama kali'" }
                },
                required: ["word", "reading", "definitionEn", "definitionId", "breakdownEn", "breakdownId"]
              }
            }
          },
          required: ["cards"]
        }
      }
    });

    const resultText = response.text;
    if (!resultText) {
      throw new Error("No response received from Gemini.");
    }

    const parsedData = JSON.parse(resultText);
    res.json(parsedData);
  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal menghasilkan deck menggunakan AI.";
    
    const isOverload = error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      String(error.message).includes("503") ||
      String(error.message).includes("429") ||
      String(error.message).includes("demand") ||
      String(error.message).toLowerCase().includes("quota") ||
      String(error.status).includes("UNAVAILABLE");

    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) saat ini sedang sibuk atau kehabisan kuota gratis (High Demand / Quota Exceeded). Silakan tunggu sejenak dan coba kembali, atau tambahkan kartu baru secara manual.";
    }
    
    res.status(500).json({ error: userFriendlyMsg });
  }
});

// AI Paragraph/Text Parsing Endpoint
app.post("/api/parse-custom-text", async (req, res) => {
  const { text } = req.body;
  if (!text || typeof text !== "string") {
    return res.status(400).json({ error: "Text is required and must be a string." });
  }

  try {
    const prompt = `You are a high-fidelity translator and Japanese dictionary parser.
The user will provide either a list of Japanese vocabulary words/phrases, OR a continuous paragraph of Japanese text.
Your absolute goal is to meticulously extract EVERY SINGLE meaningful Japanese word (nouns, verbs, adjectives, adverbs) or Kanji listed in the user's input text into a distinct card in the "cards" array.

User Input Text:
"""
${text}
"""

Parsing and Mapping Rules:
1. If the text is a formatted list, scan line-by-line. If the text is a continuous paragraph, read through it carefully and extract EVERY significant word (avoiding only basic grammar particles like は, が, に, etc., but keeping all nouns, verbs, adjectives).
2. For every vocabulary term, word, kanji character, or line indicating a word:
   - extract it as a SEPARATE, INDEPENDENT card object.
   - Do NOT skip any meaningful word. If there are 28 distinct words in a paragraph, extract all 28.
   - Do NOT combine multiple words into a single card.
3. For vocabulary lines with formatting (e.g., "暖かい (あたたかい) = Hangat"), map them cleanly to word, reading, and definitions.
4. For single Kanji words, the word is the Kanji itself, reading is its standard reading, and definitions explain its core meaning.
5. "breakdownEn" and "breakdownId" MUST explain the Kanji radical/component parts in English and Indonesian respectively. If the word has no Kanji, explain its etymology or usage briefly.
6. All 6 fields (word, reading, definitionEn, definitionId, breakdownEn, breakdownId) are strictly REQUIRED for each card.
7. MAXIMIZE EXTRACTION: It is better to extract too many valid words than to miss some. Double-check your extraction!`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction: "You are an expert bilingual Japanese dictionary compiler. Your task is to inspect raw text lists, sentences, or paragraph fragments supplied by the user, find the core Japanese terms, reconstruct their correct base dictionary writings, identify their exact hiragana/katakana readings, and supply detailed translation glosses and morpho-semantic component breakdowns in both English and Indonesian.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            cards: {
              type: Type.ARRAY,
              description: "Extracted vocabulary cards from the user text input.",
              items: {
                type: Type.OBJECT,
                properties: {
                  word: { type: Type.STRING, description: "The Japanese word/kanji extracted from text." },
                  reading: { type: Type.STRING, description: "Furigana/kana reading, e.g. 'はじめて'" },
                  definitionEn: { type: Type.STRING, description: "Clear English definition." },
                  definitionId: { type: Type.STRING, description: "Clear Indonesian translation." },
                  breakdownEn: { type: Type.STRING, description: "Kanji radical/component analysis in English." },
                  breakdownId: { type: Type.STRING, description: "Kanji radical/component analysis in Indonesian." }
                },
                required: ["word", "reading", "definitionEn", "definitionId", "breakdownEn", "breakdownId"]
              }
            }
          },
          required: ["cards"]
        }
      }
    });

    const resultText = response.text;
    if (!resultText) {
      throw new Error("No response received from Gemini.");
    }

    const parsedData = JSON.parse(resultText);
    res.json(parsedData);
  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal mengurai teks dan menyusun kartu kosa kata.";
    
    const isOverload = 
      error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      String(error.message).includes("503") ||
      String(error.message).includes("429") ||
      String(error.message).includes("demand") ||
      String(error.message).toLowerCase().includes("quota") ||
      String(error.status).includes("UNAVAILABLE");

    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) saat ini sedang sibuk atau kehabisan kuota gratis (High Demand / Quota Exceeded). Silakan tunggu sejenak dan coba kembali, atau tambahkan kartu baru secara manual.";
    }
    
    res.status(500).json({ error: userFriendlyMsg });
  }
});

// AI Bunpou (Grammar) Parsing Endpoint
app.post("/api/parse-bunpou", async (req, res) => {
  const { text } = req.body;
  if (!text || typeof text !== "string") {
    return res.status(400).json({ error: "Text is required and must be a string." });
  }

  try {
    const prompt = `You are an expert Japanese grammar (Bunpou) teacher and course creator.
The user will provide a Japanese sentence, paragraph, or a list of grammar points they are studying.
Your task is to extract EACH distinct Japanese grammar pattern (bunpou) found in the text and generate an extremely detailed, comprehensive study card for it.

User Input Text:
"""
${text}
"""

Rules to satisfy the user's need for deep understanding of grammar:
1. Identify the core grammar patterns (e.g., ～てはいけない, ～かもしれない, ～ばよかった).
2. For each pattern, create a SEPARATE card.
3. Fill the fields with extreme detail as follows:
   - "word": The grammar pattern itself (using tildes like ～てみる).
   - "reading": Arti singkat atau rangkuman makna pola tata bahasa dalam Bahasa Indonesia.
   - "definitionId": Penjelasan tata bahasa SANGAT DETAIL dalam Bahasa Indonesia. Anda WAJIB menyertakan 3 bagian terpisah di dalamnya:
     a) **RUMUS PENYAMBUNGAN (Grammatical Formula)**: Tuliskan menggunakan aksara Jepang (Kanji/Hiragana/Katakana) untuk kategori tata bahasa, seperti "動詞" (Kata Kerja), "名詞" (Kata Benda), "い形容詞" (Kata Sifat-i), "な形容詞" (Kata Sifat-na), dan "普通形" (Bentuk Biasa). Contoh penulisan rumus: "動詞 普通形 + はずがない" atau "名詞 + の + はずがない" atau "な形容詞 + な + ように".
     b) **KONDISI & NUANSA PENGGUNAAN**: Jelaskan di kondisi/situasi apa saja pola ini boleh atau tidak boleh digunakan dalam Bahasa Indonesia (misal: nuansa formal vs kasual, emosi pembicara, pembatasan kalimat negatif).
     c) **MULTI-ARTI / VARIASI MAKNA**: Jika pola tata bahasa ini memiliki lebih dari 1 arti/fungsi yang berbeda tergantung konteksnya, jabarkan dan bedakan masing-masing makna tersebut secara terpisah dan terstruktur agar pengguna paham sampai ke akarnya!
   - "definitionEn": The same level of extreme detail as definitionId but written in English, clearly outlining:
     a) **CONJUGATION FORMULA** (using Japanese grammatical terms like 動詞, 名詞, い形容詞, な形容詞, 普通形, て形, etc.).
     b) **USAGE CONDITIONS & NUANCES** (Social context, formal/informal, speaker's feelings).
     c) **MULTIPLE MEANINGS / VARIATIONS** (If a pattern has more than 1 distinct meaning or context, separate and explain each clearly).
   - "breakdownEn": At least 2-3 natural Japanese example sentences illustrating the different usages, with English translations. IMPORTANT: Japanese text MUST contain inline furigana for Kanji written inside parentheses right after the Kanji (e.g., 漢字(かんじ), for example: "今日(きょう)は暖(あたた)かくて"). Do NOT generate separate Romaji readings.
   - "breakdownId": At least 2-3 natural Japanese example sentences illustrating the different usages, with Indonesian translations. IMPORTANT: Japanese text MUST contain inline furigana for Kanji written inside parentheses right after the Kanji (e.g., 漢字(かんじ), for example: "今日(きょう)は暖(あたた)かくて"). Do NOT generate separate Romaji readings at all, as Furigana is enough.
4. Ensure all 6 fields are completed thoroughly with professional formatting for every extracted grammar point.`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction: "You are an expert Japanese language instructor specializing in grammar. You create high-quality, extremely detailed, clear, and bilingual (English/Indonesian) grammar flashcards from raw user text, with a focus on deep grammatical rules, particle connections, conjugation formulas, and usage nuances.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            cards: {
              type: Type.ARRAY,
              description: "Extracted grammar cards from the user text.",
              items: {
                type: Type.OBJECT,
                properties: {
                  word: { type: Type.STRING, description: "The grammar pattern (e.g., '～に違いない')" },
                  reading: { type: Type.STRING, description: "Arti singkat dalam Bahasa Indonesia (e.g., 'Pasti / Tidak salah lagi')" },
                  definitionEn: { type: Type.STRING, description: "English grammar rule explanation." },
                  definitionId: { type: Type.STRING, description: "Indonesian grammar rule explanation." },
                  breakdownEn: { type: Type.STRING, description: "Example sentences with English translation." },
                  breakdownId: { type: Type.STRING, description: "Example sentences with Indonesian translation." }
                },
                required: ["word", "reading", "definitionEn", "definitionId", "breakdownEn", "breakdownId"]
              }
            }
          },
          required: ["cards"]
        }
      }
    });

    const resultText = response.text;
    if (!resultText) {
      throw new Error("No response received from Gemini.");
    }

    const parsedData = JSON.parse(resultText);
    res.json(parsedData);
  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal mengurai teks bunpou.";
    
    const isOverload = 
      error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      String(error.message).includes("503") ||
      String(error.message).includes("429") ||
      String(error.message).includes("demand") ||
      String(error.message).toLowerCase().includes("quota") ||
      String(error.status).includes("UNAVAILABLE");

    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) saat ini sedang sibuk atau kehabisan kuota gratis (High Demand / Quota Exceeded). Silakan tunggu sejenak dan coba kembali.";
    }
    
    res.status(500).json({ error: userFriendlyMsg });
  }
});

// AI Japanese Quiz Generation Endpoint
app.post("/api/generate-quiz", async (req, res) => {
  const { cards, limit = 10, quizTypes = ['similar-kanji', 'similar-vocab', 'synonym'], excludeWords = [] } = req.body;
  
  if (!cards || !Array.isArray(cards) || cards.length === 0) {
    return res.status(400).json({ error: "Cards array is required and cannot be empty." });
  }

  const requestedLimit = Math.min(Math.max(Number(limit) || 10, 1), 30);

  try {
    const cardsSummary = cards.map((c: any) => `- Word: "${c.word}", Reading: "${c.reading}", Meaning EN: "${c.definitionEn}", Meaning ID: "${c.definitionId}"`).join("\n");

    let excludePrompt = "";
    if (Array.isArray(excludeWords) && excludeWords.length > 0) {
      excludePrompt = `\nCRITICAL RULE: Do NOT generate questions testing or focusing on any of the following Japanese words/Kanji: [${excludeWords.join(", ")}]. Choose other vocabulary words or Kanji characters from the cards summary list instead, so we don't have repeating questions.`;
    }

    const prompt = `Generate exactly ${requestedLimit} Japanese multiple-choice quiz questions based on or inspired by the following vocabulary, kanji, or grammar (bunpou) deck cards:
"""
${cardsSummary}
"""${excludePrompt}

Please distribute the questions across the following requested types: ${quizTypes.join(', ')}.

Rules for each question type:
1. 'similar-kanji' (Kanji Mirip):
   - Focus on a Kanji from the deck's cards (or words containing them).
   - Find visually similar Kanji (e.g., 待 vs 持, 暖 vs 緩, 類 vs 類, 鳥 vs 烏, 内 vs 肉, 開 vs 閉, etc.).
   - Create a Japanese sentence using full Kanji where appropriate (no furigana/kana for the target word). Place a '____' for the target word or target Kanji.
   - The 4 options must be 4 visually similar Kanji characters (or words containing them) so the user has to tell them apart.
   - For example: "昨日、友達を駅で____ちました。" (options: 待, 持, 特, 侍).
   
2. 'similar-vocab' (Kosa Kata Mirip):
   - Focus on a vocabulary word from the deck's cards.
   - Pair it with confusingly similar words in meaning or usage (e.g., 暖かい vs 温かい, 始める vs 始まる, 使う vs 利用する, 聞く vs 聴く, etc.).
   - Create a Japanese sentence with a '____' blank.
   - The 4 options must include the target word and the confusingly similar words.
   - Explain the exact nuance differences in Indonesian (e.g. why 暖かい is for air temperature but 温かい is for physical objects).

3. 'synonym' (Sinonim):
   - Focus on a vocabulary word from the deck's cards.
   - Create a Japanese sentence with a '____' blank where this word or its close synonym fits perfectly.
   - The 4 options must include the correct synonym and 3 incorrect distractors.
   - Or, create a sentence containing a target word, and the question asks "____ に入る最も近い意味 di dalam kalimat adalah apa?" where the options are synonyms.
   - Explain why the chosen synonym is correct in that context in Indonesian.

4. 'bunpou-mcq' (Pilihan Ganda Penggunaan Bunpou):
   - Focus on a grammar pattern (bunpou) from the deck's cards (e.g., ～てはいけない, ～かもしれない, ～わけにはいかない).
   - Create a Japanese sentence with a '____' blank where this grammar pattern fits perfectly.
   - The 4 options must be 4 unique Japanese grammar patterns/attachments (the correct one, and 3 incorrect distractors that have either wrong grammatical connection/conjugation or inappropriate meaning).
   - Explain the usage, attachment rules (sambungan/koneksi), and context of the grammar pattern in Indonesian.

5. 'bunpou-star' (Menyusun Kalimat Rumpang - JLPT Star):
   - Focus on a grammar pattern (bunpou) from the deck's cards to test sentence structure.
   - Create a full, natural Japanese sentence containing that grammar pattern.
   - Select a continuous segment of the sentence containing 4 elements (words, particles, or phrases) and scramble them into 4 options (e.g., options 1, 2, 3, 4).
   - In the 'question' field, replace that segment with 4 blanks and a star (★) on the 3rd blank, such as: "昨日は ____ ____ ★ ____ 行きませんでした。" or "健康のために、毎日 ____ ____ ★ ____ しています。"
   - The 'correctAnswer' MUST match the exact option segment that fits in the 3rd blank (the star ★ position).
   - The overall summary in 'explanation.overall' MUST start with: "Arti: [Terjemahan kalimat lengkap ke Bahasa Indonesia] | Penjelasan: Susunan kalimat yang benar adalah: [Kalimat Jepang Lengkap]. [Penjelasan tata bahasa/bunpou dan partikel di dalam kalimat ini dalam Bahasa Indonesia]".

6. 'bunpou-writing' (Tantangan Menulis & Bedah Anatomi AI):
   - Focus on a grammar pattern (bunpou) from the deck's cards.
   - Design a realistic daily-life Indonesian scenario requiring the user to construct a Japanese sentence using this pattern.
   - In the 'question' field, output this scenario formatted EXACTLY as: "Tantangan Menulis: **[Word]**\n\nSkenario: [Indonesian scenario description]\n\nPetunjuk: [Grammar/conjugation formula/particle attachment tips]".
   - The 'correctAnswer' MUST be the exact grammar pattern (e.g., ～わけにはいかない).
   - The 'options' and 'optionsWithFurigana' MUST contain exactly 4 unique grammar patterns/conjugations (the correctAnswer grammar pattern itself, and 3 other related patterns) for schema compatibility.
   - In 'explanation.overall', write: "Pola: [Word] | Penjelasan: [Penjelasan arti, kegunaan, dan formula sambungan grammar dalam Bahasa Indonesia]".

All explanations for correct and incorrect options, as well as the overall summary, MUST be in Bahasa Indonesia. 
The overall summary (the 'overall' field in the 'explanation' object) MUST explicitly start with the full translation of the question sentence (or the explanation for bunpou-writing), followed by the explanation of the context, nuance, or meaning of the correct word in that sentence. 
Format it strictly as: "Arti: [Terjemahan kalimat ke Bahasa Indonesia] | Penjelasan: [Penjelasan konteks, maksud, atau nuansa kata tersebut di dalam kalimat]". For 'bunpou-writing', start it with: "Pola: [Word] | Penjelasan: [Penjelasan arti, kegunaan, dan formula sambungan grammar]". Keep it highly educational yet clear and concise (maximum 2-3 short sentences total) to ensure super fast generation and loading times. Ensure high accuracy and natural Japanese sentences.

CRITICAL REQUIREMENT FOR MULTIPLE CHOICE OPTIONS:
- Every question must have exactly 4 options.
- All 4 options in the 'options' array MUST be completely unique and distinct (no duplicate choices, no repeating words, no visually identical options).
- The 'correctAnswer' MUST match one of these 4 unique options EXACTLY.
- The 'optionsWithFurigana' array MUST contain exactly 4 unique choices in the exact same order as 'options'.

For each generated question, you MUST also provide:
- 'questionWithFurigana': The exact same Japanese sentence or text as in the 'question' field, but with furigana rendered using HTML <ruby> and <rt> tags for all kanji words (excluding the blank '____' itself). Example: "<ruby>昨日<rt>きのう</rt></ruby>に<ruby>駅<rt>えき</rt></ruby>で..."
- 'optionsWithFurigana': Exactly 4 strings corresponding to the 'options' field, but with kanji words formatted with HTML <ruby> and <rt> tags for furigana. Example: ["<ruby>待<rt>ま</rt></ruby>つ", "<ruby>持<rt>も</rt></ruby>つ", ...]`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction: "You are an expert Japanese linguist, JLPT exam designer, and bilingual Japanese-Indonesian teacher. You create highly professional Japanese multiple-choice, sentence rearrangement (JLPT Star), and sentence writing challenge quiz questions that test grammar, conjugation, particles, nuance, similar kanji shapes, and vocabulary synonyms. Your explanations are clear, educational, friendly, and written in grammatically perfect Bahasa Indonesia.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            questions: {
              type: Type.ARRAY,
              description: "Array of generated Japanese multiple-choice quiz questions.",
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING, description: "A unique identifier for the question (e.g., 'q1', 'q2')." },
                  type: { type: Type.STRING, description: "Type of the question: must be 'similar-kanji', 'similar-vocab', 'synonym', 'bunpou-mcq', 'bunpou-star', or 'bunpou-writing'" },
                  question: { type: Type.STRING, description: "The Japanese sentence with blanks or indicating the question text." },
                  questionWithFurigana: { type: Type.STRING, description: "The same Japanese sentence as 'question', but with kanji words formatted with HTML ruby and rt tags for furigana." },
                  targetWord: { type: Type.STRING, description: "The primary Japanese word, grammar pattern, or kanji from the deck being tested." },
                  options: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                    description: "Exactly 4 options in Japanese."
                  },
                  optionsWithFurigana: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                    description: "Exactly 4 options in Japanese, with kanji words formatted with HTML ruby and rt tags for furigana."
                  },
                  correctAnswer: { type: Type.STRING, description: "The correct option. Must exactly match one of the items in the options array." },
                  explanation: {
                    type: Type.OBJECT,
                    properties: {
                      overall: { type: Type.STRING, description: "Detailed explanation of the concept, difference in nuance, kanji strokes, or synonym usage in Bahasa Indonesia." },
                      optionsExplanation: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            option: { type: Type.STRING, description: "The option string." },
                            isCorrect: { type: Type.BOOLEAN },
                            explanation: { type: Type.STRING, description: "Explanation in Bahasa Indonesia why this option is correct or incorrect." }
                          },
                          required: ["option", "isCorrect", "explanation"]
                        }
                      }
                    },
                    required: ["overall", "optionsExplanation"]
                  }
                },
                required: ["id", "type", "question", "questionWithFurigana", "targetWord", "options", "optionsWithFurigana", "correctAnswer", "explanation"]
              }
            }
          },
          required: ["questions"]
        }
      }
    });

    const resultText = response.text;
    if (!resultText) {
      throw new Error("No response received from Gemini.");
    }

    const parsedData = JSON.parse(resultText);

    // Filter out any questions with duplicate options to guarantee 100% uniqueness
    if (parsedData && Array.isArray(parsedData.questions)) {
      parsedData.questions = parsedData.questions.filter((q: any) => {
        if (!q.options || !Array.isArray(q.options) || q.options.length !== 4) return false;
        const uniqueSet = new Set(q.options.map((o: any) => String(o).trim()));
        if (uniqueSet.size !== 4) {
          console.log(`Filtering out question ${q.id} due to duplicate options:`, q.options);
          return false;
        }
        return true;
      });

      parsedData.questions = parsedData.questions.map((q: any) => {
        if (Array.isArray(q.options)) {
          // Create indices [0, 1, 2, 3] and shuffle them
          const indices = q.options.map((_: any, i: number) => i);
          for (let i = indices.length - 1; i > 0; i--) {
            const j = Math.floor(Math.random() * (i + 1));
            const temp = indices[i];
            indices[i] = indices[j];
            indices[j] = temp;
          }

          // Reorder options
          const shuffledOptions = indices.map((idx: number) => q.options[idx]);
          
          // Reorder optionsWithFurigana in sync
          const shuffledOptionsWithFurigana = Array.isArray(q.optionsWithFurigana)
            ? indices.map((idx: number) => q.optionsWithFurigana[idx])
            : undefined;

          // Reorder optionsExplanation in sync by matching option string values
          let shuffledOptionsExplanation = undefined;
          if (q.explanation && Array.isArray(q.explanation.optionsExplanation)) {
            const origExps = q.explanation.optionsExplanation;
            shuffledOptionsExplanation = shuffledOptions.map((opt: string) => {
              const matched = origExps.find((exp: any) => exp.option === opt);
              if (matched) return matched;
              // fallback if not found
              return {
                option: opt,
                isCorrect: opt === q.correctAnswer,
                explanation: opt === q.correctAnswer ? "Pilihan jawaban yang benar." : "Pilihan jawaban ini tidak tepat."
              };
            });
          }

          q.options = shuffledOptions;
          if (shuffledOptionsWithFurigana) {
            q.optionsWithFurigana = shuffledOptionsWithFurigana;
          }
          if (shuffledOptionsExplanation) {
            q.explanation.optionsExplanation = shuffledOptionsExplanation;
          }
        }
        return q;
      });
    }

    res.json(parsedData);
  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal membuat soal latihan menggunakan AI.";
    
    const isOverload = 
      error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      String(error.message).includes("503") ||
      String(error.message).includes("429") ||
      String(error.message).includes("demand") ||
      String(error.message).toLowerCase().includes("quota") ||
      String(error.status).includes("UNAVAILABLE");

    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) sedang mengalami beban tinggi atau kehabisan kuota gratis. Silakan tunggu beberapa saat dan coba lagi.";
    }
    
    res.status(500).json({ error: userFriendlyMsg });
  }
});

// Endpoint: Deep explanation of a quiz question on demand
app.post("/api/explain-question-deep", async (req, res) => {
  const { question, options, correctAnswer, type, currentExplanation } = req.body;
  if (!question || !options || !correctAnswer) {
    return res.status(400).json({ error: "Missing required fields (question, options, correctAnswer)." });
  }

  try {
    const prompt = `Explain this Japanese multiple choice quiz question in a highly detailed, professional, and easy-to-understand manner:
- **Question**: "${question}"
- **Options**: ${JSON.stringify(options)}
- **Correct Answer**: "${correctAnswer}"
- **Question Type**: "${type || 'vocabulary'}"
- **Short Explanation**: "${currentExplanation || ''}"

Please provide a comprehensive study guide and detailed breakdown in Bahasa Indonesia using Markdown. Include:
1. **Terjemahan & Arti Kalimat**: Provide full Indonesian translation of the question and explains the overall situation/context.
2. **Bedah Pilihan Jawaban (Kenapa Benar / Kenapa Salah)**: Explain clearly why the correct option is the best fit, and dissect why other options are incorrect or contextually inappropriate. Mention any differences in nuance.
3. **Penjelasan Tata Bahasa / Kosakata**: Break down key grammar patterns or kanji parts involved in the question.
4. **Contoh Kalimat Tambahan**: Provide 1-2 practical, natural Japanese sentences with furigana (using parentheses like 漢字(かんじ) or similar) and Indonesian translations to help the student learn similar contexts. DO NOT generate separate Romaji readings at all, as Furigana is enough.

Keep the tone encouraging, warm, and highly educational like a native Japanese sensei. CRITICAL RULE: Never use LaTeX mathematical syntax or blocks (such as $$, $, \text{}, etc.) to write grammar structures, formulas, or sentence patterns. Write them using standard plain text or simple bold styling instead (e.g. use "**A** + **B**" instead of math blocks).`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction: "You are a friendly, highly skilled, bilingual Japanese language professor and mentor. You explain difficult Japanese kanji, vocabulary, synonyms, and grammar concepts in Bahasa Indonesia with great clarity, using beautiful Markdown formatting. CRITICAL: Under no circumstances should you ever use LaTeX math tags or notation ($$, $, \\text{}, etc.). Write any formulas, sentence structures, or structural rules using plain text and simple bolding (e.g. '**A** + **B**'). WAJIB: Bagian rumus tata bahasa (grammar formulas) dan kategori tata bahasa harus ditulis menggunakan aksara asli Jepang (seperti 動詞, 名詞, い形容詞, な形容詞, 普通形, て形, dll.). Untuk contoh kalimat bahasa Jepang, dilarang keras menyertakan pelafalan Romaji. Sebagai gantinya, wajib menuliskan Furigana langsung di dalam tanda kurung setelah Kanji terkait, contohnya: '漢字(かんじ)' atau '今日(きょう)はいい天気(てんき)ですね。' agar sistem bisa merendernya dengan baik. Cukup tulis huruf Jepang asli dengan Furigana tanpa Romaji.",
      }
    });

    const resultText = response.text;
    res.json({ explanationMarkdown: resultText });
  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal membuat penjelasan detail dari AI.";
    
    const isOverload = 
      error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      (error.message && error.message.includes("429"));
    if (!isOverload) {
      console.error("API Error:", error);
    }
      
    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) sedang mengalami beban tinggi atau kehabisan kuota gratis. Silakan tunggu beberapa saat dan coba lagi.";
    }

    res.status(isOverload ? 503 : 500).json({ error: userFriendlyMsg });
  }
});

// Endpoint: Verify item (flashcard or quiz question) and generate custom micro-lecture
app.post("/api/verify-and-lecture", async (req, res) => {
  const { itemType, itemDetails, userDoubt, isBunpou } = req.body;
  if (!itemType || !itemDetails) {
    return res.status(400).json({ error: "Missing required fields (itemType, itemDetails)." });
  }

  const parsedIsBunpou = isBunpou || itemDetails?.isBunpou || 
    (itemDetails?.definitionId && (
      itemDetails.definitionId.includes("RUMUS PENYAMBUNGAN") || 
      itemDetails.definitionId.includes("KONDISI & NUANSA") || 
      itemDetails.definitionId.includes("a)") || 
      itemDetails.definitionId.includes("b)")
    )) || false;

  try {
    let prompt = "";
    if (itemType === "flashcard" && parsedIsBunpou) {
      prompt = 'You are a Japanese language expert and master grammarian. A student has flagged this Japanese Grammar (Bunpou) flashcard for review. They might have a doubt, suspect a mistake, or want a detailed breakdown/lecture.\n- **Item Type**: "flashcard (Tata Bahasa / Bunpou)"\n- **Item Details**: ' + JSON.stringify(itemDetails) + '\n- **Student\'s Custom Note / Doubt**: "' + (userDoubt || 'Tidak ada pesan khusus dari pengguna.') + '"\n\nPlease perform a thorough review and write a warm, expert response in Bahasa Indonesia using beautiful Markdown. CRITICAL RULE: Never use LaTeX mathematical syntax or blocks (such as $$, $, \\text{}, etc.). Write them using standard plain text or simple bold styling instead.\n\nOUTPUT FORMAT INSTRUCTIONS:\nFirst, write an EXTREMELY LONG, in-depth, and comprehensive expert explanation (at least 4-5 paragraphs) in Bahasa Indonesia.\nThen, on a new line at the very end of your response, write exactly the marker ___DATA___ followed by a JSON object containing the error analysis.\nThe JSON object must follow this exact structure:\n{\n  "isErroneous": boolean, // True if there is a mistake in the original item\n  "correctedItem": { ... } | null // The corrected item if isErroneous is true\n}\nDo not write anything after the JSON.\n\nCRITICAL FORMATTING RULES FOR BUNPOU correctedItem (if isErroneous is true):\n1. "word" MUST contain ONLY the Japanese grammar pattern itself (using tildes like "～（かの）ようだ"). Keep it short.\n2. "reading" MUST contain ONLY the short Indonesian translation or concise meaning summary.\n3. "definitionId" MUST contain the extremely detailed grammar rule explanation in Bahasa Indonesia, structured exactly with these three parts:\n   a) **RUMUS PENYAMBUNGAN (Grammatical Formula)**\n   b) **KONDISI & NUANSA PENGGUNAAN**\n   c) **MULTI-ARTI / VARIASI MAKNA**\n4. "definitionEn" MUST contain the same level of extremely detailed grammar rule explanation in English.\n5. "breakdownId" MUST contain ONLY the detailed example sentences in Japanese with inline furigana inside parentheses (e.g., 漢字(かんじ)) and Indonesian translation.\n6. "breakdownEn" MUST contain ONLY the detailed example sentences in Japanese with inline furigana inside parentheses and English translation.';
    } else {
      prompt = 'You are a Japanese language expert. A student has flagged this Japanese learning item. They might have a doubt, suspect a mistake, or want a detailed breakdown/lecture on it.\n- **Item Type**: "' + itemType + '"\n- **Item Details**: ' + JSON.stringify(itemDetails) + '\n- **Student\'s Custom Note / Doubt**: "' + (userDoubt || 'Tidak ada pesan khusus dari pengguna.') + '"\n\nPlease perform a thorough review and write a VERY DETAILED, comprehensive, warm, expert response in Bahasa Indonesia using beautiful Markdown. You MUST include:\n1. Detailed breakdown of the word/kanji (etymology, radicals if applicable).\n2. Nuance and usage context (formal vs casual, dll).\n3. 2-3 Example sentences in Japanese with furigana (in parentheses) and Indonesian translations.\n4. Similar words and how to differentiate them.\nCRITICAL RULE: Never use LaTeX mathematical syntax or blocks.\n\nOUTPUT FORMAT INSTRUCTIONS:\nFirst, write an EXTREMELY LONG, in-depth, and comprehensive expert explanation (at least 4-5 paragraphs) in Bahasa Indonesia.\nThen, on a new line at the very end of your response, write exactly the marker ___DATA___ followed by a JSON object containing the error analysis.\nThe JSON object must follow this exact structure:\n{\n  "isErroneous": boolean, // True if there is a mistake in the original item\n  "correctedItem": { ... } | null // The corrected item if isErroneous is true\n}\nDo not write anything after the JSON.\n\nCRITICAL FORMATTING RULES FOR VOCABULARY correctedItem (if isErroneous is true):\n1. The "word" and "reading" fields must only contain the Japanese word/grammar pattern and its kana reading.\n2. The "definitionEn" and "definitionId" fields MUST contain ONLY short, concise meanings/translations (max 1 or 2 lines).\n3. DO NOT write long detailed explanations inside "definitionEn" or "definitionId". \n4. Instead, put any long explanations, grammar notes, or custom Indonesian explanations in "breakdownId" and "breakdownEn".\nIf it\'s a quiz question, the "correctAnswer" must match one of the options exactly.';
    }

    let responseStream = generateContentStreamWithRetry({
        model: DEFAULT_MODEL,
        contents: prompt,
        config: {
          systemInstruction: "You are an elite Japanese language professor and language specialist. You explain Japanese vocabulary, grammar, spelling, and culture to Indonesian students in a highly organized, supportive, and scholarly manner.",
        }
      });

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');

    let fullText = "";
    for await (const chunk of responseStream) {
      if (chunk.text) {
        fullText += chunk.text;
        res.write(`data: ${JSON.stringify({ type: 'chunk', text: chunk.text })}\n\n`);
      }
    }

    let isErroneous = false;
    let correctedItem = null;
    let lectureMarkdown = fullText;
    const marker = "___DATA___";
    const markerIndex = fullText.lastIndexOf(marker);
    if (markerIndex !== -1) {
      lectureMarkdown = fullText.substring(0, markerIndex).trim();
      const jsonStr = fullText.substring(markerIndex + marker.length).trim().replace(/\r/g, "");
      try {
        const data = JSON.parse(jsonStr.replace(/```json/g, "").replace(/```/g, ""));
        isErroneous = data.isErroneous || false;
        correctedItem = data.correctedItem || null;
      } catch (e) {
        console.error("Failed to parse verification JSON", jsonStr);
      }
    }

    res.write(`data: ${JSON.stringify({ type: 'complete', isErroneous, correctedItem, lectureMarkdown })}\n\n`);
    res.end();

  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal membuat penjelasan detail dari AI.";
    
    const isOverload = error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      (error.message && error.message.includes("429"));
    if (!isOverload) {
      console.error("API Error:", error);
    }
      
    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) sedang mengalami beban tinggi atau kehabisan kuota gratis. Silakan tunggu beberapa saat dan coba lagi.";
    }

    if (!res.headersSent) {
      res.status(isOverload ? 503 : 500).json({ error: userFriendlyMsg });
    } else {
      res.write(`data: ${JSON.stringify({ type: 'error', error: userFriendlyMsg })}\n\n`);
      res.end();
    }
  }
});

// Endpoint: Challenge Mode
app.post("/api/probe-bunpou-challenge", async (req, res) => {
  const { word, reading, definitionId } = req.body;
  if (!word) {
    return res.status(400).json({ error: "Missing required parameter: word." });
  }

  try {
    const prompt = `You are a creative Japanese Sensei. Create a custom sentence writing challenge in Bahasa Indonesia for this grammar pattern (bunpou):
- Pattern: "${word}"
- Meaning: "${reading || ''}"
- Description: "${definitionId || ''}"

Please provide:
1. **Tantangan Menulis (Challenge Scenario)**: A realistic, practical daily-life or business scenario where the student must write a natural Japanese sentence using this pattern. Keep the scenario interesting (e.g., rejecting an invite, expressing high probability, expressing deep regret, etc.).
2. **Petunjuk Konstruksi (Grammar Hints)**: A small hint about what verb forms, conjugations, or particles to watch out for.

Output your response as a JSON object with fields "challengeText" and "hints". Keep it engaging and highly educational. DO NOT use LaTeX math.`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction: "You are a friendly Japanese Sensei. You output JSON matching the schema: { challengeText: string, hints: string }.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            challengeText: { type: Type.STRING, description: "Scenario description in Indonesian requiring the user to write a Japanese sentence." },
            hints: { type: Type.STRING, description: "Tips/hints in Indonesian about conjugations or particle rules." }
          },
          required: ["challengeText", "hints"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json(parsed);
  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal membuat tantangan menulis.";
    
    const isOverload = error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      (error.message && error.message.includes("429"));
    if (!isOverload) {
      console.error("API Error:", error);
    }
      
    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) sedang mengalami beban tinggi atau kehabisan kuota gratis. Silakan tunggu beberapa saat dan coba lagi.";
    }

    res.status(isOverload ? 503 : 500).json({ error: userFriendlyMsg });
  }
});

// Endpoint: Evaluate a user-written sentence for grammatical and contextual correctness
app.post("/api/probe-bunpou-sentence", async (req, res) => {
  const { word, sentence, challengeText } = req.body;
  if (!word || !sentence) {
    return res.status(400).json({ error: "Missing required parameters: word, sentence." });
  }

  try {
    const prompt = `Evaluate this Japanese sentence written by a student attempting to use the grammar pattern (bunpou) "${word}":
- Pattern to use: "${word}"
- Student's sentence: "${sentence}"
- Scenario challenge: "${challengeText || 'Free writing challenge'}"

You must thoroughly inspect:
1. **Sintaksis & Konjugasi**: Is the word form right before the pattern correct? (e.g. did they use plain-form when they should have used dictionary form? Did they conjugate a Verb-Te correctly?).
2. **Partikel**: Are all particle associations correct? (e.g. did they write KBに instead of KBの, etc.).
3. **Kesesuaian Nuansa/Situasi**: Does their sentence sound natural, or is it awkward/socially inappropriate in Japanese?

Please generate a detailed diagnostic evaluation in Bahasa Indonesia. Format your response strictly in JSON matching the specified schema.
CRITICAL FORMATTING RULE: Never use LaTeX math structures (like $$, $, \\text{}, etc.). Use normal text or simple bolding instead.`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction: "You are an elite bilingual Japanese grammar specialist. You analyze user sentences with extreme precision, grading syntax and nuance, and explaining grammatical roots in Indonesian. You output valid JSON.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            syntaxScore: { type: Type.INTEGER, description: "Grammatical & conjugation correctness score from 0 to 100." },
            nuanceScore: { type: Type.INTEGER, description: "Contextual naturalness and social nuance score from 0 to 100." },
            conjugationCorrect: { type: Type.BOOLEAN, description: "True if the word form before/after the bunpou pattern is perfectly conjugated." },
            particleCorrect: { type: Type.BOOLEAN, description: "True if particles are used flawlessly in the sentence." },
            analysisId: { type: Type.STRING, description: "Detailed structural evaluation and feedback in Bahasa Indonesia using beautiful Markdown. Explain exactly *why* it is correct or incorrect to its grammatical roots." },
            corrections: { type: Type.STRING, description: "Suggested natural alternatives in Japanese with Kanji/Hiragana, inline Furigana inside parentheses like 漢字(かんじ), and Indonesian translations. DO NOT include Romaji." }
          },
          required: ["syntaxScore", "nuanceScore", "conjugationCorrect", "particleCorrect", "analysisId", "corrections"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json(parsed);
  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal mengevaluasi kalimat Anda.";
    
    const isOverload = error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      (error.message && error.message.includes("429"));
    if (!isOverload) {
      console.error("API Error:", error);
    }
      
    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) sedang mengalami beban tinggi atau kehabisan kuota gratis. Silakan tunggu beberapa saat dan coba lagi.";
    }

    res.status(isOverload ? 503 : 500).json({ error: userFriendlyMsg });
  }
});

// Endpoint: Generate 3 custom deep probing questions for a bunpou pattern
app.post("/api/probe-bunpou-quiz", async (req, res) => {
  const { word, reading, definitionId } = req.body;
  if (!word) {
    return res.status(400).json({ error: "Missing required parameter: word." });
  }

  try {
    const prompt = `You are a Japanese language examination expert. Generate exactly 3 highly educational, deep diagnostic multiple-choice questions to thoroughly test a student's understanding of this grammar pattern (bunpou):
- Pattern: "${word}"
- Meaning: "${reading || ''}"
- Description: "${definitionId || ''}"

Ensure each question has 4 options, and targets one of these "roots of understanding":
- **Question 1: Conjugation / Construction Rules (Rumus & Bentuk Kata)**: E.g., which word form is syntactically allowed to precede or join with "${word}"? Test if they know Verb-Plain, Verb-Te, Noun + no, Noun + ni, etc.
- **Question 2: Nuance & Situational Constraints (Nuansa & Situasi Penggunaan)**: E.g., which situation/dialogue makes "${word}" socially inappropriate, or tests when other similar patterns should be used instead.
- **Question 3: Particle Connection & Grammatical Traps (Jebakan Partikel / Struktur)**: E.g., identify a common particle error or syntax mistake made by foreign learners when using "${word}".

Requirements:
1. Provide questions and options in Japanese script (with Furigana in parentheses where helpful, e.g. [漢字](かんじ)) and Indonesian.
2. Provide a detailed "explanation" in Bahasa Indonesia explaining *why* the correct answer is right and why each of the other three traps is wrong.
3. Keep the JSON perfectly clean and matching the schema. DO NOT use LaTeX math. Ensure option array has exactly 4 items, and correctAnswer matches one of them exactly.`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction: "You are an elite Japanese test compiler. You design multiple choice questions with detailed, friendly Indonesian explanations of all distractors and correct keys. You output valid JSON.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            questions: {
              type: Type.ARRAY,
              description: "Array of exactly 3 diagnostic questions.",
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING, description: "Unique string id (e.g., q1, q2, q3)" },
                  type: { type: Type.STRING, description: "E.g., conjugation, nuance, particle-trap" },
                  question: { type: Type.STRING, description: "The diagnostic question text in Indonesian and Japanese." },
                  options: {
                    type: Type.ARRAY,
                    items: { type: Type.STRING },
                    description: "Exactly 4 options."
                  },
                  correctAnswer: { type: Type.STRING, description: "The correct option string, must match one of options exactly." },
                  explanation: { type: Type.STRING, description: "A detailed Indonesian breakdown of why it's correct and why other options are grammatical traps." }
                },
                required: ["id", "type", "question", "options", "correctAnswer", "explanation"]
              }
            }
          },
          required: ["questions"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json(parsed);
  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal membuat kuis pemahaman akar.";
    
    const isOverload = error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      (error.message && error.message.includes("429"));
    if (!isOverload) {
      console.error("API Error:", error);
    }
      
    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) sedang mengalami beban tinggi atau kehabisan kuota gratis. Silakan tunggu beberapa saat dan coba lagi.";
    }

    res.status(isOverload ? 503 : 500).json({ error: userFriendlyMsg });
  }
});

app.post("/api/bulk-audit-cards", async (req, res) => {
  const { cards, isBunpou } = req.body;
  
  if (!cards || !Array.isArray(cards) || cards.length === 0) {
    return res.status(400).json({ error: "Missing or invalid cards array." });
  }

  try {
    const prompt = `You are an elite Japanese language auditor. I will provide you with a JSON array of flashcards. Your task is to scan them for ANY errors.
    
Errors include:
- Incorrect Kanji readings (furigana).
- Incorrect Indonesian translations or meanings.
- Unnatural or incorrect example sentences.
- Typos or formatting issues.

Instructions:
1. ONLY return the cards that contain errors. If a card is perfectly fine, ignore it.
2. For each card with an error, provide the corrected fields and a brief explanation of what was wrong in Indonesian.

Here are the cards to audit:
${JSON.stringify(cards, null, 2)}
`;

    const response = await generateContentWithRetry({
      model: DEFAULT_MODEL,
      contents: prompt,
      config: {
        systemInstruction: "You are an expert Japanese linguist auditing flashcards. You output strict JSON.",
        responseMimeType: "application/json",
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            flaggedCards: {
              type: Type.ARRAY,
              description: "List of cards that have errors. Empty array if all cards are correct.",
              items: {
                type: Type.OBJECT,
                properties: {
                  id: { type: Type.STRING, description: "The original ID of the flagged card." },
                  errorExplanation: { type: Type.STRING, description: "Brief explanation in Indonesian of what was wrong." },
                  correctedCard: {
                    type: Type.OBJECT,
                    description: "The fully corrected card object. Match the structure of the input card (word, reading, definition, examples).",
                    properties: {
                      word: { type: Type.STRING },
                      reading: { type: Type.STRING },
                      definition: { type: Type.STRING },
                      examples: {
                        type: Type.ARRAY,
                        items: { type: Type.STRING }
                      }
                    }
                  }
                },
                required: ["id", "errorExplanation", "correctedCard"]
              }
            }
          },
          required: ["flaggedCards"]
        }
      }
    });

    const parsed = JSON.parse(response.text || "{}");
    res.json(parsed);
  } catch (error: any) {
    let userFriendlyMsg = error.message || "Gagal melakukan audit kartu.";
    
    const isOverload = error.status === "UNAVAILABLE" || 
      error.status === 503 ||
      String(error.status) === "503" ||
      error.code === 503 ||
      error.code === 429 ||
      String(error.code) === "429" ||
      error.status === "RESOURCE_EXHAUSTED" ||
      String(error.status) === "RESOURCE_EXHAUSTED" ||
      (error?.error?.status) === "RESOURCE_EXHAUSTED" ||
      (error.message && error.message.includes("429"));
    if (!isOverload) {
      console.error("API Error:", error);
    }
      
    if (isOverload) {
      userFriendlyMsg = "Model AI (Gemini) sedang mengalami beban tinggi atau kehabisan kuota gratis. Silakan tunggu beberapa saat dan coba lagi.";
    }

    res.status(isOverload ? 503 : 500).json({ error: userFriendlyMsg });
  }
});

// Vite server configuration helper
// ==========================================
// DOC2ANKI MULTIMODAL AI ENDPOINTS (PHASE 3)
// ==========================================

function safeParseJsonText(raw: string): any {
  const cleaned = (raw || "")
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  return JSON.parse(cleaned || "{}");
}

app.post("/api/doc2anki/generate", async (req, res) => {
  const { units = [], options = {} } = req.body || {};
  if (!Array.isArray(units) || units.length === 0) {
    res.status(400).json({ error: "Tidak ada halaman atau teks yang dikirim untuk diproses." });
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
  req.on("close", () => {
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
          const k = ["basic", "basic_reversed", "cloze", "japanese_vocab"].includes(c.kind)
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
              ? c.tags.map((t: any) => String(t).trim().replace(/\s+/g, "-")).filter(Boolean)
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
});

app.post("/api/doc2anki/occlusion", async (req, res) => {
  try {
    const { imageBase64, mimeType = "image/jpeg", headerHint = "" } = req.body || {};
    if (!imageBase64 || typeof imageBase64 !== "string") {
      res.status(400).json({ error: "Gambar wajib dikirim untuk deteksi Image Occlusion." });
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

    res.json({
      header: String(parsed.header || headerHint || "Image Occlusion").trim(),
      extra: String(parsed.extra || "").trim(),
      masks,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Gagal mendeteksi label occlusion." });
  }
});

app.post("/api/doc2anki/split", async (req, res) => {
  try {
    const { kind = "basic", fields = {} } = req.body || {};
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
              Text: { type: Type.STRING, description: "Cloze sentence using {{c1::answer}} if kind is cloze" },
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

    res.json({ cards });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Gagal memecah kartu menjadi atomik." });
  }
});

// ==========================================
// AI REFORMULATE LEECH (PHASE 4)
// ==========================================
app.post("/api/ai/reformulate-leech", async (req, res) => {
  try {
    const { kind = "basic", fields = {}, lapses = 0 } = req.body || {};
    const schema = {
      type: Type.OBJECT,
      properties: {
        diagnosis: { type: Type.STRING, description: "Why the learner likely keeps forgetting this card (Indonesian)" },
        suggestion: { type: Type.STRING, description: "Actionable mnemonic or reformulation strategy (Indonesian)" },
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

    res.json({
      diagnosis: String(parsed.diagnosis || "Kartu kemungkinan kurang spesifik atau belum memiliki jembatan keledai.").trim(),
      suggestion: String(parsed.suggestion || "Persingkat jawaban dan tambahkan contoh konkret.").trim(),
      improvedFields,
    });
  } catch (err: any) {
    res.status(500).json({ error: err?.message || "Gagal memperbaiki kartu leech." });
  }
});

// AnkiConnect v6 & /api/v1 localhost proxy (follows /ankiskillv1 rules: omit empty params, bypass proxies)
app.post("/api/ankiconnect", async (req, res) => {
  try {
    const { action, version = 6, params, endpoint } = req.body || {};
    if (!action || typeof action !== "string") {
      res.status(400).json({ error: "Field 'action' wajib diisi." });
      return;
    }

    const targetUrl =
      endpoint === "v1" ? "http://127.0.0.1:8765/api/v1" : "http://127.0.0.1:8765";

    const payload: Record<string, any> =
      endpoint === "v1"
        ? { jsonrpc: "2.0", id: 1, method: action }
        : { action, version };

    if (params && typeof params === "object" && Object.keys(params).length > 0) {
      payload.params = params;
    }

    const timeoutMs = action === "sync" || action === "multi" ? 120000 : 15000;
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);

    try {
      const upstream = await fetch(targetUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal,
      });
      const text = await upstream.text();
      let parsed: any = null;
      try {
        parsed = JSON.parse(text);
      } catch {
        res.status(502).json({ error: `Respons AnkiConnect tidak valid: ${text.slice(0, 120)}` });
        return;
      }
      res.status(upstream.status).json(parsed);
    } finally {
      clearTimeout(timer);
    }
  } catch (err: any) {
    const msg = String(err?.cause?.code || err?.code || err?.message || err);
    if (msg.includes("ECONNREFUSED") || msg.includes("fetch failed")) {
      res.status(503).json({
        error:
          "Anki Desktop tidak terdeteksi di 127.0.0.1:8765. Pastikan Anki Desktop terbuka dan add-on AnkiConnect (kode 2055492159) terpasang.",
      });
      return;
    }
    if (err?.name === "AbortError") {
      res.status(504).json({ error: "Koneksi ke AnkiConnect timeout." });
      return;
    }
    res.status(500).json({ error: `Gagal menghubungi AnkiConnect: ${msg}` });
  }
});

// Fallback for all unmatched API routes to prevent Vite SPA fallback from returning index.html
app.all("/api/*", (req, res) => {
  res.status(404).json({ error: "API Route Not Found: " + req.originalUrl });
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    console.log("Starting server in DEVELOPMENT mode with Vite integration...");
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: "spa",
    });
    app.use(vite.middlewares);
  } else {
    console.log("Starting server in PRODUCTION mode...");
    const distPath = path.join(process.cwd(), "dist");
    app.use(express.static(distPath));
    app.get("*", (req, res) => {
      res.sendFile(path.join(distPath, "index.html"));
    });
  }

  app.listen(PORT, "0.0.0.0", () => {
    console.log(`Server is running at http://localhost:${PORT}`);
  });
}

startServer();
