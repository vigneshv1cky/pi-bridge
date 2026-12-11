// What a file may be before it can leave the machine: inside an upload root, never a path that
// holds credentials, and judged by the file it reaches.
//
// Until 2026-12-11 the check read only the path it was given, so a link inside an upload root to a
// key, or to any file outside every root, passed for where it sat. A path is now followed to the
// file it reaches, that file is held to the same rules, and the server hands the browser the path
// it checked, so the link cannot be pointed elsewhere between the check and the upload. A root is
// compared by its real path too: on macOS the temporary folder is itself reached through a link.
// A hard link is not a path to anything else and cannot be told apart this way.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const SECRET_PATH = [/(^|\/)\.ssh(\/|$)/, /(^|\/)\.aws(\/|$)/, /(^|\/)\.gnupg(\/|$)/, /(^|\/)\.config(\/|$)/,
  /(^|\/)\.netrc$/, /(^|\/)\.env(rc)?(\.[^/]*)?$/i, /(^|\/)id_[a-z0-9_]+$/i, /\.(pem|key|p12|pfx)$/i];

export function uploadRoots(extra = process.env.PI_BRIDGE_UPLOAD_ROOTS) {
  return [os.tmpdir(), path.join(os.homedir(), '.pi-bridge', 'uploads')]
    .concat(String(extra || '').split(':').filter(Boolean))
    .map((p) => path.resolve(p));
}

const realPath = (p) => { try { return fs.realpathSync(p); } catch { return null; } };
const under = (file, roots) => roots.some((root) => file === root || file.startsWith(root + path.sep));

// { refusal } for the first file that may not leave, or { files } with every file's real path
export function uploadCheck(files, { roots = uploadRoots(), home = os.homedir() } = {}) {
  const realRoots = roots.map((root) => realPath(root) || root);
  const out = [];
  for (const raw of files) {
    const abs = path.resolve(String(raw).replace(/^~(?=\/|$)/, home));
    if (SECRET_PATH.some((re) => re.test(abs))) return { refusal: { refused: 'upload', file: abs, why: 'that path holds credentials' } };
    // a link with nothing at its end is no file either
    const target = fs.existsSync(abs) ? realPath(abs) : null;
    if (!target) return { refusal: { refused: 'upload', file: abs, why: 'no such file' } };
    if (SECRET_PATH.some((re) => re.test(target))) {
      return { refusal: { refused: 'upload', file: abs, target, why: 'that path leads to credentials' } };
    }
    if (!under(target, realRoots)) {
      return { refusal: { refused: 'upload', file: abs, ...(target !== abs ? { target } : {}), why: 'outside the upload roots', roots } };
    }
    out.push(target);
  }
  return { files: out };
}
