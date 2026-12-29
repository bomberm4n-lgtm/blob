// Resets a forgotten password. Runs only on the server PC (Reset Password.bat); works with the server open.
// Prints a temporary password, logs that account out everywhere and keeps everything else as it is.
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const db = new DatabaseSync(path.join(root, 'data', 'blob.db'));
db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');

const users = db.prepare('SELECT id, username FROM users ORDER BY id').all();
console.log('\nBlob accounts:\n' + users.map((u) => '  - ' + u.username).join('\n') + '\n');

const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
const name = (await rl.question('Username to reset (empty = cancel): ')).trim();
rl.close();

const user = name && users.find((u) => u.username.toLowerCase() === name.toLowerCase());
if (!user) {
  console.log(name ? `\nNo account called "${name}". Nothing changed.` : '\nCancelled. Nothing changed.');
} else {
  // No look-alike characters (0/o, 1/l/i), so it is easy to read out loud.
  const chars = 'abcdefghjkmnpqrstuvwxyz23456789';
  const temp = Array.from({ length: 10 }, () => chars[crypto.randomInt(chars.length)]).join('');
  const salt = crypto.randomBytes(16).toString('hex'); // same format as hashPass in index.js
  const hash = salt + ':' + crypto.scryptSync(temp, salt, 64).toString('hex');
  db.exec('BEGIN IMMEDIATE');
  db.prepare('UPDATE users SET pass=? WHERE id=?').run(hash, user.id);
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(user.id);
  db.exec('COMMIT');
  console.log(`\nDone! Send this to them:\n\n  Username: ${user.username}\n  Password: ${temp}\n\nThey can change it in Settings > My account.`);
}
db.close();
