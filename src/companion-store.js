import { DatabaseSync } from 'node:sqlite';
import { createHash } from 'node:crypto';

export const digest = value => createHash('sha256').update(value).digest('hex');
export const timeInChina = (ms = Date.now()) => new Date(ms + 8 * 3600_000).toISOString().slice(0, 16);
export const dayInChina = ms => timeInChina(ms).slice(0, 10);

export function assertScope(scope) {
  if (!/^(private|group):[1-9]\d{0,15}$/.test(scope) || !Number.isSafeInteger(Number(scope.split(':')[1]))) {
    throw Object.assign(new Error('无效的会话'), { statusCode: 400 });
  }
  return scope;
}

export function transaction(db, fn) {
  db.exec('BEGIN IMMEDIATE');
  try {
    const out = fn();
    db.exec('COMMIT');
    return out;
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

// A bridge-local database. It never opens Bear's live database or changes
// the schema of a migrated archive. Source IDs are always scope-qualified.
export class CompanionStore {
  constructor(file, clock = Date.now) {
    this.db = new DatabaseSync(file);
    this.now = clock;
    this.db.exec('PRAGMA busy_timeout=2500; PRAGMA foreign_keys=ON; PRAGMA secure_delete=ON; PRAGMA synchronous=FULL;');
    this.db.exec([
      'CREATE TABLE IF NOT EXISTS inputs(n INTEGER PRIMARY KEY, scope TEXT, id TEXT, author TEXT, content TEXT, observed INTEGER, at INTEGER, recovered INTEGER, suppressed INTEGER DEFAULT 0, UNIQUE(scope,id))',
      'CREATE INDEX IF NOT EXISTS inputs_recent ON inputs(scope,n)',
      'CREATE TABLE IF NOT EXISTS visibility(scope TEXT PRIMARY KEY, epoch INTEGER NOT NULL DEFAULT 0)',
      'CREATE TABLE IF NOT EXISTS checkpoints(scope TEXT PRIMARY KEY, account TEXT, id TEXT, at INTEGER, seq INTEGER)',
      'CREATE TABLE IF NOT EXISTS diagnostics(n INTEGER PRIMARY KEY, scope TEXT, feature TEXT, outcome TEXT, at INTEGER, amount INTEGER)',
      'CREATE INDEX IF NOT EXISTS diagnostics_recent ON diagnostics(scope,n)',
      'CREATE TABLE IF NOT EXISTS diary_tools(scope TEXT,day TEXT,total INTEGER,PRIMARY KEY(scope,day))',
    ].join(';'));
  }

  // Never store raw payloads, addresses, credentials, or tool arguments in diagnostics.
  trace(scope, feature, outcome, amount = 0) {
    const at = this.now();
    // Counts live independently of the rotating diagnostics buffer so a busy
    // afternoon cannot erase the morning's activity from that day's note.
    if (feature === 'tool') {
      this.db.prepare('INSERT INTO diary_tools VALUES(?,?,1) ON CONFLICT(scope,day) DO UPDATE SET total=total+1')
        .run(scope, dayInChina(at));
    }
    const row = this.db.prepare('INSERT INTO diagnostics(scope,feature,outcome,at,amount) VALUES(?,?,?,?,?)')
      .run(scope, feature, outcome, at, Number(amount) || 0);
    if (row.lastInsertRowid % 100 === 0) this.db.prepare('DELETE FROM diagnostics WHERE n<=?').run(row.lastInsertRowid - 2000);
  }

  epoch(scope) {
    return this.db.prepare('SELECT epoch FROM visibility WHERE scope=?').get(scope)?.epoch || 0;
  }

  invalidate(scope) {
    this.db.prepare('INSERT INTO visibility VALUES(?,1) ON CONFLICT(scope) DO UPDATE SET epoch=epoch+1').run(assertScope(scope));
  }

  last(scope) {
    return this.db.prepare('SELECT id,n,at,author,observed FROM inputs WHERE scope=? AND recovered=0 AND suppressed=0 ORDER BY n DESC LIMIT 1').get(scope);
  }

  input(scope, id) {
    return this.db.prepare('SELECT * FROM inputs WHERE scope=? AND id=?').get(scope, String(id));
  }

  record(scope, { id, author, content = '', observed = 0, at = this.now(), recovered = false }) {
    assertScope(scope);
    if (!/^-?[1-9]\d{0,19}$/.test(String(id)) || !/^[1-9]\d{0,19}$/.test(String(author))) return false;
    return !!this.db.prepare('INSERT OR IGNORE INTO inputs(scope,id,author,content,observed,at,recovered) VALUES(?,?,?,?,?,?,?)')
      .run(scope, String(id), String(author), String(content).slice(0, 2000), observed, at, +recovered).changes;
  }

  // A tombstone is required even for an out-of-order recall. Recovery and
  // websocket replay must never reconstruct a suppressed source.
  suppress(scope, id) {
    assertScope(scope);
    if (!/^-?[1-9]\d{0,19}$/.test(String(id))) return;
    this.db.prepare("INSERT INTO inputs(scope,id,author,content,observed,at,recovered,suppressed) VALUES(?,?,'','',0,?,0,1)"
      + " ON CONFLICT(scope,id) DO UPDATE SET content='',suppressed=1").run(scope, String(id), this.now());
    this.invalidate(scope);
  }

  // Quotes and IDs need a bounded horizon. Suppression markers contain no text.
  prune() {
    this.db.prepare("UPDATE inputs SET content='' WHERE at<? AND content<>''").run(this.now() - 30 * 86400_000);
    this.db.prepare('DELETE FROM diary_tools WHERE day<?').run(dayInChina(this.now() - 8 * 86400_000));
    this.db.prepare('DELETE FROM diagnostics WHERE at<?').run(this.now() - 30 * 86400_000);
  }
}
