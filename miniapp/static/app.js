/* MSR Mini App
   - Works inside Telegram WebApp
   - User mode: check answers once and get deeplinks
   - Admin mode: enter correct answers and baseline (Rasch)
*/

const $ = (id) => document.getElementById(id);

const qs = new URLSearchParams(window.location.search);
const MODE = (qs.get('mode') || 'user').toLowerCase();
const FIXED_TEST_ID = qs.get('test_id') ? parseInt(qs.get('test_id'), 10) : null;

function msrSetViewportVars() {
  try {
    const vv = window.visualViewport;
    const h = vv && vv.height ? vv.height : (window.innerHeight || document.documentElement.clientHeight);
    document.documentElement.style.setProperty('--vh', h + 'px');
  } catch {}
  try {
    const tb = document.querySelector('.topbar');
    if (tb) document.documentElement.style.setProperty('--topbar-h', tb.getBoundingClientRect().height + 'px');
  } catch {}
}

window.addEventListener('resize', () => msrSetViewportVars());
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', () => msrSetViewportVars());
  window.visualViewport.addEventListener('scroll', () => msrSetViewportVars());
}


const state = {
  role: 'user',
  roles: ['user'],
  categories: [],
  tests: [],
  selectedCategory: null,
  selectedTest: null,
  answers: {}, // {q: {choices: string[], manual: string[]}}
  q: 1,
  total: 0,
  adminTab: 'answers', // 'answers' | 'baseline'
  baselineIndex: 1,
  baselineDone: [],
  gate: { required: false, message: '', channel_url: '', group_url: '' },
};

function emptyAnswer() {
  // manualSlots keeps positional inputs (a,b,c,...) for the UI
  // manual is kept only for backward compatibility (submit will normalize)
  return { choices: [], manualSlots: ['', ''] };
}

function hasAnyAnswer(a) {
  if (!a) return false;
  const m = Array.isArray(a.manualSlots) ? a.manualSlots : (Array.isArray(a.manual) ? a.manual : []);
  return (Array.isArray(a.choices) && a.choices.length) || (Array.isArray(m) && m.some((x) => (x || '').trim() !== ''));
}

function normalizeAnswerObj(a) {
  const letters = ['A','B','C','D','E','F'];
  const c = Array.isArray(a?.choices) ? a.choices.map((x) => String(x || '').toUpperCase()).filter((x) => letters.includes(x)) : [];
  const uniqC = [...new Set(c)].sort();
  const rawManual = Array.isArray(a?.manualSlots) ? a.manualSlots : (Array.isArray(a?.manual) ? a.manual : []);
  const mRaw = Array.isArray(rawManual) ? rawManual.map((x) => String(x || '').trim()).filter((x) => x !== '') : [];
  const uniqM = [...new Set(mRaw)];
  return { choices: uniqC, manual: uniqM };
}


/* ===========================
   Manual math normalization
   - sqrt(4) / √4 -> 2 (perfect squares)
   - fractions -> decimals when possible (7/2 -> 3.5)
   - decimals stay decimals (3.50 -> 3.5)
   - non-terminating fractions stay reduced (1/3 -> 1/3)
   =========================== */

function _gcd(a, b) {
  a = Math.abs(a); b = Math.abs(b);
  while (b) { const t = a % b; a = b; b = t; }
  return a || 1;
}

function _normFrac(n, d) {
  if (d === 0) return null;
  if (d < 0) { n = -n; d = -d; }
  const g = _gcd(n, d);
  return { n: n / g, d: d / g, g };
}


function _powBigInt(base, exp) {
  let b = BigInt(base);
  let e = BigInt(exp);
  let out = 1n;
  while (e > 0n) {
    if (e & 1n) out *= b;
    b *= b;
    e >>= 1n;
  }
  return out;
}

function _finiteDecimalFromFrac(nBig, dBig) {
  // Returns exact finite decimal string if n/d terminates in base-10; otherwise null.
  if (dBig === 0n) return null;
  let n = nBig;
  let d = dBig;
  // normalize sign to numerator
  if (d < 0n) { n = -n; d = -d; }
  if (n === 0n) return "0";

  const neg = n < 0n;
  let a = neg ? -n : n;

  // reduce first (gcd in Number land can overflow; do BigInt gcd)
  const gcdBig = (x, y) => {
    x = x < 0n ? -x : x;
    y = y < 0n ? -y : y;
    while (y !== 0n) { const t = x % y; x = y; y = t; }
    return x === 0n ? 1n : x;
  };
  const g = gcdBig(a, d);
  a /= g; d /= g;

  // factor denominator into 2^p * 5^q; if leftover != 1 -> repeating decimal
  let dd = d;
  let p = 0n, q = 0n;
  while (dd % 2n === 0n) { dd /= 2n; p++; }
  while (dd % 5n === 0n) { dd /= 5n; q++; }
  if (dd !== 1n) return null;

  const k = p > q ? p : q; // digits after decimal
  const mul2 = k - p;
  const mul5 = k - q;

  const scaled = a * _powBigInt(2, mul2) * _powBigInt(5, mul5); // over 10^k
  const denom10 = _powBigInt(10, k);

  const intPart = scaled / denom10;
  const fracPart = scaled % denom10;

  if (k === 0n || fracPart === 0n) {
    return (neg ? "-" : "") + intPart.toString();
  }

  let fracStr = fracPart.toString();
  const needPad = Number(k) - fracStr.length;
  if (needPad > 0) fracStr = "0".repeat(needPad) + fracStr;

  // trim trailing zeros
  fracStr = fracStr.replace(/0+$/g, "");
  const out = (neg ? "-" : "") + intPart.toString() + "." + fracStr;
  return out;
}

function simplifyManualString(raw) {
  let s = String(raw ?? '').trim();
  if (!s) return { out: '', valid: true, changed: false };

  // normalize common symbols and spacing
  s = s.replace(/\s+/g, '');
  s = s.replace(/[×∙·]/g, '*').replace(/[÷]/g, '/').replace(/[−]/g, '-').replace(/,/g, '.');

  // sqrt forms: √4, √(4), sqrt(4)
  let m = s.match(/^√\(?(-?\d+)\)?$/);
  if (!m) m = s.match(/^sqrt\((-?\d+)\)$/i);
  if (m) {
    const n = parseInt(m[1], 10);
    if (Number.isFinite(n) && n >= 0) {
      const r = Math.round(Math.sqrt(n));
      if (r * r === n) {
        const out = String(r);
        return { out, valid: true, changed: out !== s };
      }
    }
    return { out: s, valid: true, changed: false };
  }

  // integer
  if (/^-?\d+$/.test(s)) {
    const out = String(parseInt(s, 10));
    return { out, valid: true, changed: out !== s };
  }

  // fraction a/b  -> (if terminating) decimal; else reduced fraction
  m = s.match(/^(-?\d+)\/(-?\d+)$/);
  if (m) {
    let nStr = m[1], dStr = m[2];
    try {
      const nBig = BigInt(nStr);
      const dBig = BigInt(dStr);
      if (dBig === 0n) return { out: s, valid: true, changed: false };

      const dec = _finiteDecimalFromFrac(nBig, dBig);
      if (dec !== null) {
        return { out: dec, valid: true, changed: dec !== s };
      }

      // non-terminating: keep reduced fraction (normalized sign)
      // reuse BigInt gcd from _finiteDecimalFromFrac by calling it again via internal logic
      // (lightweight re-implementation here)
      const gcdBig = (x, y) => {
        x = x < 0n ? -x : x;
        y = y < 0n ? -y : y;
        while (y !== 0n) { const t = x % y; x = y; y = t; }
        return x === 0n ? 1n : x;
      };
      let n = nBig, d = dBig;
      if (d < 0n) { n = -n; d = -d; }
      const g = gcdBig(n, d);
      n /= g; d /= g;
      const out = (d === 1n) ? n.toString() : `${n.toString()}/${d.toString()}`;
      return { out, valid: true, changed: out !== s };
    } catch {
      return { out: s, valid: true, changed: false };
    }
  }

  // decimal -> normalized decimal (trim trailing zeros; 3. -> 3 is handled by regex)
  m = s.match(/^(-?\d+)\.(\d+)$/);
  if (m) {
    const sign = m[1].startsWith('-') ? '-' : '';
    let whole = m[1].replace('-', '');
    let frac = m[2];

    // strip leading zeros in whole (but keep at least one digit)
    whole = whole.replace(/^0+(?=\d)/, '');
    // strip trailing zeros in fractional part
    frac = frac.replace(/0+$/g, '');

    if (frac.length === 0) {
      const out = sign + String(parseInt(whole || '0', 10));
      return { out, valid: true, changed: out !== s };
    }
    const out = sign + (whole || '0') + '.' + frac;
    return { out, valid: true, changed: out !== s };
  }

  // If it's a more complex expression, keep as-is (backend may handle it)
  return { out: s, valid: true, changed: false };
}


function _isAnswered(ans) {
  const a = ans || emptyAnswer();
  const hasChoice = Array.isArray(a.choices) && a.choices.length > 0;
  const slots = Array.isArray(a.manualSlots) ? a.manualSlots : (Array.isArray(a.manual) ? a.manual : []);
  const hasManual = Array.isArray(slots) && slots.some((x) => String(x || '').trim() !== '');
  return hasChoice || hasManual;
}

function prepareAnswerForSubmit(ans) {
  const letters = ['A','B','C','D','E','F'];
  const c = Array.isArray(ans?.choices) ? ans.choices.map((x) => String(x || '').toUpperCase()).filter((x) => letters.includes(x)) : [];
  const choices = [...new Set(c)].sort();

  const rawSlots = Array.isArray(ans?.manualSlots) ? ans.manualSlots : (Array.isArray(ans?.manual) ? ans.manual : []);
  const invalid = [];
  const simplifiedSlots = (Array.isArray(rawSlots) ? rawSlots : []).map((x, idx) => {
    const r = simplifyManualString(x);
    if (!r.valid && r.reason === 'reduce') {
      invalid.push({ idx, from: String(x || ''), suggest: r.suggest });
      return String(x || '').trim();
    }
    return String(r.out || '').trim();
  });

  const manual = [...new Set(simplifiedSlots.filter((x) => x !== ''))];
  return { out: { choices, manual }, invalid };
}

function prepareAllAnswersForSubmit(ansMap) {
  const out = {};
  const invalidAll = [];
  for (const [k, v] of Object.entries(ansMap || {})) {
    const p = prepareAnswerForSubmit(v || emptyAnswer());
    out[String(k)] = p.out;
    if (p.invalid.length) invalidAll.push({ q: String(k), items: p.invalid });
  }
  return { out, invalidAll };
}



function ensureAnswerForUI(a) {
  const letters = ['A','B','C','D','E','F'];
  const c = Array.isArray(a?.choices) ? a.choices.map((x) => String(x || '').toUpperCase()).filter((x) => letters.includes(x)) : [];
  const uniqC = [...new Set(c)].sort();

  const rawManual = Array.isArray(a?.manualSlots) ? a.manualSlots : (Array.isArray(a?.manual) ? a.manual : []);
  const slots = Array.isArray(rawManual) ? rawManual.map((x) => String(x ?? '')) : [];
  while (slots.length < 2) slots.push('');

  return { choices: uniqC, manualSlots: slots };
}

function tg() {
  return window.Telegram && window.Telegram.WebApp ? window.Telegram.WebApp : null;
}

function getInitData() {
  const t = tg();
  if (!t) return '';
  return t.initData || '';
}

function applyTheme(theme) {
  const root = document.documentElement;
  if (theme === 'light') root.setAttribute('data-theme', 'light');
  else root.removeAttribute('data-theme');
  localStorage.setItem('msr_theme', theme);
}

function toggleTheme() {
  const current = localStorage.getItem('msr_theme') || 'dark';
  applyTheme(current === 'dark' ? 'light' : 'dark');
}

function openLink(url) {
  const t = tg();
  if (t && typeof t.openTelegramLink === 'function') {
    t.openTelegramLink(url);
    return;
  }
  window.location.href = url;
}

async function apiGet(path) {
  const initData = getInitData();
  const res = await fetch(path, {
    method: 'GET',
    headers: initData ? { 'X-Telegram-Init-Data': initData } : {},
    credentials: 'same-origin',
  });
  return res;
}

async function apiPost(path, body) {
  const initData = getInitData();
  const res = await fetch(path, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(initData ? { 'X-Telegram-Init-Data': initData } : {}),
    },
    body: JSON.stringify(body || {}),
    credentials: 'same-origin',
  });
  return res;
}

function showGate(required, msg, chUrl, grUrl) {
  state.gate = { required, message: msg || '', channel_url: chUrl || '', group_url: grUrl || '' };
  $('screenGate').hidden = !required;
  $('screenMain').hidden = required;
  if (!required) return;
  $('gateMsg').textContent = msg || "Mini App’dan foydalanish uchun obuna bo‘lish shart.";
  $('gateChannel').href = chUrl || '#';
  $('gateGroup').href = grUrl || '#';
}

function setSubtitle(text) {
  $('subtitle').textContent = text;
}

function setStatus(text) {
  $('pillStatus').textContent = text;
}

function isAdminUI() {
  const r = Array.isArray(state.roles) ? state.roles : [state.role];
  return MODE === 'admin' && (r.includes('admin') || r.includes('ceo'));
}

function setSolveVisible(visible) {
  $('screenSolve').hidden = !visible;
  $('testsList').hidden = visible;
  $('result').hidden = true;
}

function resetAnswersForTest(test) {
  state.answers = {};
  state.q = 1;
  state.total = test ? test.num_questions : 0;
  for (let i = 1; i <= state.total; i++) state.answers[i] = emptyAnswer();
  updateProgress();
  renderNav();
  renderChoices();
}

function updateProgress() {
  const total = state.total || 0;
  const done = Object.values(state.answers).filter((v) => hasAnyAnswer(v)).length;
  const pct = total ? Math.round((done / total) * 100) : 0;
  $('bar').style.width = `${pct}%`;
  $('progressText').textContent = `${done} / ${total}`;
}

function renderNav() {
  const wrap = $('qnav');
  wrap.innerHTML = '';
  const total = state.total || 0;
  for (let i = 1; i <= total; i++) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'qbtn' + (state.q === i ? ' active' : '') + (hasAnyAnswer(state.answers[i]) ? ' done' : '');
    b.textContent = String(i);
    b.onclick = () => { state.q = i; renderNav(); renderChoices(); };
    wrap.appendChild(b);
  }
}

function renderChoices() {
  $('qnum').textContent = String(state.q);
  const wrap = $('choices');
  wrap.innerHTML = '';

  const current = ensureAnswerForUI(state.answers[state.q] || emptyAnswer());
  state.answers[state.q] = current;

  const letters = ['A','B','C','D','E','F'];
  const row = document.createElement('div');
  row.className = 'choicesRow';

  letters.forEach((ch) => {
    const btn = document.createElement('button');
    btn.type = 'button';
    const active = current.choices.includes(ch);
    btn.className = 'choice' + (active ? ' active' : '');
    btn.textContent = ch;
    btn.onclick = () => {
      const set = new Set(current.choices);
      if (set.has(ch)) set.delete(ch); else set.add(ch);
      current.choices = [...set].sort();
      state.answers[state.q] = current;
      renderChoices();
      renderNav();
      updateProgress();
    };
    row.appendChild(btn);
  });

  const clearBtn = document.createElement('button');
  clearBtn.type = 'button';
  clearBtn.className = 'choice empty' + (!hasAnyAnswer(current) ? ' active' : '');
  clearBtn.textContent = '—';
  clearBtn.onclick = () => {
    state.answers[state.q] = emptyAnswer();
    renderChoices();
    renderNav();
    updateProgress();
  };
  row.appendChild(clearBtn);
  wrap.appendChild(row);

  // manual answers (a, b, then ... adds c, d, ...)
  const manualBox = document.createElement('div');
  manualBox.className = 'manualBox';

  const label = document.createElement('div');
  label.className = 'muted small';
  label.textContent = '✍ Manual javob(lar):';
  manualBox.appendChild(label);

  const fields = document.createElement('div');
  fields.className = 'manualFields';

  const saveSlots = (slots) => {
    const prev = state.answers[state.q] || emptyAnswer();
    const prevDone = _isAnswered(prev);

    // If the user is entering manual answers, we should ignore any accidental choice selection.
    // This also fixes the UX issue where the "—" (empty/clear) button can appear "pressed"
    // and manual answers feel "not counted" until the user toggles A/B/C.
    const hasManualNow = Array.isArray(slots) && slots.some((x) => String(x || '').trim() !== '');
    if (hasManualNow) current.choices = [];

    current.manualSlots = slots;
    // keep manual too (compat), but submit will normalize anyway
    current.manual = slots;
    state.answers[state.q] = current;

    const nowDone = _isAnswered(current);
    // Only refresh nav/progress when the answered-status changes (prevents lag on every keystroke)
    if (prevDone !== nowDone) {
      renderNav();
      updateProgress();
    }
  };

  const lettersLower = 'abcdefghijklmnopqrstuvwxyz';
  const slots = Array.isArray(current.manualSlots) ? [...current.manualSlots] : ['', ''];
  while (slots.length < 2) slots.push('');

  const addSlot = () => {
    if (slots.length >= lettersLower.length) return;
    slots.push('');
    saveSlots(slots);
    renderChoices();
  };

  slots.forEach((val, idx) => {
    const row2 = document.createElement('div');
    row2.className = 'manualRow';

    const l = document.createElement('div');
    l.className = 'manualLabel';
    l.textContent = `${lettersLower[idx]})`;

    const inpWrap = document.createElement('div');
    inpWrap.className = 'manualInputWrap';

    const inp2 = document.createElement('input');
    inp2.type = 'text';
    inp2.maxLength = 128;
    inp2.className = 'manualInput';
    inp2.placeholder = idx < 2 ? '' : '...';
        inp2.value = String(val ?? '');

    // Custom Photomath-like keyboard (prevents native OS keyboard + double typing)
    inp2.readOnly = true;
    inp2.setAttribute('inputmode', 'none');
    inp2.autocapitalize = 'off';
    inp2.autocomplete = 'off';
    inp2.spellcheck = false;

    const applyValue = (v) => {
      inp2.classList.remove('invalid');
      inp2.removeAttribute('title');
      inp2.value = v;
      slots[idx] = v;
      saveSlots(slots);
    };

    const openKB = () => {
      if (!window.msrMathKeyboard) return;

      // Visual caret (readonly inputs don't show a native caret on many devices)
      document.querySelectorAll('.manualInputWrap.focused').forEach((x) => x.classList.remove('focused'));
      inpWrap.classList.add('focused');

      window.msrMathKeyboard.show(inp2, {
        getValue: () => String(slots[idx] ?? ''),
        setValue: (v) => applyValue(String(v ?? '')),
        // Force progress/nav refresh on Done. Some devices/UI states can keep the "—" button
        // visually active until a re-render happens, which feels like manual answers are not counted.
        onDone: () => {
          inpWrap.classList.remove('focused');
          inp2.blur();
          // Defer to let blur/hide finish cleanly.
          setTimeout(() => {
            renderNav();
            updateProgress();
            renderChoices();
          }, 0);
        },
      });
    };

    inp2.addEventListener('focus', openKB);
    inp2.addEventListener('click', openKB);

    inp2.onblur = () => {
      const r = simplifyManualString(inp2.value);
      if (!r.valid && r.reason === 'reduce') {
        inp2.classList.add('invalid');
        inp2.title = `Kasrni qisqartiring: ${r.suggest}`;
        // Keep original value (strict rule)
        slots[idx] = inp2.value;
        saveSlots(slots);
        return;
      }
      // Auto-simplify only when valid (e.g., √4 -> 2, 0.5 -> 1/2)
      if (r.changed) {
        inp2.value = r.out;
      }
      slots[idx] = inp2.value;
      saveSlots(slots);
    };

    row2.appendChild(l);
    inpWrap.appendChild(inp2);
    row2.appendChild(inpWrap);

    // Only show the "..." button on the last row
    if (idx === slots.length - 1) {
      const more = document.createElement('button');
      more.type = 'button';
      more.className = 'ghost dots manualMore';
      more.textContent = '...';
      more.onclick = addSlot;
      row2.appendChild(more);
    }

    fields.appendChild(row2);
  });

  manualBox.appendChild(fields);
  wrap.appendChild(manualBox);
}

function goPrev() {
  if (state.q > 1) state.q -= 1;
  renderNav();
  renderChoices();
}

function goNext() {
  if (state.q < state.total) state.q += 1;
  renderNav();
  renderChoices();
}

function mountAdminToolbar() {
  // Inject admin toolbar into solveMeta area
  const meta = $('solveMeta');
  const exists = document.getElementById('adminToolbar');
  if (exists) exists.remove();
  if (!isAdminUI()) return;

  const box = document.createElement('div');
  box.id = 'adminToolbar';
  box.className = 'adminToolbar';

  const tabs = document.createElement('div');
  tabs.className = 'adminTabs';

  const tabAnswers = document.createElement('button');
  tabAnswers.type = 'button';
  tabAnswers.className = 'ghost';
  tabAnswers.textContent = '✅ To‘g‘ri javoblar';
  tabAnswers.onclick = async () => {
    state.adminTab = 'answers';
    await refreshBaselineStatus();
    renderAdminHints();
  };

  const tabBaseline = document.createElement('button');
  tabBaseline.type = 'button';
  tabBaseline.className = 'ghost';
  tabBaseline.textContent = '🧪 Baseline (10 ta)';
  tabBaseline.onclick = async () => {
    state.adminTab = 'baseline';
    await refreshBaselineStatus();
    renderAdminHints();
  };

  tabs.appendChild(tabAnswers);
  tabs.appendChild(tabBaseline);

  const baselineRow = document.createElement('div');
  baselineRow.className = 'baselineRow';

  const sel = document.createElement('select');
  sel.id = 'baselineSelect';
  for (let i = 1; i <= 10; i++) {
    const opt = document.createElement('option');
    opt.value = String(i);
    opt.textContent = `Fake user #${i}`;
    sel.appendChild(opt);
  }
  sel.value = String(state.baselineIndex);
  sel.onchange = () => {
    state.baselineIndex = parseInt(sel.value, 10) || 1;
  };

  baselineRow.appendChild(sel);

  box.appendChild(tabs);
  box.appendChild(baselineRow);

  meta.appendChild(box);
}

function renderAdminHints() {
  const meta = $('solveMeta');
  const hintId = 'adminHint';
  const old = document.getElementById(hintId);
  if (old) old.remove();
  if (!isAdminUI() || !state.selectedTest) return;

  const hint = document.createElement('div');
  hint.id = hintId;
  hint.className = 'tag ' + ((state.selectedTest.is_rasch && state.baselineDone.length < 10) ? 'warn' : 'ok');

  if (state.selectedTest.is_rasch && state.baselineDone.length < 10) {
    hint.textContent = `⚠️ Rasch test: Baseline kerak (${state.baselineDone.length}/10)`;
  } else {
    hint.textContent = '✅ Test sozlamalari';
  }

  meta.appendChild(hint);

  // Update submit button label
  const btn = $('btnSubmit');
  if (state.adminTab === 'answers') btn.textContent = '💾 Javoblarni saqlash';
  else btn.textContent = '💾 Baseline saqlash';
}

async function refreshBaselineStatus() {
  if (!isAdminUI() || !state.selectedTest || !state.selectedTest.is_rasch) {
    state.baselineDone = [];
    return;
  }
  try {
    const res = await apiGet(`/api/admin/baseline_status?test_id=${encodeURIComponent(state.selectedTest.id)}`);
    const data = await res.json();
    if (res.ok) {
      state.baselineDone = data.done || [];
    }
  } catch (_) {
    // ignore
  }
}

function startSolve(test) {
  state.selectedTest = test;
  setSolveVisible(true);

  $('solveName').textContent = test.name;
  $('solveMeta').textContent = `${test.num_questions} ta savol${test.is_rasch ? ' • Rasch' : ''}`;

  if (isAdminUI()) {
    setSubtitle('Admin panel');
  } else {
    setSubtitle('Test tekshirish');
  }

  resetAnswersForTest(test);
  mountAdminToolbar();
  refreshBaselineStatus().then(() => renderAdminHints());
}

function backToTests() {
  state.selectedTest = null;
  setSolveVisible(false);
  setSubtitle(isAdminUI() ? 'Admin panel' : 'Test tekshirish');
}

function renderCategories() {
  const wrap = $('catChips');
  wrap.innerHTML = '';
  state.categories.forEach((c) => {
    const el = document.createElement('div');
    el.className = 'chip' + (state.selectedCategory === c.key ? ' active' : '');
    el.textContent = c.label;
    el.onclick = () => selectCategory(c.key);
    wrap.appendChild(el);
  });
}

function renderTests() {
  const list = $('testsList');
  list.innerHTML = '';

  if (!state.selectedCategory) {
    setStatus('Kategoriya tanlang');
    return;
  }

  if (!state.tests.length) {
    setStatus('Test topilmadi');
    const empty = document.createElement('div');
    empty.className = 'muted';
    empty.textContent = 'Hozircha test yo‘q.';
    list.appendChild(empty);
    return;
  }

  setStatus(`${state.tests.length} ta test`);

  state.tests.forEach((t) => {
    const item = document.createElement('div');
    item.className = 'item';

    const left = document.createElement('div');
    left.className = 'itemLeft';
    const title = document.createElement('div');
    title.className = 'itemTitle';
    title.textContent = t.name;
    const meta = document.createElement('div');
    meta.className = 'itemMeta';
    meta.textContent = `${t.num_questions} ta savol${t.is_rasch ? ' • Rasch' : ''}`;
    left.appendChild(title);
    left.appendChild(meta);

    const right = document.createElement('div');
    right.className = 'itemRight';

    const btn = document.createElement('button');
    btn.className = 'btn primary';
    btn.type = 'button';
    btn.textContent = isAdminUI() ? 'Ochish' : 'Boshlash';
    btn.onclick = () => startSolve(t);

    // In user mode, hide non-ready rasch tests (server already filters for_check=1)
    if (!isAdminUI() && t.is_rasch && !t.baseline_ready) {
      btn.className = 'btn';
      btn.textContent = 'Tayyor emas';
      btn.disabled = true;
    }

    right.appendChild(btn);
    item.appendChild(left);
    item.appendChild(right);
    list.appendChild(item);
  });
}

async function selectCategory(catKey) {
  state.selectedCategory = catKey;
  state.tests = [];
  state.selectedTest = null;
  setSolveVisible(false);

  renderCategories();
  setStatus('Yuklanmoqda…');

  try {
    const forCheck = isAdminUI() ? '' : '&for_check=1';
    const res = await apiGet(`/api/tests?category=${encodeURIComponent(catKey)}${forCheck}`);
    const data = await res.json();

    if (res.status === 403 && data.join_required) {
      showGate(true, data.message, data.channel_url, data.group_url);
      return;
    }

    state.tests = data.tests || [];
    showGate(false);
    renderTests();
  } catch (e) {
    setStatus('Xatolik');
  }
}

async function loadCategories() {
  try {
    const res = await apiGet('/api/categories');
    const data = await res.json();
    if (res.status === 403 && data.join_required) {
      showGate(true, data.message, data.channel_url, data.group_url);
      return false;
    }
    state.categories = data.categories || [];
    renderCategories();
    return true;
  } catch (_) {
    return false;
  }
}

async function loadMe() {
  try {
    const res = await apiGet('/api/me');
    const data = await res.json();
    if (res.ok) {
      state.roles = Array.isArray(data.roles) ? data.roles : [data.role || 'user'];
      state.role = state.roles.includes('ceo') ? 'ceo' : state.roles.includes('admin') ? 'admin' : 'user';
    }
  } catch (_) {}
}

function showResult(data) {
  $('result').hidden = false;
  $('mCorrect').textContent = `${data.result.raw_correct} / ${data.result.total}`;
  // Score label can change (Foiz / Rasch ball / SAT ball)
  const lbl = (data.result && data.result.score_label) ? String(data.result.score_label) : 'Foiz';
  const lblEl = document.getElementById('mScoreLabel');
  if (lblEl) lblEl.textContent = lbl;
  $('mPercent').textContent = `${data.result.score_text}`;

  if (data.result.extra_label && data.result.extra_value) {
    $('mExtraWrap').hidden = false;
    $('mExtraLabel').textContent = data.result.extra_label;
    $('mExtra').textContent = data.result.extra_value;
  } else {
    $('mExtraWrap').hidden = true;
  }

  $('btnPdf').onclick = () => data.deeplinks.pdf ? openLink(data.deeplinks.pdf) : null;
  const certId = data.certificate_id || data.certificateId || 0;
  $('btnCert').onclick = async () => {
    if (!certId) return;
    $('btnCert').disabled = true;
    try {
      const r = await apiPost('/api/send_certificate', { certificate_id: certId });
      const j = await r.json();
      if (!r.ok) {
        alert(j.error || 'Xatolik');
        return;
      }
      alert('✅ Sertifikat bot chatiga yuborildi');
    } finally {
      $('btnCert').disabled = false;
    }
  };
  $('btnAgain').onclick = () => { backToTests(); };
}

async function submitUser() {
  if (!state.selectedTest) return;
  $('btnSubmit').disabled = true;
  try {
    const prepared = prepareAllAnswersForSubmit(state.answers);
    if (prepared.invalidAll.length) {
      const first = prepared.invalidAll[0];
      const item = first.items[0];
      alert(`Kasrni eng minimal ko'rinishda kiriting.
Savol: ${first.q}
Noto'g'ri: ${item.from}
To'g'ri (misol): ${item.suggest}`);
      return;
    }

    const res = await apiPost('/api/submit', {
      test_id: state.selectedTest.id,
      answers: prepared.out,
    });
    const data = await res.json();

    if (res.status === 403 && data.join_required) {
      showGate(true, data.message, data.channel_url, data.group_url);
      return;
    }

    if (!res.ok) {
      alert(data.error || 'Xatolik');
      return;
    }

    showResult(data);
  } finally {
    $('btnSubmit').disabled = false;
  }
}

async function saveAdminAnswers() {
  if (!state.selectedTest) return;
  $('btnSubmit').disabled = true;
  try {
    const prepared = prepareAllAnswersForSubmit(state.answers);
    if (prepared.invalidAll.length) {
      const first = prepared.invalidAll[0];
      const item = first.items[0];
      alert(`Kasrni eng minimal ko'rinishda kiriting.
Savol: ${first.q}
Noto'g'ri: ${item.from}
To'g'ri (misol): ${item.suggest}`);
      return;
    }

    const res = await apiPost('/api/admin/save_answers', {
      test_id: state.selectedTest.id,
      answers: prepared.out,
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Xatolik');
      return;
    }
    await refreshBaselineStatus();
    renderAdminHints();
    alert('✅ Saqlandi');
  } finally {
    $('btnSubmit').disabled = false;
  }
}

async function saveAdminBaseline() {
  if (!state.selectedTest) return;
  $('btnSubmit').disabled = true;
  try {
    const prepared = prepareAllAnswersForSubmit(state.answers);
    if (prepared.invalidAll.length) {
      const first = prepared.invalidAll[0];
      const item = first.items[0];
      alert(`Kasrni eng minimal ko'rinishda kiriting.
Savol: ${first.q}
Noto'g'ri: ${item.from}
To'g'ri (misol): ${item.suggest}`);
      return;
    }

    const res = await apiPost('/api/admin/baseline_submit', {
      test_id: state.selectedTest.id,
      baseline_index: state.baselineIndex,
      answers: prepared.out,
    });
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Xatolik');
      return;
    }
    state.baselineDone = data.done || state.baselineDone;
    renderAdminHints();
    alert(`✅ Baseline saqlandi (${data.have}/10)`);
  } finally {
    $('btnSubmit').disabled = false;
  }
}

async function bootFixedTest() {
  try {
    const res = await apiGet(`/api/test?test_id=${encodeURIComponent(FIXED_TEST_ID)}`);
    const data = await res.json();
    if (!res.ok) {
      alert(data.error || 'Test topilmadi');
      return;
    }
    // Hide sidebar categories panel for direct open
    document.querySelector('.panel').style.display = 'none';
    $('testsTitle').textContent = isAdminUI() ? 'Admin: Test' : 'Test';
    setStatus('—');
    setSolveVisible(true);
    startSolve(data.test);
  } catch (e) {
    alert('Xatolik');
  }
}

async function init() {
  msrSetViewportVars();

  const t = tg();
  if (t) {
    try { t.ready(); } catch (_) {}
    try { t.expand(); } catch (_) {}
    try { if (typeof t.disableVerticalSwipes === 'function') t.disableVerticalSwipes(); } catch (_) {}
  }

  applyTheme(localStorage.getItem('msr_theme') || 'dark');
  $('btnTheme').onclick = toggleTheme;

  $('gateCheck').onclick = async () => {
    // Re-check by reloading categories
    await loadCategories();
  };

  $('btnBack').onclick = backToTests;
  $('btnHome').onclick = () => {
    // Return to main list view
    state.selectedTest = null;
    state.q = 1;
    setSolveVisible(false);
    $('result').hidden = true;
    setSubtitle(isAdminUI() ? 'Admin panel' : 'Test tekshirish');
  };
  $('btnPrev').onclick = goPrev;
  $('btnNext').onclick = goNext;

  await loadMe();

  if (isAdminUI()) {
    setSubtitle('Admin panel');
    $('btnPdf').hidden = true;
    $('btnCert').hidden = true;
    $('btnAgain').hidden = true;
  } else {
    setSubtitle('Test tekshirish');
  }

  $('btnSubmit').onclick = async () => {
    if (isAdminUI()) {
      if (state.adminTab === 'baseline') await saveAdminBaseline();
      else await saveAdminAnswers();
    } else {
      await submitUser();
    }
  };

  const ok = await loadCategories();
  if (!ok) return;

  if (FIXED_TEST_ID) {
    await bootFixedTest();
    return;
  }

  // Select first category by default
  if (state.categories.length) {
    await selectCategory(state.categories[0].key);
  }
}


// -----------------------------
// Photomath-like math keyboard
// -----------------------------
(function () {
  function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

  function createKey(label, opts) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'msr-kb-key' + (opts?.wide ? ' wide' : '') + (opts?.pill ? ' pill' : '') + (opts?.primary ? ' primary' : '') + (opts?.ghost ? ' ghost' : '');
    b.textContent = label;
    b.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      opts?.onClick?.();
    });
    return b;
  }

  function createPill(label, isActive, onClick) {
    const b = createKey(label, { pill: true, onClick });
    if (isActive) b.classList.add('active');
    return b;
  }

  function make() {
    const kb = document.createElement('div');
    kb.id = 'msr-math-kb';
    kb.className = 'msr-kb hidden';
    kb.innerHTML = `
      <div class="msr-kb-wrap">
        <div class="msr-kb-top">
          <button type="button" class="msr-kb-topbtn" data-act="abc">abc</button>
          <button type="button" class="msr-kb-topbtn" data-act="undo">↶</button>
          <button type="button" class="msr-kb-topbtn" data-act="left">←</button>
          <button type="button" class="msr-kb-topbtn" data-act="right">→</button>
          <button type="button" class="msr-kb-topbtn" data-act="done">Done</button>
          <button type="button" class="msr-kb-topbtn danger" data-act="bksp">⌫</button>
        </div>

        <div class="msr-kb-pills"></div>
        <div class="msr-kb-gridWrap">
          <div class="msr-kb-grid"></div>
        </div>
      </div>
    `;
    document.body.appendChild(kb);

    const pillsEl = kb.querySelector('.msr-kb-pills');
    const gridEl = kb.querySelector('.msr-kb-grid');
    const topBtns = kb.querySelectorAll('.msr-kb-topbtn');

    const state = {
      visible: false,
      panel: 'ops', // ops | func | trig | calc
      abc: false,
      input: null,
      getValue: null,
      setValue: null,
      onDone: null,
      cursor: 0,
      hist: [],
      histCursor: [],
    };
    state.wrap = null;
    state.measure = null;

    function ensureMeasure() {
      try {
        const wrap = state.wrap;
        if (!wrap) return null;
        if (state.measure && state.measure.isConnected) return state.measure;
        const m = document.createElement('span');
        m.className = 'msr-measure';
        wrap.appendChild(m);
        state.measure = m;
        return m;
      } catch { return null; }
    }

    function updateVisualCaret() {
      try {
        if (!state.wrap) return;
        const m = ensureMeasure();
        if (!m) return;
        const input = state.input;
        // Match input font
        const cs = window.getComputedStyle(input);
        m.style.font = cs.font;
        m.style.letterSpacing = cs.letterSpacing;
        // Measure text up to cursor
        const v = readValue();
        const upto = v.slice(0, clamp(state.cursor, 0, v.length));
        m.textContent = upto || '';
        const x = m.getBoundingClientRect().width;
        state.wrap.style.setProperty('--caret-x', String(Math.max(0, x)) + 'px');
      } catch {}
    }


    function readValue() {
      try { return String(state.getValue ? state.getValue() : (state.input?.value ?? '')); }
      catch { return String(state.input?.value ?? ''); }
    }
    function writeValue(v) {
      try { state.setValue ? state.setValue(v) : (state.input.value = v); }
      catch { if (state.input) state.input.value = v; }
      updateVisualCaret();
    }

    function pushHist() {
      const v = readValue();
      const c = state.cursor;
      // avoid duplicates
      if (state.hist.length && state.hist[state.hist.length - 1] === v && state.histCursor[state.histCursor.length - 1] === c) return;
      state.hist.push(v);
      state.histCursor.push(c);
      if (state.hist.length > 100) { state.hist.shift(); state.histCursor.shift(); }
    }

    function setCursor(pos) {
      const v = readValue();
      state.cursor = clamp(pos, 0, v.length);
      // keep selection in input if possible
      try { state.input?.setSelectionRange(state.cursor, state.cursor); } catch {}
      updateVisualCaret();
    }

    function insert(str) {
      pushHist();
      const v = readValue();
      const a = v.slice(0, state.cursor);
      const b = v.slice(state.cursor);
      const out = a + str + b;
      writeValue(out);
      setCursor(state.cursor + str.length);
    }

    function insertTemplate(strWithSlots) {
      // Use "□" as placeholder marker, but we don't keep it in final string.
      // First placeholder becomes cursor position.
      pushHist();
      const marker = '□';
      const idx = strWithSlots.indexOf(marker);
      let str = strWithSlots;
      let relCursor = str.length;
      if (idx >= 0) {
        str = strWithSlots.replace(marker, '');
        relCursor = idx;
      }
      insertAtCursor(str, relCursor);
    }

    function insertAtCursor(str, relCursor) {
      const v = readValue();
      const a = v.slice(0, state.cursor);
      const b = v.slice(state.cursor);
      const out = a + str + b;
      writeValue(out);
      setCursor(state.cursor + clamp(relCursor, 0, str.length));
    }

    function backspace() {
      const v = readValue();
      if (state.cursor <= 0) return;
      pushHist();
      const out = v.slice(0, state.cursor - 1) + v.slice(state.cursor);
      writeValue(out);
      setCursor(state.cursor - 1);
    }

    function clearAll() {
      pushHist();
      writeValue('');
      setCursor(0);
    }

    function undo() {
      if (!state.hist.length) return;
      const v = state.hist.pop();
      const c = state.histCursor.pop();
      writeValue(v);
      setCursor(c ?? v.length);
    }

    function hide() {
      if (!state.visible) return;
      state.visible = false;
      kb.classList.add('hidden');
      document.body.classList.remove('msr-kb-open');
      document.body.style.setProperty('--msr-kb-h', '0px');
      state.input = null;
      state.getValue = null;
      state.setValue = null;
      state.onDone = null;
      state.wrap = null;
      if (state.measure && state.measure.isConnected) { try { state.measure.remove(); } catch {} }
      state.measure = null;
      state.hist = [];
      state.histCursor = [];
    }

    function show(input, ctx) {
      state.input = input;
      state.getValue = ctx?.getValue || null;
      state.setValue = ctx?.setValue || null;
      state.onDone = ctx?.onDone || null;
      try { state.wrap = input?.closest('.manualInputWrap') || null; } catch { state.wrap = null; }

      const v = readValue();
      const sel = (() => {
        try { return input?.selectionStart; } catch { return null; }
      })();
      state.cursor = sel == null ? v.length : clamp(sel, 0, v.length);

      state.visible = true;
      kb.classList.remove('hidden');
      document.body.classList.add('msr-kb-open');

      // compute height for padding
      requestAnimationFrame(() => {
        const h = kb.getBoundingClientRect().height;
        document.body.style.setProperty('--msr-kb-h', h + 'px');

        // Keep the focused field visible above the custom keyboard.
        // (Otherwise user has to scroll manually, which feels "not professional".)
        try {
          const rect = input.getBoundingClientRect();
          const viewportH = window.innerHeight || document.documentElement.clientHeight;
          const safeTop = 72; // header area
          const safeBottom = h + 16;
          let dy = 0;
          if (rect.bottom > viewportH - safeBottom) {
            dy = rect.bottom - (viewportH - safeBottom);
          } else if (rect.top < safeTop) {
            dy = rect.top - safeTop;
          }
          if (dy) {
            const scroller = document.querySelector('.shell');
            if (scroller) scroller.scrollBy({ top: dy, left: 0, behavior: 'smooth' });
            else window.scrollBy({ top: dy, left: 0, behavior: 'smooth' });
          }
        } catch {}
      });

      render();
      setCursor(state.cursor);
      updateVisualCaret();
    }

    const layouts = {
      ops: {
        cols: 6,
        keys: [
          [{t:'()', a:'tpl', v:'(□)'},{t:'>',a:'ins',v:'>'},{t:'7',a:'ins',v:'7'},{t:'8',a:'ins',v:'8'},{t:'9',a:'ins',v:'9'},{t:'÷',a:'ins',v:'÷'}],
          [{t:'a/b',a:'tpl',v:'(□)/( )'},{t:'√',a:'tpl',v:'√(□)'},{t:'4',a:'ins',v:'4'},{t:'5',a:'ins',v:'5'},{t:'6',a:'ins',v:'6'},{t:'×',a:'ins',v:'×'}],
          [{t:'□²',a:'tpl',v:'(□)^2'},{t:'x',a:'ins',v:'x'},{t:'1',a:'ins',v:'1'},{t:'2',a:'ins',v:'2'},{t:'3',a:'ins',v:'3'},{t:'−',a:'ins',v:'-'}],
          [{t:'π',a:'ins',v:'π'},{t:'%',a:'ins',v:'%'},{t:'0',a:'ins',v:'0'},{t:',',a:'ins',v:','},{t:'=',a:'ins',v:'='},{t:'+',a:'ins',v:'+'}],
        ],
      },
      abc: {
        cols: 8,
        keys: [
          'a b c d e f g h'.split(' ').map(x=>({t:x,a:'ins',v:x})),
          'i j k l m n o p'.split(' ').map(x=>({t:x,a:'ins',v:x})),
          'q r s t u v w x'.split(' ').map(x=>({t:x,a:'ins',v:x})),
          ['y','z','α','β','θ','ρ','Φ',' '].map(x=>({t:x===' ' ? '␠' : x,a:'ins',v:x===' ' ? ' ' : x})),
        ],
      },
      func: {
        cols: 6,
        keys: [
          [{t:'| |',a:'tpl',v:'|□|'},{t:'f(x)',a:'tpl',v:'f(□)'},{t:'log₁₀',a:'tpl',v:'log10(□)'},{t:'A/B',a:'tpl',v:'(□)/( )'},{t:'i',a:'ins',v:'i'},{t:'(, ,)',a:'tpl',v:'(□,,)'}],
          [{t:'□',a:'tpl',v:'[□]'},{t:'log₂',a:'tpl',v:'log2(□)'},{t:'log',a:'tpl',v:'log(□)'},{t:'P',a:'tpl',v:'P(□,)'},{t:'z',a:'ins',v:'z'},{t:'!',a:'ins',v:'!'}],
          [{t:'e',a:'ins',v:'e'},{t:'f(x,y)',a:'tpl',v:'f(□,)'},{t:'log₍₎',a:'tpl',v:'log_(□)()'},{t:'C',a:'tpl',v:'C(□,)'},{t:'Z̄',a:'tpl',v:'mean(□)'},{t:'[ ]',a:'tpl',v:'[□]'}],
          [{t:'exp',a:'tpl',v:'exp(□)'},{t:'g(,)',a:'tpl',v:'g(□,)'},{t:'ln',a:'tpl',v:'ln(□)'},{t:'( )',a:'tpl',v:'(□)'},{t:'sign',a:'tpl',v:'sign(□)'},{t:'[[ ]]',a:'tpl',v:'[[□]]'}],
        ],
      },
      trig: {
        cols: 6,
        keys: [
          [{t:'rad',a:'ins',v:'rad'},{t:'sin',a:'tpl',v:'sin(□)'},{t:'cos',a:'tpl',v:'cos(□)'},{t:'tan',a:'tpl',v:'tan(□)'},{t:'cot',a:'tpl',v:'cot(□)'},{t:'sec',a:'tpl',v:'sec(□)'}],
          [{t:'°',a:'ins',v:'°'},{t:'arcsin',a:'tpl',v:'arcsin(□)'},{t:'arccos',a:'tpl',v:'arccos(□)'},{t:'arctan',a:'tpl',v:'arctan(□)'},{t:'arccot',a:'tpl',v:'arccot(□)'},{t:'csc',a:'tpl',v:'csc(□)'}],
          [{t:'',a:'ins',v:''},{t:'sinh',a:'tpl',v:'sinh(□)'},{t:'cosh',a:'tpl',v:'cosh(□)'},{t:'tanh',a:'tpl',v:'tanh(□)'},{t:'coth',a:'tpl',v:'coth(□)'},{t:'sech',a:'tpl',v:'sech(□)'}],
          [{t:'',a:'ins',v:''},{t:'arsinh',a:'tpl',v:'arsinh(□)'},{t:'arcosh',a:'tpl',v:'arcosh(□)'},{t:'artanh',a:'tpl',v:'artanh(□)'},{t:'arcoth',a:'tpl',v:'arcoth(□)'},{t:'csch',a:'tpl',v:'csch(□)'}],
        ],
      },
      calc: {
        cols: 5,
        keys: [
          [{t:'lim',a:'tpl',v:'lim_{□→}'},{t:'d/dx',a:'tpl',v:'d/dx(□)'},{t:'∫dx',a:'tpl',v:'∫(□)dx'},{t:'dy/dx',a:'tpl',v:'dy/dx(□)'},{t:'aₙ',a:'tpl',v:'a_n'}],
          [{t:'lim+',a:'tpl',v:'lim_{□→+}'},{t:'d/dx□',a:'tpl',v:'d/dx□'},{t:'∫ d□',a:'tpl',v:'∫ d(□)'},{t:'dx',a:'ins',v:'dx'},{t:'(, ,)',a:'tpl',v:'(□,,)'}],
          [{t:'∞',a:'ins',v:'∞'},{t:'Σ',a:'tpl',v:'Σ_{□=}^{ }'},{t:"y'",a:'ins',v:"y'"},{t:'∑',a:'ins',v:'∑'},{t:'',a:'ins',v:''}],
        ],
      },
    };

    function renderPills() {
      pillsEl.innerHTML = '';
      const pillRow = document.createElement('div');
      pillRow.className = 'msr-kb-pillrow';
      pillRow.appendChild(createPill('±×÷', state.panel === 'ops' && !state.abc, () => { state.panel='ops'; state.abc=false; render(); }));
      pillRow.appendChild(createPill('f(x)', state.panel === 'func' && !state.abc, () => { state.panel='func'; state.abc=false; render(); }));
      pillRow.appendChild(createPill('sin', state.panel === 'trig' && !state.abc, () => { state.panel='trig'; state.abc=false; render(); }));
      pillRow.appendChild(createPill('lim', state.panel === 'calc' && !state.abc, () => { state.panel='calc'; state.abc=false; render(); }));
      pillRow.appendChild(createKey('AC', { pill: true, onClick: clearAll }));
      pillsEl.appendChild(pillRow);
    }

    function renderGrid() {
      gridEl.innerHTML = '';
      const layout = state.abc ? layouts.abc : (layouts[state.panel] || layouts.ops);
      gridEl.style.setProperty('--msr-kb-cols', String(layout.cols || 6));
      const rows = layout.keys || [];
      for (const row of rows) {
        for (const k of row) {
          const label = String(k.t ?? '');
          const keyBtn = createKey(label || ' ', {});
          if (!label) keyBtn.classList.add('empty');
          keyBtn.addEventListener('click', () => {
            if (!label) return;
            if (k.a === 'ins') insert(String(k.v ?? ''));
            else if (k.a === 'tpl') insertTemplate(String(k.v ?? ''));
          });
          gridEl.appendChild(keyBtn);
        }
      }
    }

    function render() {
      renderPills();
      renderGrid();
    }

    // Top buttons actions
    function act(name) {
      if (name === 'abc') { state.abc = !state.abc; render(); return; }
      if (name === 'undo') { undo(); return; }
      if (name === 'left') { setCursor(state.cursor - 1); return; }
      if (name === 'right') { setCursor(state.cursor + 1); return; }
      if (name === 'bksp') { backspace(); return; }
      if (name === 'done') {
        // IMPORTANT: call onDone BEFORE hide(), otherwise hide() clears callbacks.
        try { state.onDone?.(); } catch {}
        hide();
        return;
      }
    }

    topBtns.forEach((b) => {
      b.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const a = b.getAttribute('data-act');
        if (a) act(a);
      });
    });

    // Hide on tap outside
    document.addEventListener('click', (e) => {
      if (!state.visible) return;
      const t = e.target;
      if (kb.contains(t)) return;
      // do not auto-hide; user must press Done (more stable)
    });

    // Public API
    return { show, hide, isVisible: () => state.visible };
  }

  window.msrMathKeyboard = make();
})();

init();
