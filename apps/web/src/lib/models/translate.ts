// Translation (/tasks/translate): Tencent's Hy-MT3 7B through the ordinary
// chat API, on the GPU nodes that serve it. The prompt is the model card's.

export const TRANSLATE_MODEL = "hf.co/tencent/Hy-MT3-7B-GGUF:Q4_K_M";
/** The model reads 8,192 tokens, question and answer together. */
export const MAX_TRANSLATE_CHARS = 5000;

export const LANGUAGES = [
  "English", "Spanish", "French", "German", "Portuguese", "Italian", "Dutch", "Polish", "Czech", "Russian", "Ukrainian", "Turkish",
  "Arabic", "Hebrew", "Persian", "Urdu", "Hindi", "Bengali", "Gujarati", "Marathi", "Tamil", "Telugu", "Simplified Chinese", "Traditional Chinese",
  "Japanese", "Korean", "Vietnamese", "Thai", "Indonesian", "Malay", "Filipino", "Khmer", "Burmese",
]; // prettier-ignore

export function translateBody(text: string, language: string) {
  return {
    model: TRANSLATE_MODEL,
    plugins: false,
    temperature: 0.7,
    max_tokens: 4096,
    messages: [{ role: "user", content: `Translate the following text into ${language}. Note that you should only output the translated result without any additional explanation:\n\n${text}` }],
  };
}
