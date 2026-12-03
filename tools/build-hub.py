"""Fold the signer UI into the hub page.

The signer lives in its own file (signer/index.html), the hub in
hub/hub-only.html. The page that is published is hub/index.html and it is
built from both:

- the CSS is scoped to .signer-panel so it cannot fight with the hub styles
- the markup goes into the "IPA Signer" tab (no iframe any more)
- the script runs inside the script of the hub and shares its dictionary

Usage:  python tools/build-hub.py
"""
import re
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
HUB_BASE = REPO / "hub" / "hub-only.html"
HUB = REPO / "hub" / "index.html"
SIGNER = REPO / "signer" / "index.html"

PREFIX = ".signer-panel "


def fail(message):
    print("ERROR:", message)
    sys.exit(1)


def between(text, start, end, what):
    i = text.find(start)
    if i < 0:
        fail(f"cannot find {what} ({start!r})")
    j = text.find(end, i)
    if j < 0:
        fail(f"cannot find the end of {what}")
    return text[i:j]


def prefix_css(css, prefix):
    """Put every selector below the given prefix."""
    # Comments are dropped: they would end up in the middle of a selector.
    css = re.sub(r"/\*.*?\*/", "", css, flags=re.S)
    out = []
    i = 0
    while i < len(css):
        j = css.find("{", i)
        if j < 0:
            break
        selector = css[i:j].strip()
        depth = 1
        k = j + 1
        while k < len(css) and depth:
            if css[k] == "{":
                depth += 1
            elif css[k] == "}":
                depth -= 1
            k += 1
        body = css[j + 1:k - 1]
        if selector.startswith("@"):
            if selector.startswith("@media") or selector.startswith("@supports"):
                out.append(f"{selector} {{\n{prefix_css(body, prefix)}\n}}\n")
            else:
                out.append(f"{selector} {{ {body} }}\n")
        else:
            parts = [p.strip() for p in selector.split(",") if p.strip()]
            new_selector = ", ".join(prefix + " " + p for p in parts)
            out.append(f"{new_selector} {{ {body} }}\n")
        i = k
    return "".join(out)


def replace_once(hub, old, new, what):
    if old not in hub:
        fail(f"cannot find {what}")
    return hub.replace(old, new, 1)


def main():
    hub = HUB_BASE.read_text(encoding="utf-8")
    signer = SIGNER.read_text(encoding="utf-8")

    # ---------------------------------------------------------------- CSS ---
    signer_css = between(signer, "<style>", "</style>", "the CSS of the signer")
    signer_css = signer_css[len("<style>"):]
    scoped_css = prefix_css(signer_css, PREFIX)

    # The styles of the iframe are not needed any more.
    hub = replace_once(hub, """  /* ---------- signer embed ---------- */
  .embed-shell {
    border: 1px solid var(--border);
    border-radius: var(--radius);
    overflow: hidden;
    background: var(--panel);
  }
  .embed-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 12px;
    padding: 10px 14px; border-bottom: 1px solid var(--border);
    background: var(--panel-2);
  }
  .dots { display: flex; gap: 6px; }
  .dots i { width: 11px; height: 11px; border-radius: 50%; background: #3b4250; display: block; }
  .embed-bar .url { color: var(--muted); font-size: .8rem; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  iframe { display: block; width: 100%; height: calc(100vh - 250px); min-height: 620px; border: 0; background: #111; }

""", "  /* ---------- signer embed ---------- */\n\n", "the CSS of the iframe")

    hub = replace_once(hub, """    /* the embedded signer */
    .embed-bar { padding: 8px 10px; }
    .embed-bar .dots { display: none; }
    .embed-bar .url { display: none; }
    .embed-bar .btn {
      margin-left: auto; padding: 9px 14px; font-size: .83rem;
      white-space: nowrap; min-height: 40px;
    }
    iframe { height: calc(100vh - 230px); min-height: 460px; }

""", "    /* the signer */\n    .signer-panel .file-row { align-items: stretch; }\n\n", "the mobile CSS of the iframe")

    # The signer uses these names for the same colours.
    hub = replace_once(hub, """    --bad: #ff6b6b;
    --radius: 14px;
  }""", """    --bad: #ff6b6b;
    --radius: 14px;
    /* the signer uses these names for the same colours */
    --card: var(--panel);
    --danger: var(--bad);
    --success: var(--ok);
    --input-bg: var(--panel-2);
    --input-border: var(--border);
  }""", "the variables of the hub")

    hub_css_end = hub.find("</style>")
    if hub_css_end < 0:
        fail("the hub has no </style>")
    hub = (hub[:hub_css_end]
           + "\n  /* ---------- the signer (inside the IPA Signer tab) ---------- */\n"
           + scoped_css
           + "\n"
           + hub[hub_css_end:])

    # ------------------------------------------------------------ markup ---
    signer_markup = between(signer, "<main>", "</main>", "the markup of the signer")
    signer_markup = signer_markup[len("<main>"):]

    old_panel = between(
        hub,
        '  <!-- -------------------------------------------------------- IPA Signer -->',
        "  <!-- ------------------------------------------------------------- Admin -->",
        "the IPA Signer panel of the hub",
    )
    new_panel = (
        "  <!-- -------------------------------------------------------- IPA Signer -->\n"
        '  <section role="tabpanel" id="panel-signer" aria-labelledby="tab-signer" class="signer-panel">\n'
        "    <div class=\"wrap\">\n"
        + signer_markup.rstrip() + "\n"
        "    </div>\n"
        "  </section>\n\n"
    )
    hub = hub.replace(old_panel, new_panel)

    # The signer is part of the page now, so the footer links to its tab.
    hub = replace_once(
        hub,
        '  <a href="https://korridor-ipa-signer.xiaolanlin808.workers.dev/" target="_blank" rel="noopener" data-i18n="tab.signer">IPA Signer</a>',
        '  <a href="#signer" data-i18n="tab.signer">IPA Signer</a>',
        "the link in the footer",
    )

    # ------------------------------------------------------------ script ---
    # 1. the dictionary of the signer is merged into the one of the hub
    dictionary = between(signer, "<script>\n/* ------------------------------------------------------------- translations",
                         "</script>", "the translation block of the signer")
    dictionary = dictionary[len("<script>"):]
    anchor = "  var LANGS = ["
    if anchor not in hub:
        fail("cannot find the LANGS list of the hub")
    hub = hub.replace(anchor, dictionary.strip() + "\n\n" + anchor, 1)

    # 2. the code of the signer runs inside the script of the hub
    # The blocks are found by their marker, not by their position: the
    # standalone block of the signer is left out on purpose (the hub has a
    # language picker and a t() of its own).
    signer_blocks = re.findall(r"<script>(.*?)</script>", signer, re.S)
    signer_main = None
    signer_script_generator = None
    for block in signer_blocks:
        if "const CONFIG={" in block and signer_main is None:
            signer_main = block
        elif "function generateSigningScript" in block and signer_script_generator is None:
            signer_script_generator = block
    if signer_main is None:
        fail("cannot find the code of the signer")
    if signer_script_generator is None:
        fail("cannot find generateSigningScript")

    # The script generator has to be known before the script of the hub runs.
    hub_script_start = hub.find("<script>\n(function () {")
    if hub_script_start < 0:
        fail("cannot find the script of the hub")
    hub = (hub[:hub_script_start]
           + "<script>\n" + signer_script_generator.strip() + "\n</script>\n"
           + hub[hub_script_start:])

    # The code of the signer goes at the end of the script of the hub.
    tail = "})();\n</script>"
    if tail not in hub:
        fail("cannot find the end of the script of the hub")
    hub = hub.replace(
        tail,
        "  /* ======================= the signer ============================== */\n"
        + signer_main.rstrip() + "\n"
        + tail,
        1,
    )

    # 3. the hub does not talk to an iframe any more
    hub = replace_once(hub, """  var API_BASE = 'https://korridor-ipa-signer-api.xiaolanlin808.workers.dev/api';
  var SIGNER_URL = 'https://korridor-ipa-signer.xiaolanlin808.workers.dev/';
  var LANG_KEY = 'korridor.lang';
  var TOKEN_KEY = 'korridor.admin.token';
  // True once the embedded signer has actually loaded.
  var frameLoaded = false;
""", """  var API_BASE = 'https://korridor-ipa-signer-api.xiaolanlin808.workers.dev/api';
  var LANG_KEY = 'korridor.lang';
  var TOKEN_KEY = 'korridor.admin.token';
""", "the variables of the hub")

    hub = replace_once(hub, """  function setLang(code, fromFrame) {
    if (!I18N[code] || code === lang) { closeLangMenu(); return; }
    lang = code;
    try { localStorage.setItem(LANG_KEY, code); } catch (e) { /* ignore */ }
    applyI18n();
    syncLangUi();
    renderGames();
    renderBuilds();
    if (noteKey) setNote(noteKey);
    // keep the embedded signer in the same language
    document.getElementById('signerOpen').href = SIGNER_URL + '?lang=' + encodeURIComponent(code);
    if (fromFrame) return;
    var frame = document.getElementById('signerFrame');
    if (frameLoaded) {
      // Tell the running frame directly so it does not lose its state (a reload
      // would discard anything the user already selected).
      try {
        frame.contentWindow.postMessage({ type: 'korridor:lang', lang: code }, '*');
      } catch (e) { /* ignore */ }
    } else {
      // The frame has not loaded yet - bake the language into its URL.
      frame.src = SIGNER_URL + '?lang=' + encodeURIComponent(code);
    }
  }

  // The embedded signer tells us when its own flag picker changes the language.
  window.addEventListener('message', function (e) {
    if (e.source !== document.getElementById('signerFrame').contentWindow) return;
    var d = e.data;
    if (d && d.type === 'korridor:lang' && I18N[d.lang]) setLang(d.lang, true);
  });
""", """  function setLang(code) {
    if (!I18N[code] || code === lang) { closeLangMenu(); return; }
    lang = code;
    try { localStorage.setItem(LANG_KEY, code); } catch (e) { /* ignore */ }
    applyI18n();
    syncLangUi();
    renderGames();
    renderBuilds();
    if (noteKey) setNote(noteKey);
    // The signer is part of this page, so it follows the language as well.
    if (typeof applySignerLang === 'function') applySignerLang();
  }
""", "setLang of the hub")

    hub = replace_once(hub, """    if (name === 'games') refreshGames();
    if (name === 'admin') {
      refreshBuilds();
      refreshAdminCert();
    }
    if (name === 'signer') {
      // The frame is lazy-loaded; make sure it starts loading when the tab
      // is actually shown.
      var frame = document.getElementById('signerFrame');
      if (!frame.getAttribute('src')) frame.src = SIGNER_URL + '?lang=' + encodeURIComponent(lang);
    }
""", """    if (name === 'games') refreshGames();
    if (name === 'admin') {
      refreshBuilds();
      refreshAdminCert();
    }
    if (name === 'signer') {
      // The signer is set up at the end of the script, so it is started on
      // the next tick: the tab can be opened before that.
      setTimeout(function () {
        if (typeof initSigner === 'function') initSigner();
      }, 0);
    }
""", "the tab switching of the hub")

    hub = replace_once(hub, """  applyI18n();
  syncLangUi();
  document.getElementById('signerUrlLabel').textContent = SIGNER_URL.replace(/^https?:\\/\\//, '');
  var signerFrame = document.getElementById('signerFrame');
  signerFrame.addEventListener('load', function () { frameLoaded = true; });
  if (location.hash.replace('#', '') === 'signer') {
    signerFrame.src = SIGNER_URL + '?lang=' + encodeURIComponent(lang);
  }
  document.getElementById('signerOpen').href = SIGNER_URL + '?lang=' + encodeURIComponent(lang);
""", """  applyI18n();
  syncLangUi();
""", "the init of the hub")

    # The toast is shared with the signer, so it takes a type as well.
    hub = replace_once(hub, """  function toast(message) {
    var el = document.getElementById('toast');
    el.textContent = message;
    el.classList.add('show');
    setTimeout(function () { el.classList.remove('show'); }, 3200);
  }
""", """  function toast(message, type) {
    var el = document.getElementById('toast');
    el.textContent = message;
    el.className = 'toast show' + (type === 'success' ? ' success' : type === 'error' ? ' error' : '');
    clearTimeout(toast.timer);
    toast.timer = setTimeout(function () { el.classList.remove('show'); }, 3200);
  }
""", "the toast of the hub")

    # Placeholders can be translated as well.
    hub = replace_once(hub, """    scope.querySelectorAll('[data-i18n-aria]').forEach(function (el) {
      el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria')));
    });
""", """    scope.querySelectorAll('[data-i18n-aria]').forEach(function (el) {
      el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria')));
    });
    scope.querySelectorAll('[data-i18n-placeholder]').forEach(function (el) {
      el.setAttribute('placeholder', t(el.getAttribute('data-i18n-placeholder')));
    });
""", "applyI18n of the hub")

    # The toast of the hub gets the colours of the signer.
    hub = replace_once(hub, """  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
""", """  .toast.show { opacity: 1; transform: translateX(-50%) translateY(0); }
  .toast.success { border-color: var(--ok); }
  .toast.error { border-color: var(--bad); }
""", "the styles of the toast")

    # The language can be asked for with ?lang=zh
    hub = replace_once(hub, """  function detectLang() {
    try {
      var saved = localStorage.getItem(LANG_KEY);
      if (saved && I18N[saved]) return saved;
    } catch (e) { /* ignore */ }
""", """  function detectLang() {
    try {
      var asked = new URLSearchParams(location.search).get('lang');
      if (asked && I18N[asked]) return asked;
    } catch (e) { /* ignore */ }
    try {
      var saved = localStorage.getItem(LANG_KEY);
      if (saved && I18N[saved]) return saved;
    } catch (e) { /* ignore */ }
""", "detectLang of the hub")

    HUB.write_text(hub, encoding="utf-8")
    print("merged: hub/index.html is now", len(hub), "bytes")


if __name__ == "__main__":
    main()
