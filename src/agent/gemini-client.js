'use strict';

const https = require('https');

/** Gemini REST client with the same structured-output contract as OllamaClient. */
class GeminiClient {
  constructor({ apiKey, model = 'gemini-3.5-flash-lite' } = {}) {
    this.apiKey = apiKey || '';
    this.model = model || 'gemini-3.5-flash-lite';
  }

  async healthCheck() {
    if (!this.apiKey) return { ok: false, error: 'Gemini API key is not configured.' };
    try {
      await this.generate([{ role: 'system', content: 'Reply with OK.' }, { role: 'user', content: 'Say OK.' }], { maxTokens: 8, temperature: 0 });
      return { ok: true, model: this.model };
    } catch (err) { return { ok: false, error: err.message, model: this.model }; }
  }

  async chatJSON(systemPrompt, userPrompt, schema, opts = {}) {
    const required = Object.keys(schema).join(', ');
    const messages = [
      { role: 'system', content: `${systemPrompt}\n\nRespond with valid JSON only. Include these required keys: ${required}.` },
      { role: 'user', content: userPrompt },
    ];
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const content = await this.generate(messages, {
          maxTokens: opts.maxTokens || 1200,
          temperature: opts.temperature ?? 0.05,
          json: true,
          imageBase64: opts.imageBase64,
        });
        const cleaned = content.trim().replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim();
        let data;
        try { data = JSON.parse(cleaned); } catch (_) {
          const match = cleaned.match(/\{[\s\S]*\}/);
          if (match) { try { data = JSON.parse(match[0]); } catch (_) {} }
        }
        if (data && typeof data === 'object' && !Array.isArray(data) && Object.keys(schema).every(k => k in data)) return { ok: true, data };
        messages.push({ role: 'user', content: `Your response was invalid or missing required keys (${required}). Return only a valid JSON object.` });
      } catch (err) { return { ok: false, data: null, error: err.message }; }
    }
    return { ok: false, data: null, error: 'Gemini did not return valid structured JSON after 2 attempts.' };
  }

  cancelAll() { /* Requests are bounded by the HTTP timeout. */ }

  generate(messages, { maxTokens = 1200, temperature = 0.05, json = false, imageBase64 = null } = {}) {
    if (!this.apiKey) return Promise.reject(new Error('Gemini API key is not configured.'));
    const path = `/v1beta/models/${encodeURIComponent(this.model)}:generateContent?key=${encodeURIComponent(this.apiKey)}`;
    const contents = messages.slice(1).map((m, idx) => {
      const parts = [{ text: m.content }];
      if (idx === 0 && imageBase64) {
        parts.push({ inlineData: { mimeType: 'image/png', data: imageBase64 } });
      }
      return { role: 'user', parts };
    });
    const body = JSON.stringify({
      systemInstruction: { parts: [{ text: messages[0].content }] },
      contents,
      generationConfig: { maxOutputTokens: maxTokens, temperature, ...(json ? { responseMimeType: 'application/json' } : {}) },
    });
    return new Promise((resolve, reject) => {
      const req = https.request({ hostname: 'generativelanguage.googleapis.com', path, method: 'POST', headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) }, timeout: 60000 }, res => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          let data;
          try { data = JSON.parse(Buffer.concat(chunks).toString()); } catch (_) { reject(new Error(`Gemini returned HTTP ${res.statusCode} with an invalid response.`)); return; }
          if (res.statusCode < 200 || res.statusCode >= 300) {
            // The request URL contains the secret key; never include it in errors/logs.
            reject(new Error(data.error?.message || `Gemini request failed (HTTP ${res.statusCode}).`)); return;
          }
          resolve((data.candidates?.[0]?.content?.parts || []).map(p => p.text || '').join(''));
        });
        res.on('error', reject);
      });
      req.on('timeout', () => req.destroy(new Error('Gemini request timed out.')));
      req.on('error', reject);
      req.end(body);
    });
  }
}

module.exports = GeminiClient;

