'use strict';

/**
 * QuizAnalyzer — sends structured quiz data to Ollama or Gemini and returns
 * which options to click (or what text/dropdown value to enter).
 *
 * Improvements:
 *  - Reasoning-first JSON schema (reason -> answer -> confidence) for higher accuracy
 *  - Provider-aware token & context budgets (larger for Gemini, compact for local Ollama)
 *  - Includes user instruction & surrounding pageContext when present
 *  - Supports up to 10 options (A-J), dropdowns, and text/number inputs
 *  - Low-confidence second-pass verification on capable models
 *  - Never silently skips a question solely due to low confidence
 */
class QuizAnalyzer {
  constructor(ollamaClient) {
    this.ollama = ollamaClient;
  }

  async analyzeQuestion({
    questionText,
    questionType,
    options,
    instruction,
    pageContext,
    inputSelector,
    imageBase64,
  }) {
    if (!questionText || questionText.trim().length < 3) {
      return this._noAnswer('Question text is empty or too short.');
    }

    const isFreeText = questionType === 'text-input' || questionType === 'number-input';
    if (!isFreeText && (!options || options.length === 0)) {
      return this._noAnswer('No answer options found on the page.');
    }
    if (isFreeText && !inputSelector) {
      return this._noAnswer('No input field selector found on the page.');
    }

    const isLargeModel = Boolean(this.ollama && this.ollama.apiKey !== undefined);
    const LABELS = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'J'];
    const isMulti = questionType === 'multiple-select';

    const maxQChars   = isLargeModel ? 4000 : 1200;
    const maxOptChars = isLargeModel ? 600  : 250;
    const maxCtxChars = isLargeModel ? 1200 : 350;
    const maxTokens   = isLargeModel ? 900  : 280;

    const safeQ = questionText.slice(0, maxQChars);
    const optSlice = isFreeText ? [] : options.slice(0, LABELS.length);
    const optLines = optSlice.map((o, i) => `${LABELS[i]}) ${o.text.slice(0, maxOptChars)}`).join('\n');

    const safeInstruction = (instruction || '').trim().slice(0, 300);
    const safeContext = (pageContext || '').trim().slice(0, maxCtxChars);

    const system = `You are an expert at answering academic and technical quiz questions accurately.
Think step-by-step inside the "reason" field BEFORE choosing "answer".
Respond ONLY with a valid JSON object. No markdown, no extra text outside JSON.`;

    let selectInstruction;
    let exampleAnswer;
    if (questionType === 'number-input') {
      selectInstruction = 'Provide ONLY the exact numeric answer as a string (e.g. "42" or "3.14").';
      exampleAnswer = '"42"';
    } else if (questionType === 'text-input') {
      selectInstruction = 'Provide the concise, exact text answer as a string.';
      exampleAnswer = '"exact answer"';
    } else if (isMulti) {
      selectInstruction = 'Select ALL correct options (can be more than one). Use an array of option letters: ["A","B"].';
      exampleAnswer = '["A"]';
    } else {
      selectInstruction = 'Select EXACTLY ONE best option letter. Use a string: "B".';
      exampleAnswer = '"A"';
    }

    const contextBlock = [
      safeInstruction ? `User instruction: ${safeInstruction}` : '',
      safeContext && safeContext !== safeQ ? `Page context: ${safeContext}` : '',
    ].filter(Boolean).join('\n');

    const user = `${contextBlock ? contextBlock + '\n\n' : ''}Question: ${safeQ}

${isFreeText ? 'Answer type: Free-text input' : `Options:\n${optLines}`}

${selectInstruction}

Respond with ONLY this JSON (reason first, then answer and confidence 0.0-1.0):
{"reason":"brief step-by-step analysis","answer":${exampleAnswer},"confidence":0.9}`;

    const schema = { reason: '', answer: null, confidence: 0 };
    const result = await this.ollama.chatJSON(system, user, schema, {
      maxTokens,
      temperature: 0.05,
      imageBase64: imageBase64 || null,
    });

    if (!result.ok || !result.data) {
      return this._noAnswer(`Model returned invalid JSON: ${result.error || 'unknown'}`);
    }

    let parsed = this._parseModelData(result.data, { isFreeText, isMulti, optSlice, LABELS, questionType, inputSelector });

    // Second-pass self-critique on low-confidence answers for capable models
    if (isLargeModel && parsed.canAnswer && parsed.confidence < 0.7 && !isFreeText) {
      const verified = await this._verifyLowConfidence({
        safeQ, optLines, isMulti, parsed, optSlice, LABELS, questionType, imageBase64,
      });
      if (verified) parsed = verified;
    }

    return parsed;
  }

  _parseModelData(data, { isFreeText, isMulti, optSlice, LABELS, questionType, inputSelector }) {
    const confidence = typeof data.confidence === 'number'
      ? Math.max(0, Math.min(1, data.confidence))
      : 0.5;
    const reasoning = (data.reason || '').slice(0, 600);

    if (isFreeText) {
      const textAnswer = data.answer === null || data.answer === undefined
        ? ''
        : String(data.answer).trim();
      if (!textAnswer) {
        return this._noAnswer('Model returned an empty text answer.');
      }
      return {
        canAnswer: true,
        confidence,
        reasoning,
        uncertaintyNote: confidence < 0.6 ? `Low confidence: ${(confidence * 100).toFixed(0)}%` : '',
        chosenTexts: [textAnswer],
        selectedSelectors: inputSelector ? [inputSelector] : [],
        selectedOptions: [],
        rawLabels: [],
        textAnswer,
        questionType,
      };
    }

    const validLabelRe = new RegExp(`^[A-${LABELS[optSlice.length - 1] || 'J'}]$`);
    const extractRe = new RegExp(`[A-${LABELS[optSlice.length - 1] || 'J'}]`, 'g');

    let rawLabels = [];
    if (typeof data.answer === 'string') {
      rawLabels = data.answer.toUpperCase().match(extractRe) || [];
    } else if (Array.isArray(data.answer)) {
      rawLabels = data.answer
        .map(x => String(x).toUpperCase().trim())
        .filter(x => validLabelRe.test(x));
    }

    // Deduplicate while preserving order
    rawLabels = [...new Set(rawLabels)];

    let chosen = rawLabels
      .map(lbl => optSlice[LABELS.indexOf(lbl)])
      .filter(Boolean);

    if (!isMulti && chosen.length > 1) {
      console.warn('[QuizAnalyzer] Model returned multiple for single-choice. Using first.');
      chosen = [chosen[0]];
      rawLabels = [rawLabels[0]];
    }

    const canAnswer = chosen.length > 0;
    const selectedSelectors = chosen.map(o => o.selector).filter(Boolean);

    return {
      canAnswer,
      confidence,
      reasoning,
      uncertaintyNote: confidence < 0.6 ? `Low confidence: ${(confidence * 100).toFixed(0)}%` : '',
      chosenTexts: chosen.map(o => o.text),
      selectedSelectors,
      selectedOptions: chosen,
      rawLabels,
      questionType,
    };
  }

  async _verifyLowConfidence({ safeQ, optLines, isMulti, parsed, optSlice, LABELS, questionType, imageBase64 }) {
    try {
      const system = `You are a careful academic reviewer. Double-check the tentative answer against ALL options.
Respond ONLY with JSON: {"reason":"verification","answer":${isMulti ? '["A"]' : '"A"'},"confidence":0.9}`;
      const user = `Question: ${safeQ}

Options:
${optLines}

Tentative answer: ${parsed.rawLabels.join(', ')} (confidence: ${parsed.confidence})
Tentative reasoning: ${parsed.reasoning}

Check carefully whether another option is more accurate or if the tentative answer is right. Return the final verified JSON.`;

      const res = await this.ollama.chatJSON(
        system,
        user,
        { reason: '', answer: null, confidence: 0 },
        { maxTokens: 700, temperature: 0.05, imageBase64: imageBase64 || null }
      );
      if (!res.ok || !res.data) return null;
      const reParsed = this._parseModelData(res.data, {
        isFreeText: false, isMulti, optSlice, LABELS, questionType, inputSelector: null,
      });
      return reParsed.canAnswer ? reParsed : null;
    } catch (_) {
      return null;
    }
  }

  _noAnswer(reason) {
    return {
      canAnswer: false, confidence: 0,
      reasoning: reason, uncertaintyNote: reason,
      chosenTexts: [], selectedSelectors: [],
      selectedOptions: [], rawLabels: [], questionType: 'unknown',
    };
  }
}

module.exports = QuizAnalyzer;
