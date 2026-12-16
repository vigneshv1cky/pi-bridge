// Human-in-the-loop CAPTCHA detection: pure classifier plus a lightweight page-side facts
// collector. Distinguishes real blocking challenges and unsolved visible widgets from invisible
// background reCAPTCHA v3 badges, and detects when the owner has solved an embedded widget
// (response token present and no active challenge popup) so pi_handoff can return cleanly.

export function collectCaptchaFacts() {
  const isVisible = (el) => {
    if (!el || el.nodeType !== 1) return false;
    const cs = getComputedStyle(el);
    if (cs.display === 'none' || cs.visibility === 'hidden' || parseFloat(cs.opacity || '1') <= 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 10 && r.height > 10;
  };
  const all = (sel) => {
    const out = [];
    const roots = [document];
    const seen = new Set();
    while (roots.length) {
      const root = roots.pop();
      if (!root || seen.has(root)) continue;
      seen.add(root);
      try { root.querySelectorAll(sel).forEach((n) => out.push(n)); } catch { /* ignore */ }
      try { root.querySelectorAll('*').forEach((n) => { if (n.shadowRoot) roots.push(n.shadowRoot); }); } catch { /* ignore */ }
    }
    return out;
  };
  const iframes = all('iframe').slice(0, 60).map((f) => ({
    src: String(f.getAttribute('src') || f.src || '').slice(0, 300),
    title: String(f.getAttribute('title') || '').slice(0, 120),
    visible: isVisible(f),
  }));
  const widgetSel = '.g-recaptcha, .h-captcha, .cf-turnstile, #challenge-form, #challenge-running, #cf-challenge-running, #px-captcha, #arkose, [data-hcaptcha-widget-id]';
  const widgets = all(widgetSel).slice(0, 30).map((el) => ({
    id: String(el.id || ''),
    cls: String(typeof el.className === 'string' ? el.className : ''),
    size: String(el.getAttribute('data-size') || ''),
    hasSitekey: !!el.getAttribute('data-sitekey'),
    visible: isVisible(el),
  }));
  const hasVal = (sel) => all(sel).some((el) => typeof el.value === 'string' && el.value.trim().length > 10);
  return {
    url: String(location.href || ''),
    title: String(document.title || ''),
    text: String((document.body && document.body.innerText) || '').slice(0, 4000),
    iframes,
    widgets,
    tokens: {
      recaptcha: hasVal('textarea[name="g-recaptcha-response"], input[name="g-recaptcha-response"]'),
      hcaptcha: hasVal('textarea[name="h-captcha-response"], input[name="h-captcha-response"]'),
      turnstile: hasVal('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]'),
    },
  };
}

export function detectCaptchaFromFacts(facts) {
  if (!facts || typeof facts !== 'object') {
    return { present: false, blocking: false, provider: null, solved: false, interstitial: false, signals: [] };
  }
  const url = String(facts.url || '');
  const title = String(facts.title || '');
  const text = String(facts.text || '');
  const iframes = Array.isArray(facts.iframes) ? facts.iframes : [];
  const widgets = Array.isArray(facts.widgets) ? facts.widgets : [];
  const tokens = (facts.tokens && typeof facts.tokens === 'object') ? facts.tokens : {};
  const signals = [];
  let provider = null;
  let interstitial = false;
  let solved = false;
  let activePopup = false;

  const note = (p, sig, isInterstitial = false) => {
    if (!provider) provider = p;
    signals.push(sig);
    if (isInterstitial) interstitial = true;
  };

  // 1. Cloudflare interstitial and Turnstile widget
  if (/\/cdn-cgi\/challenge-platform/i.test(url)
      || /^just a moment\b/i.test(title.trim())
      || /attention required!?\s*\|\s*cloudflare/i.test(title)
      || widgets.some((w) => /^(challenge-form|challenge-running|cf-challenge-running)$/i.test(w.id))
      || (/checking your browser before accessing|verify you are human/i.test(text) && /cloudflare|ray id:/i.test(text))) {
    note('cloudflare', 'cloudflare-challenge', true);
  }
  const turnstileFrame = iframes.find((f) => f.visible && /challenges\.cloudflare\.com\/(cdn-cgi\/challenge-platform|turnstile)/i.test(f.src));
  const turnstileWidget = widgets.find((w) => w.visible && /\bcf-turnstile\b/i.test(w.cls));
  if (turnstileFrame || turnstileWidget) {
    note('cloudflare', turnstileFrame ? 'turnstile-iframe' : 'turnstile-widget', false);
    if (tokens.turnstile === true && !interstitial) solved = true;
  }

  // 2. reCAPTCHA (ignore invisible v3 badges when no challenge popup is visible)
  const recaptchaBframe = iframes.find((f) => f.visible && /recaptcha\/(api2|enterprise)\/bframe/i.test(f.src));
  const recaptchaAnchor = iframes.find((f) => f.visible && /recaptcha\/(api2|enterprise)\/anchor/i.test(f.src) && !/[?&]size=invisible\b/i.test(f.src));
  const recaptchaWidget = widgets.find((w) => w.visible && /\bg-recaptcha\b/i.test(w.cls) && !/^invisible$/i.test(w.size || ''));
  if (recaptchaBframe) {
    activePopup = true;
    note('recaptcha', 'recaptcha-challenge-popup', false);
  }
  if (recaptchaAnchor || recaptchaWidget) {
    note('recaptcha', recaptchaAnchor ? 'recaptcha-widget-iframe' : 'recaptcha-widget', false);
    if (tokens.recaptcha === true && !activePopup && !interstitial) solved = true;
  }

  // 3. hCaptcha
  const hcaptchaChallenge = iframes.find((f) => f.visible && /hcaptcha\.com/i.test(f.src) && /frame=challenge/i.test(f.src));
  const hcaptchaFrame = iframes.find((f) => f.visible && /hcaptcha\.com/i.test(f.src) && !/frame=challenge/i.test(f.src));
  const hcaptchaWidget = widgets.find((w) => w.visible && /\bh-captcha\b/i.test(w.cls));
  if (hcaptchaChallenge) {
    activePopup = true;
    note('hcaptcha', 'hcaptcha-challenge-popup', false);
  }
  if (hcaptchaFrame || hcaptchaWidget) {
    note('hcaptcha', hcaptchaFrame ? 'hcaptcha-iframe' : 'hcaptcha-widget', false);
    if (tokens.hcaptcha === true && !activePopup && !interstitial) solved = true;
  }

  // 4. Arkose / FunCaptcha
  if (iframes.some((f) => f.visible && /arkoselabs\.com|funcaptcha\.com/i.test(f.src))
      || widgets.some((w) => w.visible && /^arkose$/i.test(w.id))) {
    note('arkose', 'arkose-challenge', false);
  }

  // 5. DataDome
  if (iframes.some((f) => f.visible && /captcha-delivery\.com|datadome\.co/i.test(f.src))
      || (/datadome/i.test(text + ' ' + url) && /verify|human|captcha/i.test(text + ' ' + title))) {
    note('datadome', 'datadome-challenge', true);
  }

  // 6. PerimeterX / HUMAN
  if (widgets.some((w) => w.visible && /^px-captcha$/i.test(w.id))
      || iframes.some((f) => f.visible && /perimeterx|px-captcha/i.test(f.src))
      || (/press\s*&\s*hold/i.test(text) && /human|robot|verify/i.test(text + ' ' + title) && text.length < 1500)) {
    note('perimeterx', 'perimeterx-challenge', true);
  }

  // 7. AWS WAF
  if ((/awswaf|aws waf/i.test(url + ' ' + text + ' ' + iframes.map((f) => f.src).join(' '))
       && /human verification|captcha|verify/i.test(title + ' ' + text))) {
    note('aws-waf', 'aws-waf-challenge', true);
  }

  // 8. Generic challenge interstitial (kept narrow to short pages or explicit challenge URLs)
  if (!provider) {
    if (/\/(sorry\/index|captcha|bot-check|human-verification)(\b|\/|\?)/i.test(url)) {
      note('generic', 'challenge-url', true);
    } else if (text.length < 1500
      && /\b(verify you are human|are you a robot|i'?m not a robot|prove you'?re human|unusual traffic from your computer|complete the (security )?captcha|security check to access)\b/i.test(title + ' ' + text)) {
      note('generic', 'challenge-text', true);
    }
  }

  const present = signals.length > 0;
  const blocking = present && (!solved || activePopup || interstitial);
  return { present, blocking, provider, solved: present && solved && !activePopup && !interstitial, interstitial, signals };
}
