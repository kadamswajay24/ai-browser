'use strict';

/**
 * PageInspector — LMS-aware DOM extraction.
 * All scripts run in main-process authored JS via executeJavaScript.
 * Page content is never used as code — only as data.
 *
 * Priority LMS support: Moodle (jspm, lms.jspmjscoe.edu.in)
 * Also supports: Canvas, Blackboard, D2L Brightspace, generic quiz pages.
 */
class PageInspector {
  constructor(webContents) {
    this.wc = webContents;
  }

  async _exec(fn, ...args) {
    const src = `(${fn.toString()})(${args.map(a => JSON.stringify(a)).join(',')})`;
    let timer;
    try {
      return await Promise.race([
        this.wc.executeJavaScript(src, true),
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('executeJavaScript timed out')), 10000);
        }),
      ]);
    } catch (err) {
      return { error: err.message };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  async inspect() {
    const [meta, quiz, controls, pageText] = await Promise.all([
      this.getPageMeta(),
      this.extractQuiz(),
      this.findControls(),
      this.getVisibleText(),
    ]);
    return { meta, quiz, controls, pageText, timestamp: Date.now() };
  }

  async getPageMeta() {
    return this._exec(() => ({
      url:        window.location.href,
      title:      document.title,
      readyState: document.readyState,
    }));
  }

  // ── Quiz extraction ────────────────────────────────────────────────────────
  async extractQuiz() {
    return this._exec(() => {
      function txt(el) {
        if (!el) return '';
        // Clone and remove hidden navigation/sidebar elements before reading text
        const clone = el.cloneNode(true);
        // Remove Moodle quiz nav block and other sidebar noise
        for (const sel of [
          '.qnbutton', '.questionflag', '.mod_quiz-next-nav',
          '.prevnext', '[class*="quiznavbutton"]', '.breadcrumb',
          'nav', '.qn_buttons', '#mod_quiz_navblock', '.block_fake',
          '.que .info', // question metadata block in Moodle
        ]) {
          clone.querySelectorAll(sel).forEach(n => n.remove());
        }
        return (clone.innerText || clone.textContent || '').trim().replace(/\s+/g, ' ');
      }

      // ── 1. Detect LMS type ─────────────────────────────────────────────────
      const isMoodle = !!(
        document.querySelector('.que, #responseform, .mod-quiz-attempt') ||
        document.body.classList.contains('path-mod-quiz') ||
        window.location.href.includes('/mod/quiz/') ||
        window.location.href.includes('attempt.php')
      );
      const isCanvas = !!(document.querySelector('#questions .question') || window.location.href.includes('/quizzes/'));
      const isD2L    = !!(document.querySelector('[class*="d2l-question"]'));

      // ── 2. Find all question containers ────────────────────────────────────
      let questionEls = [];

      if (isMoodle) {
        questionEls = Array.from(document.querySelectorAll('.que:not(.qnbutton)'));
        if (questionEls.length === 0) {
          const fallback =
            document.querySelector('[class*="formulation"]') ||
            document.querySelector('.content .formulation') ||
            document.querySelector('#responseform');
          if (fallback) questionEls = [fallback];
        }
      } else if (isCanvas) {
        questionEls = Array.from(document.querySelectorAll('.question_holder, [data-question-id]'));
      } else if (isD2L) {
        questionEls = Array.from(document.querySelectorAll('[class*="d2l-question"]'));
      }

      // Generic fallback: group inputs by closest question-like container
      if (questionEls.length === 0) {
        const inputs = document.querySelectorAll(
          'input[type=radio], input[type=checkbox], input[type=text], input[type=number], textarea, select'
        );
        const containerSet = new Set();
        for (const inp of inputs) {
          if (inp.closest('#mod_quiz_navblock, nav, header, footer')) continue;
          const c = inp.closest('fieldset, [class*="question"], [class*="quiz"], form, section, article, div') || document.body;
          if (!containerSet.has(c)) {
            containerSet.add(c);
            questionEls.push(c);
          }
        }
      }

      if (questionEls.length === 0) {
        return { found: false, lms: isMoodle ? 'moodle' : isCanvas ? 'canvas' : 'unknown', questions: [] };
      }

      function serializeRichText(rootEl) {
        const clone = rootEl.cloneNode(true);
        clone.querySelectorAll('.questionflag, .que .info, .state, .grade').forEach(n => n.remove());

        // Preserve MathJax / LaTeX
        clone.querySelectorAll('script[type^="math/tex"]').forEach(sc => {
          const tex = (sc.textContent || '').trim();
          if (tex) sc.replaceWith(document.createTextNode(` $${tex}$ `));
        });
        clone.querySelectorAll('math[alttext]').forEach(m => {
          const alt = m.getAttribute('alttext');
          if (alt) m.replaceWith(document.createTextNode(` $${alt}$ `));
        });

        // Preserve code blocks
        clone.querySelectorAll('pre').forEach(pre => {
          const code = (pre.textContent || '').trim();
          if (code) pre.replaceWith(document.createTextNode(`\n\`\`\`\n${code}\n\`\`\`\n`));
        });

        // Preserve tables as pipe-delimited rows
        clone.querySelectorAll('table').forEach(tbl => {
          const rows = Array.from(tbl.querySelectorAll('tr')).map(tr =>
            Array.from(tr.querySelectorAll('th, td')).map(c => (c.textContent || '').trim().replace(/\s+/g, ' ')).join(' | ')
          ).filter(Boolean);
          if (rows.length > 0) tbl.replaceWith(document.createTextNode('\n' + rows.join('\n') + '\n'));
        });

        // Note images so the model knows a visual exists
        clone.querySelectorAll('img').forEach(img => {
          const alt = (img.getAttribute('alt') || '').trim();
          img.replaceWith(document.createTextNode(alt ? ` [Image: ${alt}] ` : ' [Image] '));
        });

        return (clone.innerText || clone.textContent || '')
          .replace(/[ \t]+/g, ' ')
          .replace(/\n{3,}/g, '\n\n')
          .trim();
      }

      function extractOne(questionEl) {
        let questionTextEl =
          questionEl.querySelector('.qtext') ||         // Moodle
          questionEl.querySelector('.question_text') || // Canvas
          questionEl.querySelector('[class*="qtext"]') ||
          questionEl.querySelector('p') ||
          questionEl;

        const questionText = serializeRichText(questionTextEl);

        const options = [];
        const seen = new Set();

        const answerContainer =
          questionEl.querySelector('.answer') ||
          questionEl.querySelector('.answeroptions') ||
          questionEl;

        // 1. Radio inputs
        const radios = answerContainer.querySelectorAll('input[type=radio]');
        for (const radio of radios) {
          const lbl =
            (radio.id ? document.querySelector(`label[for="${CSS.escape(radio.id)}"]`) : null) ||
            radio.closest('label') ||
            radio.nextElementSibling ||
            radio.parentElement;

          let labelText = (lbl?.innerText || lbl?.textContent || '').trim().replace(/\s+/g, ' ');
          labelText = labelText.replace(/^[A-Fa-f]\s*[\.\)]\s*/, '').trim();

          if (labelText && !seen.has(labelText) && labelText.length > 0 && labelText.length < 1000) {
            seen.add(labelText);
            options.push({
              type:     'radio',
              id:       radio.id || null,
              name:     radio.name || null,
              value:    radio.value || null,
              text:     labelText,
              selected: radio.checked,
              selector: radio.id ? '#' + CSS.escape(radio.id) : null,
            });
          }
        }

        // 2. Checkboxes
        if (options.length === 0) {
          const checks = answerContainer.querySelectorAll('input[type=checkbox]');
          for (const cb of checks) {
            const lbl =
              (cb.id ? document.querySelector(`label[for="${CSS.escape(cb.id)}"]`) : null) ||
              cb.closest('label') ||
              cb.nextElementSibling ||
              cb.parentElement;
            let labelText = (lbl?.innerText || lbl?.textContent || '').trim().replace(/\s+/g, ' ');
            labelText = labelText.replace(/^[A-Fa-f]\s*[\.\)]\s*/, '').trim();
            if (labelText && !seen.has(labelText)) {
              seen.add(labelText);
              options.push({
                type:     'checkbox',
                id:       cb.id || null,
                name:     cb.name || null,
                value:    cb.value || null,
                text:     labelText,
                selected: cb.checked,
                selector: cb.id ? '#' + CSS.escape(cb.id) : null,
              });
            }
          }
        }

        // 3. Clickable div/li options (modern LMS or custom themes)
        if (options.length === 0) {
          const clickSels = [
            '[class*="answer"] label', '[class*="choice"] label',
            '[role="radio"]', '[role="checkbox"]',
            'li[data-value]', '.option',
          ];
          for (const sel of clickSels) {
            for (const el of questionEl.querySelectorAll(sel)) {
              const t = (el.innerText || el.textContent || '').trim().replace(/\s+/g, ' ')
                          .replace(/^[A-Fa-f]\s*[\.\)]\s*/, '').trim();
              if (t && !seen.has(t) && t.length < 500) {
                seen.add(t);
                options.push({
                  type: 'clickable', id: el.id || null, text: t,
                  selected: el.getAttribute('aria-selected') === 'true' || el.classList.contains('selected'),
                  selector: el.id ? '#' + CSS.escape(el.id) : null,
                  ariaRole: el.getAttribute('role') || null,
                });
              }
            }
            if (options.length > 0) break;
          }
        }

        // 4. Dropdown (<select>)
        let inputSelector = null;
        let currentInputValue = '';
        let selectEl = null;
        if (options.length === 0) {
          selectEl = answerContainer.querySelector('select');
          if (selectEl) {
            inputSelector = selectEl.id
              ? '#' + CSS.escape(selectEl.id)
              : (selectEl.name ? `select[name="${CSS.escape(selectEl.name)}"]` : null);
            currentInputValue = selectEl.value || '';
            for (const opt of selectEl.options) {
              const t = (opt.text || '').trim();
              if (!t || opt.disabled || /^choose\b|^select\b|^--/i.test(t)) continue;
              options.push({
                type: 'dropdown-option',
                value: opt.value,
                text: t,
                selected: opt.selected && !!opt.value,
                selector: inputSelector,
              });
            }
          }
        }

        // 5. Text / number / textarea input
        let textInputEl = null;
        if (options.length === 0 && !selectEl) {
          textInputEl = answerContainer.querySelector('input[type=text], input[type=number], textarea');
          if (textInputEl) {
            inputSelector = textInputEl.id
              ? '#' + CSS.escape(textInputEl.id)
              : (textInputEl.name ? `${textInputEl.tagName.toLowerCase()}[name="${CSS.escape(textInputEl.name)}"]` : null);
            currentInputValue = (textInputEl.value || '').trim();
          }
        }

        const hasCheckbox = answerContainer.querySelectorAll('input[type=checkbox]').length > 0;
        const questionType =
          selectEl ? 'dropdown' :
          textInputEl ? (textInputEl.type === 'number' ? 'number-input' : 'text-input') :
          hasCheckbox ? 'multiple-select' :
          options.some(o => o.type === 'radio') ? 'single-choice' :
          options.length > 0 ? 'clickable-choice' : 'unknown';

        const infoEl = questionEl.querySelector('.info, .que-info, .qno, h2, .question-number');
        const progressText = (infoEl?.innerText || '').trim().replace(/\s+/g, ' ');

        const answered = options.length > 0
          ? options.some(o => o.selected)
          : currentInputValue.length > 0;

        const hasVisualMedia = !!(questionEl.querySelector('img, svg, canvas'));
        let boundingRect = null;
        if (hasVisualMedia && typeof questionEl.getBoundingClientRect === 'function') {
          const r = questionEl.getBoundingClientRect();
          if (r.width > 10 && r.height > 10) {
            boundingRect = {
              x: Math.max(0, Math.floor(r.left)),
              y: Math.max(0, Math.floor(r.top)),
              width: Math.min(1200, Math.ceil(r.width)),
              height: Math.min(1200, Math.ceil(r.height)),
            };
          }
        }

        return {
          found:        true,
          lms:          isMoodle ? 'moodle' : isCanvas ? 'canvas' : isD2L ? 'd2l' : 'generic',
          questionText,
          questionType,
          options,
          progressText,
          hasOptions:   options.length > 0,
          hasInput:     !!(selectEl || textInputEl),
          inputSelector,
          answered,
          hasVisualMedia,
          boundingRect,
          containerTag: questionEl.tagName,
          containerId:  questionEl.id || null,
        };
      }

      const questions = questionEls
        .map(extractOne)
        .filter(q => q.questionText.length > 0 && (q.hasOptions || q.hasInput));

      if (questions.length === 0) {
        return { found: false, lms: isMoodle ? 'moodle' : isCanvas ? 'canvas' : 'unknown', questions: [] };
      }

      // Backward-compatible top-level fields point to the first unanswered question (or first overall)
      const primary = questions.find(q => !q.answered) || questions[0];
      return {
        ...primary,
        questions,
      };
    });
  }

  // ── Find navigation controls ───────────────────────────────────────────────
  async findControls() {
    return this._exec(() => {
      function txt(el) {
        return ((el.innerText || el.value || el.getAttribute('aria-label') || el.textContent || '').trim()
                .replace(/\s+/g, ' '));
      }

      function findBtn(patterns, exclude) {
        const re      = new RegExp(patterns.join('|'), 'i');
        const exclRe  = exclude ? new RegExp(exclude, 'i') : null;
        const scope   = 'button, input[type=button], input[type=submit], a[role=button], a.btn, [class*="btn"]';
        for (const el of document.querySelectorAll(scope)) {
          const t = txt(el);
          if (!re.test(t)) continue;
          if (exclRe && exclRe.test(t)) continue;
          // Skip invisible / disabled / quiz nav number buttons
          if (el.disabled) continue;
          if (el.offsetParent === null && !el.closest('form')) continue;
          // Skip Moodle quiz nav number buttons (they're just question jump links)
          if (/^\s*\d+\s*$/.test(t)) continue;
          if (el.closest('#mod_quiz_navblock, .qnbutton, .qn_buttons')) continue;
          return {
            tag:      el.tagName,
            id:       el.id || null,
            text:     t,
            type:     el.type || null,
            selector: el.id ? '#' + CSS.escape(el.id) : null,
            disabled: el.disabled || false,
            href:     el.tagName === 'A' ? (el.href || null) : null,
          };
        }
        return null;
      }

      // Moodle-specific: mod-quiz-next-nav input
      const moodleNext = document.querySelector('input[name="next"], [class*="mod_quiz-next"], .mod-quiz-next-nav input');
      const moodleNextBtn = moodleNext ? {
        tag: moodleNext.tagName, id: moodleNext.id || null,
        text: moodleNext.value || 'Next page',
        type: moodleNext.type || null,
        selector: moodleNext.id ? '#' + CSS.escape(moodleNext.id) : null,
        name: moodleNext.name || null,
        disabled: moodleNext.disabled || false,
      } : null;

      // Moodle finish attempt
      const moodleFinish = document.querySelector('input[name="finishattempt"], a[href*="finishattempt"], button[id*="finish"]');
      const moodleFinishBtn = moodleFinish ? {
        tag: moodleFinish.tagName, id: moodleFinish.id || null,
        text: moodleFinish.value || moodleFinish.innerText || 'Finish attempt',
        selector: moodleFinish.id ? '#' + CSS.escape(moodleFinish.id) : null,
        href: moodleFinish.href || null,
      } : null;

      return {
        next:     moodleNextBtn || findBtn(['next page', 'next question', 'next', 'continue', 'forward'], 'previous|back|finish|submit'),
        previous: findBtn(['previous page', 'previous question', 'previous', 'back', 'prev']),
        submit:   moodleFinishBtn || findBtn(['finish attempt', 'submit quiz', 'submit all', 'finish quiz', 'end test']),
        save:     findBtn(['save and next', 'save response', 'save answer']),
      };
    });
  }

  async getVisibleText() {
    return this._exec(() => {
      // Exclude nav/sidebar noise for cleaner context
      const skip = new Set();
      for (const sel of ['#mod_quiz_navblock', '.qn_buttons', 'nav', '.breadcrumb', 'footer', 'header']) {
        document.querySelectorAll(sel).forEach(el => skip.add(el));
      }
      const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT, {
        acceptNode(node) {
          let p = node.parentElement;
          while (p) {
            if (skip.has(p)) return NodeFilter.FILTER_REJECT;
            p = p.parentElement;
          }
          try {
            const targetEl = node.parentElement || document.body;
            if (!targetEl) return NodeFilter.FILTER_REJECT;
            const style = window.getComputedStyle(targetEl);
            if (style && (style.display === 'none' || style.visibility === 'hidden')) return NodeFilter.FILTER_REJECT;
          } catch (_) {
            return NodeFilter.FILTER_REJECT;
          }
          return NodeFilter.FILTER_ACCEPT;
        },
      });
      const lines = [];
      let node;
      while ((node = walker.nextNode())) {
        const t = node.textContent.trim();
        if (t.length > 2) lines.push(t);
      }
      return lines.join(' ').replace(/\s+/g, ' ').slice(0, 4000);
    });
  }

  // ── Click by CSS selector ──────────────────────────────────────────────────
  async clickSelector(selector) {
    return this._exec((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, error: 'Not found: ' + sel };
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      // Fire full event sequence for SPA frameworks
      ['mousedown','mouseup','click'].forEach(type => {
        el.dispatchEvent(new MouseEvent(type, { bubbles: true, cancelable: true }));
      });
      el.click();
      // For radio/checkbox also set checked explicitly and fire change
      if (el.type === 'radio' || el.type === 'checkbox') {
        el.checked = true;
        el.dispatchEvent(new Event('change', { bubbles: true }));
        el.dispatchEvent(new Event('input',  { bubbles: true }));
      }
      return { ok: true, tag: el.tagName, text: (el.innerText || el.value || '').trim().slice(0, 100) };
    }, selector);
  }

  // ── Click by input name=value (Moodle navigation inputs) ──────────────────
  async clickByName(name) {
    return this._exec((n) => {
      const el = document.querySelector(`input[name="${n}"], button[name="${n}"]`);
      if (!el) return { ok: false, error: 'No element with name: ' + n };
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.click();
      return { ok: true, tag: el.tagName, value: el.value || '' };
    }, name);
  }

  // ── Click by text pattern ──────────────────────────────────────────────────
  async clickByText(pattern, scope) {
    scope = scope || 'button, input[type=button], input[type=submit], a, [role=button]';
    return this._exec((pat, sc) => {
      const re = new RegExp(pat, 'i');
      for (const el of document.querySelectorAll(sc)) {
        const t = (el.innerText || el.value || el.getAttribute('aria-label') || '').trim();
        // Skip quiz nav number buttons
        if (/^\s*\d+\s*$/.test(t)) continue;
        if (el.closest && el.closest('#mod_quiz_navblock, .qn_buttons')) continue;
        if (re.test(t) && !el.disabled && el.offsetParent !== null) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.click();
          el.dispatchEvent(new MouseEvent('click', { bubbles: true }));
          return { ok: true, text: t };
        }
      }
      // Also try submit inputs
      for (const el of document.querySelectorAll('input[type=submit], input[type=button]')) {
        const t = (el.value || '').trim();
        if (/^\s*\d+\s*$/.test(t)) continue;
        if (re.test(t) && !el.disabled) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.click();
          return { ok: true, text: t };
        }
      }
      return { ok: false, error: 'No element matching "' + pat + '"' };
    }, pattern, scope);
  }

  // ── Submit Moodle form (click next-page input) ─────────────────────────────
  async submitMoodleNext() {
    return this._exec(() => {
      // Moodle quiz uses a form with input[name=next] or input.mod-quiz-next-nav
      const candidates = [
        document.querySelector('input[name="next"]'),
        document.querySelector('[class*="mod_quiz-next-nav"] input[type=submit]'),
        document.querySelector('[class*="mod_quiz-next-nav"] button'),
        document.querySelector('input[value="Next page"]'),
        document.querySelector('input[value*="Next"]'),
        document.querySelector('button[class*="next"]'),
      ];
      for (const el of candidates) {
        if (el && !el.disabled) {
          el.scrollIntoView({ behavior: 'smooth', block: 'center' });
          el.click();
          return { ok: true, text: el.value || el.innerText || 'next' };
        }
      }
      return { ok: false, error: 'No Moodle next button found' };
    });
  }

  // ── Verify selection ───────────────────────────────────────────────────────
  async verifySelection(selector) {
    return this._exec((sel) => {
      const el = document.querySelector(sel);
      if (!el) return { found: false };
      return {
        found:    true,
        checked:  el.checked !== undefined ? el.checked : null,
        selected: el.getAttribute('aria-selected') === 'true' || el.classList.contains('selected'),
        value:    el.value || null,
      };
    }, selector);
  }

  // ── Wait for DOM to settle ─────────────────────────────────────────────────
  async waitForDOMQuiet(timeoutMs, quietMs) {
    timeoutMs = timeoutMs || 4000;
    quietMs   = quietMs   || 500;
    return this._exec((timeout, quiet) => {
      return new Promise((resolve) => {
        let timer;
        let done = false;
        const finish = (res) => {
          if (done) return;
          done = true;
          clearTimeout(timer);
          obs.disconnect();
          resolve(res);
        };
        const reset = (mutations) => {
          // Ignore live countdown timers / clocks so they don't block forever
          if (Array.isArray(mutations) && mutations.length > 0) {
            const allTimers = mutations.every(m => {
              const el = m.target && m.target.nodeType === 1 ? m.target : m.target?.parentElement;
              return el && el.closest && el.closest('#quiz-timer, [id*="timer"], [class*="timer"], [class*="clock"], .timeleft');
            });
            if (allTimers) return;
          }
          clearTimeout(timer);
          timer = setTimeout(() => finish({ settled: true }), quiet);
        };
        const obs = new MutationObserver(reset);
        if (document.body) {
          obs.observe(document.body, { childList: true, subtree: true, characterData: true });
        }
        reset([]); // start timer immediately
        setTimeout(() => finish({ settled: false, timeout: true }), timeout);
      });
    }, timeoutMs, quietMs);
  }

  // ── Page hash for change detection ────────────────────────────────────────
  async getPageHash() {
    return this._exec(() => {
      const t = document.body.innerText || '';
      let h = 0;
      for (let i = 0; i < Math.min(t.length, 3000); i++) {
        h = (Math.imul(31, h) + t.charCodeAt(i)) | 0;
      }
      return { hash: h, length: t.length, url: window.location.href };
    });
  }

  // ── Click radio by its value attribute (Moodle fallback) ─────────────────
  async clickByInputValue(valueOrSelector) {
    return this._exec((v) => {
      // v might be "#q665218:6_answer2" — extract the value="2" from it, or try direct
      // First try as selector
      let el = null;
      try { el = document.querySelector(v); } catch(_) {}
      // Fallback: find radio with matching value
      if (!el) {
        const val = v.replace(/.*answer/, '');
        el = document.querySelector(`input[type=radio][value="${val}"]`) ||
             document.querySelector(`input[type=checkbox][value="${val}"]`);
      }
      if (!el) return { ok: false, error: 'No input found for: ' + v };
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.checked = true;
      el.click();
      ['change','input'].forEach(t => el.dispatchEvent(new Event(t, { bubbles: true })));
      return { ok: true, value: el.value, id: el.id };
    }, valueOrSelector);
  }

  async fillInput(selector, value) {
    return this._exec((sel, val) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, error: 'Input not found: ' + sel };
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.focus();
      el.value = String(val);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: el.value };
    }, selector, value);
  }

  async selectDropdown(selector, valueOrText) {
    return this._exec((sel, target) => {
      const el = document.querySelector(sel);
      if (!el) return { ok: false, error: 'Select not found: ' + sel };
      const needle = String(target).trim().toLowerCase();
      let matched = Array.from(el.options).find(o => o.value === target || (o.text || '').trim().toLowerCase() === needle);
      if (!matched) {
        matched = Array.from(el.options).find(o => (o.text || '').trim().toLowerCase().includes(needle));
      }
      if (!matched) return { ok: false, error: 'Option not found: ' + target };
      el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      el.value = matched.value;
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return { ok: true, value: matched.value, text: (matched.text || '').trim() };
    }, selector, valueOrText);
  }

  async getQuizNavStatus() {
    return this._exec(() => {
      const btns = Array.from(document.querySelectorAll('#mod_quiz_navblock .qnbutton, .qn_buttons .qnbutton'));
      if (btns.length === 0) return { supported: false, total: 0, unanswered: [] };
      const unanswered = [];
      for (const b of btns) {
        const isUnanswered = b.classList.contains('notyetanswered') || b.classList.contains('invalidanswer');
        if (isUnanswered) {
          const numMatch = (b.innerText || b.getAttribute('title') || '').match(/\d+/);
          unanswered.push({
            number: numMatch ? Number(numMatch[0]) : null,
            selector: b.id ? '#' + CSS.escape(b.id) : null,
            href: b.href || null,
          });
        }
      }
      return { supported: true, total: btns.length, unanswered };
    });
  }

  async captureQuestionImage(rect) {
    if (!this.wc || typeof this.wc.capturePage !== 'function' || !rect) return null;
    try {
      const img = await this.wc.capturePage(rect);
      if (!img || img.isEmpty()) return null;
      return img.toPNG().toString('base64');
    } catch (_) {
      return null;
    }
  }

  async scrollTo(selector) {
    return this._exec((sel) => {
      const el = document.querySelector(sel);
      if (el) { el.scrollIntoView({ behavior: 'smooth', block: 'center' }); return { ok: true }; }
      return { ok: false };
    }, selector);
  }
}

module.exports = PageInspector;
