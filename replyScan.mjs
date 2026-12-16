// Words a page wrote reach the agent through many replies besides the page text: names from the
// accessibility tree, titles, console lines, dialog messages, extracted rows, the lines a diff
// found, values an expression returned. Until 2026-12-11 only the page text was scanned, so an
// instruction planted in a button's assistive label, an image description, a link or the page's
// title reached the agent unmarked. Every string in a reply is now scanned where it sits, and a
// finding names its place. Pure, so the rules are tested offline.
import { scanPageText } from './extension/lib/pageText.js';

// Tools whose replies carry only the bridge's own state, never words a page wrote. Everything else
// is scanned, so a tool added later is covered until someone decides it need not be.
export const BRIDGE_STATE = new Set([
  'pi_status', 'pi_reload', 'pi_record_start', 'pi_record_stop', 'pi_frame', 'pi_gif',
  'pi_close', 'pi_close_all', 'pi_close_window', 'pi_close_stray', 'pi_reset', 'pi_restore',
  'pi_saved_groups_delete', 'pi_watch', 'pi_unwatch', 'pi_upload', 'pi_download', 'pi_intercept',
  'pi_metrics', 'pi_css', 'pi_screenshot', 'pi_annotate', 'pi_snapshot',
]);

// Fields the bridge writes itself, or keeps apart on purpose, are not page words. Hidden text is
// already listed apart from the page text, and image data is not text at all.
export const OWN_FIELDS = new Set([
  'why', 'fix', 'note', 'provenance', 'warnings', 'warning', 'fileChoosers', 'hidden', 'refused', 'kind', 'state', 'action',
  'mimeType', 'data', 'dataUrl', 'path', 'dir', 'build', 'version', 'session', 'excerpt', 'captcha', 'blockedFrames',
]);

const MAX_FINDINGS = 20;

// Every string of eight characters or more, with the place it sits, such as "matches[2].name".
// Bounded in total size and depth, so a huge JSON body costs a bounded time.
export function pageWords(value, where = '', out = [], budget = { chars: 2_000_000 }, depth = 0) {
  if (budget.chars <= 0 || depth > 40) return out;
  if (typeof value === 'string') {
    if (value.length >= 8) { out.push([where, value]); budget.chars -= value.length; }
    return out;
  }
  if (Array.isArray(value)) {
    value.forEach((v, i) => pageWords(v, where + '[' + i + ']', out, budget, depth + 1));
    return out;
  }
  if (value && typeof value === 'object') {
    // an object that already carries warnings had its text and rows scanned by the extension
    const scanned = Array.isArray(value.warnings) && value.warnings.length > 0;
    for (const [k, v] of Object.entries(value)) {
      if (OWN_FIELDS.has(k) || (scanned && (k === 'text' || k === 'rows'))) continue;
      pageWords(v, where ? where + '.' + k : k, out, budget, depth + 1);
    }
  }
  return out;
}

// The findings for one reply, and how many page strings it carried. A reply from the fast text
// path, which was asked not to scan, is left alone.
export function scanReply(name, payload) {
  if (BRIDGE_STATE.has(name) || !payload || typeof payload !== 'object' || payload.scanned === false) {
    return { warnings: [], words: 0 };
  }
  const words = pageWords(payload);
  const warnings = [];
  for (const [where, text] of words) {
    for (const w of scanPageText(text)) {
      warnings.push({ ...w, where });
      if (warnings.length >= MAX_FINDINGS) return { warnings, words: words.length };
    }
  }
  return { warnings, words: words.length };
}
