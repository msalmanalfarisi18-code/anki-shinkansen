import JSZip from 'jszip';
import mammoth from 'mammoth';

export interface SourceUnit {
  id: string;
  filename: string;
  label: string;
  kind: 'image' | 'pdf_page' | 'slide' | 'doc_section' | 'text';
  text?: string;
  imageDataUrl?: string;
  mimeType?: string;
  blob?: Blob;
  selected: boolean;
}

const MAX_IMAGE_DIM = 1600;
const MAX_PDF_PAGES_AUTO = 40;
const TEXT_CHUNK_SIZE = 2500;

function makeId(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function dataUrlToBase64(dataUrl: string): { base64: string; mimeType: string } {
  const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/);
  if (!match) {
    return { base64: dataUrl, mimeType: 'image/jpeg' };
  }
  return { mimeType: match[1], base64: match[2] };
}

export function base64ToBlob(base64: string, mimeType = 'image/jpeg'): Blob {
  const bin = atob(base64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new Blob([bytes], { type: mimeType });
}

function resizeImageFileToDataUrl(file: Blob, maxDim = MAX_IMAGE_DIM): Promise<{ dataUrl: string; blob: Blob; mimeType: string }> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const url = URL.createObjectURL(file);
    img.onload = () => {
      try {
        let w = img.naturalWidth || img.width;
        let h = img.naturalHeight || img.height;
        const maxSide = Math.max(w, h);
        if (maxSide > maxDim) {
          const ratio = maxDim / maxSide;
          w = Math.max(1, Math.round(w * ratio));
          h = Math.max(1, Math.round(h * ratio));
        }
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          reject(new Error('Canvas context tidak tersedia.'));
          return;
        }
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(img, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.85);
        canvas.toBlob(
          blob => {
            if (!blob) {
              const { base64, mimeType } = dataUrlToBase64(dataUrl);
              resolve({ dataUrl, blob: base64ToBlob(base64, mimeType), mimeType });
            } else {
              resolve({ dataUrl, blob, mimeType: 'image/jpeg' });
            }
          },
          'image/jpeg',
          0.85
        );
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Gagal membaca file gambar.'));
    };
    img.src = url;
  });
}

export function chunkTextIntoSections(
  text: string,
  filename: string,
  kind: 'doc_section' | 'text' = 'doc_section',
  maxChars = TEXT_CHUNK_SIZE
): SourceUnit[] {
  const cleaned = (text || '').replace(/\r\n/g, '\n').trim();
  if (!cleaned) return [];

  // Split by Markdown headings first if present
  const headingSplit = cleaned.split(/\n(?=#{1,3}\s+)/);
  const rawChunks: string[] = [];

  for (const block of headingSplit) {
    if (block.length <= maxChars) {
      rawChunks.push(block.trim());
    } else {
      const paragraphs = block.split(/\n\s*\n/);
      let curr = '';
      for (const p of paragraphs) {
        if ((curr + '\n\n' + p).length > maxChars && curr.trim()) {
          rawChunks.push(curr.trim());
          curr = p;
        } else {
          curr = curr ? `${curr}\n\n${p}` : p;
        }
      }
      if (curr.trim()) rawChunks.push(curr.trim());
    }
  }

  return rawChunks
    .filter(c => c.length > 0)
    .map((chunk, idx) => ({
      id: makeId('sec'),
      filename,
      label: `Bagian ${idx + 1}`,
      kind,
      text: chunk,
      selected: true,
    }));
}

function decodeXmlEntities(str: string): string {
  return str
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function extractDrawingTextRuns(xml: string): string {
  const matches = xml.matchAll(/<a:t[^>]*>([\s\S]*?)<\/a:t>/g);
  const parts: string[] = [];
  for (const m of matches) {
    const t = decodeXmlEntities(m[1]).trim();
    if (t) parts.push(t);
  }
  return parts.join(' ').replace(/\s+/g, ' ').trim();
}

export async function parsePptxBuffer(
  buffer: ArrayBuffer | Uint8Array,
  filename: string
): Promise<SourceUnit[]> {
  const zip = await JSZip.loadAsync(buffer);
  const slideFiles = Object.keys(zip.files)
    .map(path => {
      const m = path.match(/^ppt\/slides\/slide(\d+)\.xml$/i);
      return m ? { path, num: parseInt(m[1], 10) } : null;
    })
    .filter((x): x is { path: string; num: number } => x !== null)
    .sort((a, b) => a.num - b.num);

  const units: SourceUnit[] = [];
  for (const s of slideFiles) {
    const xml = await zip.file(s.path)!.async('string');
    let text = extractDrawingTextRuns(xml);

    const notesPath = `ppt/notesSlides/notesSlide${s.num}.xml`;
    const notesEntry = zip.file(notesPath);
    if (notesEntry) {
      const notesXml = await notesEntry.async('string');
      const notesText = extractDrawingTextRuns(notesXml);
      if (notesText) {
        text += `\n\n[Catatan Pembicara]: ${notesText}`;
      }
    }

    if (text.trim()) {
      units.push({
        id: makeId(`slide-${s.num}`),
        filename,
        label: `Slide ${s.num}`,
        kind: 'slide',
        text: text.trim(),
        selected: true,
      });
    }
  }
  return units;
}

async function parsePdfFile(
  file: File,
  onProgress?: (msg: string) => void
): Promise<SourceUnit[]> {
  const pdfjsLib = await import('pdfjs-dist');
  pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdf.worker.min.mjs';

  const arrayBuffer = await file.arrayBuffer();
  const doc = await pdfjsLib.getDocument({ data: arrayBuffer }).promise;
  const totalPages = Math.min(doc.numPages, MAX_PDF_PAGES_AUTO);
  const units: SourceUnit[] = [];

  for (let p = 1; p <= totalPages; p++) {
    onProgress?.(`Membaca PDF "${file.name}" halaman ${p}/${totalPages}...`);
    const page = await doc.getPage(p);
    const textContent = await page.getTextContent();
    const extractedText = (textContent.items as any[])
      .map(it => ('str' in it ? String(it.str) : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    const baseViewport = page.getViewport({ scale: 1.5 });
    const maxDim = Math.max(baseViewport.width, baseViewport.height);
    const scale = maxDim > 1500 ? (1.5 * 1500) / maxDim : 1.5;
    const viewport = page.getViewport({ scale });

    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(viewport.width));
    canvas.height = Math.max(1, Math.round(viewport.height));
    const ctx = canvas.getContext('2d');
    if (ctx) {
      await page.render({ canvasContext: ctx, viewport, canvas } as any).promise;
    }

    const imageDataUrl = canvas.toDataURL('image/jpeg', 0.8);
    const blob = await new Promise<Blob>(resolve => {
      canvas.toBlob(
        b => {
          if (b) resolve(b);
          else {
            const { base64, mimeType } = dataUrlToBase64(imageDataUrl);
            resolve(base64ToBlob(base64, mimeType));
          }
        },
        'image/jpeg',
        0.8
      );
    });

    units.push({
      id: makeId(`pdf-p${p}`),
      filename: file.name,
      label: `Hal. ${p}`,
      kind: 'pdf_page',
      text: extractedText || undefined,
      imageDataUrl,
      mimeType: 'image/jpeg',
      blob,
      selected: true,
    });
  }

  return units;
}

export async function parseFilesToSourceUnits(
  files: File[],
  onProgress?: (msg: string) => void
): Promise<SourceUnit[]> {
  const allUnits: SourceUnit[] = [];

  for (const file of files) {
    const ext = (file.name.split('.').pop() || '').toLowerCase();
    const isImage =
      file.type.startsWith('image/') ||
      ['jpg', 'jpeg', 'png', 'webp', 'gif', 'bmp'].includes(ext);

    if (isImage) {
      onProgress?.(`Memproses gambar "${file.name}"...`);
      const { dataUrl, blob, mimeType } = await resizeImageFileToDataUrl(file);
      allUnits.push({
        id: makeId('img'),
        filename: file.name,
        label: file.name,
        kind: 'image',
        imageDataUrl: dataUrl,
        mimeType,
        blob,
        selected: true,
      });
    } else if (ext === 'pdf' || file.type === 'application/pdf') {
      const pdfUnits = await parsePdfFile(file, onProgress);
      allUnits.push(...pdfUnits);
    } else if (ext === 'docx') {
      onProgress?.(`Mengekstrak DOCX "${file.name}"...`);
      const buf = await file.arrayBuffer();
      const result = await mammoth.extractRawText({ arrayBuffer: buf });
      allUnits.push(...chunkTextIntoSections(result.value, file.name, 'doc_section'));
    } else if (ext === 'pptx') {
      onProgress?.(`Mengekstrak slide PPTX "${file.name}"...`);
      const buf = await file.arrayBuffer();
      allUnits.push(...(await parsePptxBuffer(buf, file.name)));
    } else {
      onProgress?.(`Membaca teks "${file.name}"...`);
      const text = await file.text();
      allUnits.push(...chunkTextIntoSections(text, file.name, 'text'));
    }
  }

  return allUnits;
}

/**
 * Parses range expression like "1-5, 8, 12-14" into 1-indexed page numbers.
 */
export function parseRangeExpression(expr: string, maxVal: number): Set<number> {
  const selected = new Set<number>();
  const parts = expr.split(/[,;\s]+/).filter(Boolean);
  for (const part of parts) {
    const rangeMatch = part.match(/^(\d+)-(\d+)$/);
    if (rangeMatch) {
      const start = Math.max(1, parseInt(rangeMatch[1], 10));
      const end = Math.min(maxVal, parseInt(rangeMatch[2], 10));
      for (let i = start; i <= end; i++) selected.add(i);
    } else {
      const num = parseInt(part, 10);
      if (!Number.isNaN(num) && num >= 1 && num <= maxVal) selected.add(num);
    }
  }
  return selected;
}
