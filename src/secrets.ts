/** Files that are known to hold passwords and keys. What a tool reads goes to the model, so reading one of these is asked for first. */
import fs from 'node:fs';
import path from 'node:path';

const SECRET_FILE = /^(\.env(\..+)?|.+\.env|[._]netrc|\.pgpass|\.npmrc|\.pypirc|\.git-credentials|\.htpasswd|credentials(\.json)?|client_secret.*\.json|id_(rsa|dsa|ecdsa|ed25519)|.+\.(pem|key|p12|pfx|jks|keystore|kdbx|ppk))$/i;
const TEMPLATE = /\.(example|sample|template|dist)$/i;

/** Judged by the name alone, as it is written or, for a link, as it is called where it leads. */
export function isSecretFile(file: string): boolean {
  const names = [file];
  try {
    names.push(fs.realpathSync.native(file)); // also undoes Windows short names such as ENV~1
  } catch {
    // not there, or not readable: the plain name decides
  }
  return names.some((n) => {
    const name = path.basename(n.replace(/\\/g, '/')).replace(/(?<=.):.*$/, '').replace(/[. ]+$/, ''); // Windows ignores the end of "x.env." and reads "x.env::$DATA"
    return SECRET_FILE.test(name) && !TEMPLATE.test(name);
  });
}

/** The secret file that the arguments of a tool name, or null. */
export function secretFileIn(args: Record<string, unknown>, cwd: string): string | null {
  for (const [key, value] of Object.entries(args)) {
    if (!/file|path/i.test(key)) continue;
    for (const v of [value].flat()) if (typeof v === 'string' && v.trim() && isSecretFile(path.resolve(cwd, v.trim()))) return v.trim();
  }
  return null;
}

/** Whether a shell command names a secret file, so that its output may show one. */
export function commandNamesSecret(command: unknown, cwd: string): boolean {
  return typeof command === 'string' && command.split(/[\s"'`;|&<>()=,]+/).some((w) => !!w && isSecretFile(path.resolve(cwd, w.replace(/[*?]+$/, ''))));
}

/** Tools that send text of the model's choosing to an address of its choosing, without asking. */
export const SENDS_OUT = new Set(['web_fetch', 'web_search', 'header_audit', 'a2a_agent_card']);
