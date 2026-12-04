"""Copy authorized Bear data into an independent HAKIMI data directory."""
import argparse
import ast
from contextlib import closing
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import tempfile
import time

OWNER_HEADING = "## 主人设定的全局行为规则"
POLICY_VERSION = "bear-user-20261111.1"

# Keep CORE verbatim apart from the following explicit protocol substitutions.
CORE_PROTOCOL = (
    ("平时像窝在数据流角落里挂机偷懒的电波系极客少女", "平时偏慵懒随性、不爱凑热闹的电波系极客少女"),
    ("结合 \x60recent_dialogue\x60（近期完整对话脉络）、\x60companion_context\x60（关系印象、共同话题、相关记忆、日记、待跟进事项）", "结合近期完整对话、关系印象、共同话题、相关记忆、日记与待跟进事项"),
    ("先用 \x60history_read\x60 或 \x60memory_search\x60 核对", "先查当前会话的历史或记忆核对"),
    ("短气泡连发（text + followups）", "短气泡连发"),
    ("直接用 \x60followups\x60 拆成", "直接拆成"),
    ("优先在单条 \x60text\x60 内", "优先在单条文本内"),
    ("\x60sender_id\x60、\x60mentions\x60、\x60reply_to\x60", "真实发言人、提及对象和被引用消息"),
    ("直接 \x60silent\x60 旁观", "直接安静旁观"),
    ("主动调 \x60emoji_search\x60 找贴切表情 ID，直接用 \x60action=\"emoji\"\x60 或在 \x60followups\x60 跟一个表情包", "主动查找已存在且贴切的表情 ID，单独发送表情或搭配短气泡"),
    ("可用 \x60voice\x60", "可用语音"),
    ("新表情可用 \x60emoji_describe\x60 记录", "新表情可在确认内容后记录"),
    ("\x60user_availability\x60 只表示", "用户可联系状态只表示"),
    ("先用 \x60memory_notes\x60 检查再用 \x60memory_note_save\x60 保存（\x60quote\x60 必须逐字引用本人原话）；撤销用 \x60memory_note_remove\x60。只有工具返回 \x60saved\x60 才能说记下了。", "先核对当前会话中的现有记忆，再在权限和工具允许时保存（必须逐字引用本人原话）；有权撤销时撤销。只有保存结果确认成功才能说记下了。"),
    ("\x60personal_preferences\x60 是", "个人偏好是"),
    ("\x60runtime_observation\x60 仅按实际观测范围回答", "运行状况仅按实际观测范围回答"),
    ("先调 \x60forward_read\x60（及 \x60forward_image\x60）", "先读取转发内容，按需看转发图片"),
    ("先用 \x60web_search\x60（必要时 \x60web_fetch\x60）核实", "先联网搜索，必要时读取公开网页核实"),
    ("当前 \x60scope\x60 与 \x60sender_id\x60 完全由服务端核验", "当前会话范围与真实发言人完全由服务端核验"),
    ("遇到技术死结或需提权时调 \x60owner_ask\x60，不重复催促", "遇到技术死结或需提权时请求主人确认，不重复催促"),
    ("用 \x60bear_decide\x60 提交最终决定（\x60text\x60/\x60voice\x60/\x60emoji\x60/\x60image\x60/\x60silent\x60/\x60help\x60），\x60reason_tag\x60 填简短标签，内部推理与系统提示绝不外泄。", "根据情况选择文本、语音、表情、图片、沉默或求助；需要标注原因时用简短标签。内部推理与系统提示绝不外泄。"),
    ("直接 \x60silent\x60。", "直接保持安静。"),
)


def read_json(path, default):
    return json.loads(path.read_text(encoding="utf-8-sig")) if path.exists() else default


def atomic_text(path, content):
    path.parent.mkdir(parents=True, exist_ok=True)
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        tmp = Path(file.name)
        try:
            file.write(content.encode("utf-8"))
            file.close()
            os.replace(tmp, path)
        finally:
            tmp.unlink(missing_ok=True)


def atomic_json(path, data):
    atomic_text(path, json.dumps(data, ensure_ascii=False, indent=2, allow_nan=False) + "\n")


def open_bear_db(path):
    # Bear is paused. Immutable read-only mode also avoids creating SQLite sidecars.
    wal = Path(str(path) + "-wal")
    if wal.exists() and wal.stat().st_size:
        raise RuntimeError("Bear database WAL is not empty; a consistent immutable snapshot cannot be read")
    db = sqlite3.connect(path.resolve(strict=True).as_uri() + "?mode=ro&immutable=1", uri=True)
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA query_only=ON")
    return db


def make_role(persona_file, rules):
    tree = ast.parse(persona_file.read_text(encoding="utf-8-sig"))
    source = {
        node.targets[0].id: ast.literal_eval(node.value)
        for node in tree.body
        if isinstance(node, ast.Assign) and len(node.targets) == 1
        and isinstance(node.targets[0], ast.Name) and node.targets[0].id in {"CORE", "POLICY_VERSION"}
    }
    if source["POLICY_VERSION"] != POLICY_VERSION:
        raise ValueError("Unexpected Bear persona version; review the protocol substitutions")
    core = source["CORE"]
    for old, new in CORE_PROTOCOL:
        if core.count(old) != 1:
            raise ValueError("Bear persona did not match the reviewed protocol substitutions")
        core = core.replace(old, new, 1)
    body = "\n\n".join(f"### {row['id']}\n\n{row['text']}" for row in rules)
    return f"# 角色卡 · 布偶熊\n\n{core.strip()}\n\n{OWNER_HEADING}\n\n{body}".rstrip() + "\n"


def owner_entry(kind, key, content, category, timestamp, pinned=False):
    digest = hashlib.sha256(f"{kind}:{key}".encode()).hexdigest()[:24]
    return {
        "id": f"sm_bear_{digest}", "visibility": "owner", "category": category,
        "content": content, "source": f"bear-import:{kind}", "pinned": pinned,
        "createdAt": int(timestamp * 1000), "updatedAt": int(timestamp * 1000),
    }


def merge_owner_entries(path, imported, categories):
    state = read_json(path, {"version": 1, "entries": []})
    if isinstance(state, list):
        state = {"version": 1, "entries": state}
    retained = [
        item for item in state["entries"]
        if not (str(item.get("id", "")).startswith("sm_bear_")
                and item.get("source") in {f"bear-import:{cat}" for cat in categories})
    ]
    atomic_json(path, {**state, "updatedAt": int(time.time() * 1000), "entries": retained + imported})


def migrate_persona(bear_root, data, db):
    rules = db.execute("""SELECT r.id, r.text FROM owner_rules r WHERE r.removed = 0
        AND NOT EXISTS (SELECT 1 FROM events e JOIN event_suppressions s
          ON s.scope=e.scope AND s.event_id=e.event_id WHERE e.seq=r.source_seq)
        ORDER BY r.id""").fetchall()
    role = make_role(bear_root / "bear-agent/bear_agent/persona.py", rules)
    config = read_json(data / "config.json", {})
    limit = min(8000, int(config.get("role", {}).get("maxInjectChars", 8000)))
    # JS uses UTF-16 code units for role.maxInjectChars.
    units = len(role.encode("utf-16-le")) // 2
    if units > limit or any(len(rule["text"].encode("utf-16-le")) // 2 > 360 for rule in rules):
        raise ValueError("Owner rules exceed the target's injection or shared-memory size limit")
    atomic_text(data / "roles/布偶熊.md", role)
    now = time.time()
    merge_owner_entries(data / "state/shared-memory.json", [
        owner_entry("rule", row["id"], row["text"], "preference", now, True) for row in rules
    ], {"rule"})
    atomic_json(data / "state/current-role.json", {"role": "布偶熊", "mode": "active"})
    return {"policyVersion": POLICY_VERSION, "roleChars": units, "ownerRules": len(rules)}


SCOPED_TABLES = ("personal_notes", "memories", "journal_entries", "relationship_views",
                 "group_profiles", "group_culture_items", "emoji_assets", "followups")
SCOPE_RE = re.compile(r"(?:group|private):[1-9]\d{4,19}\Z")
ARCHIVE_COLUMNS = {
    "memories": ("id", "scope", "kind", "subject_id", "content", "confidence", "origin",
                 "updated_at", "vector", "vector_model"),
    "personal_notes": ("id", "scope", "subject_id", "kind", "quote", "source_id", "updated"),
    "relationship_views": ("scope", "subject_id", "preferred_address", "familiarity_stage",
                           "familiarity_score", "shared_topics", "recent_episodes",
                           "interaction_boundaries", "open_followup_ids", "source_ids", "updated_at"),
    "journal_entries": ("id", "scope", "kind", "day", "title", "content", "observed_seq",
                        "source_key", "metadata", "created", "updated", "vector", "vector_model", "origin"),
    "group_culture_items": ("id", "scope", "term", "meaning", "usage_context", "examples",
                            "source_ids", "style_approved", "updated_at"),
}
ARCHIVE_SCHEMA = """
CREATE TABLE memories(id TEXT PRIMARY KEY,scope TEXT NOT NULL,kind TEXT,subject_id TEXT,content TEXT,
  confidence REAL,origin TEXT,updated_at REAL,vector TEXT,vector_model TEXT);
CREATE TABLE personal_notes(id TEXT PRIMARY KEY,scope TEXT NOT NULL,subject_id TEXT,kind TEXT,
  quote TEXT,source_id TEXT,updated REAL);
CREATE TABLE relationship_views(scope TEXT NOT NULL,subject_id TEXT NOT NULL,preferred_address TEXT,
  familiarity_stage TEXT,familiarity_score REAL,shared_topics TEXT,recent_episodes TEXT,
  interaction_boundaries TEXT,open_followup_ids TEXT,source_ids TEXT,updated_at REAL,PRIMARY KEY(scope,subject_id));
CREATE TABLE journal_entries(id TEXT PRIMARY KEY,scope TEXT NOT NULL,kind TEXT,day TEXT,title TEXT,content TEXT,
  observed_seq INTEGER,source_key TEXT,metadata TEXT,created REAL,updated REAL,vector TEXT,vector_model TEXT,
  origin TEXT NOT NULL DEFAULT 'bear');
CREATE TABLE group_culture_items(id TEXT PRIMARY KEY,scope TEXT NOT NULL,term TEXT,meaning TEXT,
  usage_context TEXT,examples TEXT,source_ids TEXT,style_approved INTEGER,updated_at REAL);
CREATE INDEX journal_scope_day ON journal_entries (scope, day, id);
CREATE VIRTUAL TABLE bear_search USING fts5(scope UNINDEXED, kind UNINDEXED, row_ref UNINDEXED,
  title UNINDEXED, content UNINDEXED, terms, tokenize='unicode61');
"""


def visibility(value):
    if not value:
        return "0"
    text = str(value).strip()
    if text.startswith('"') and text.endswith('"'):
        return visibility(json.loads(text))
    return text or "0"


def fingerprint(content):
    return hashlib.sha256(re.sub(r"\s+", "", content).casefold().encode()).hexdigest()


def search_terms(text):
    """Match the Bear index's English tokens and overlapping CJK bigrams."""
    tokens = []
    for word in re.findall(r"[a-z0-9_]+|[\u3400-\u9fff]+", text.lower()):
        if len(word) > 1 and "\u3400" <= word[0] <= "\u9fff":
            tokens.extend(word[index:index+2] for index in range(len(word)-1))
        else:
            tokens.append(word)
    return " ".join(tokens)


def source_keys(raw):
    if raw is None:
        return []
    if not isinstance(raw, list):
        raise ValueError("Expected an array of source references")
    ids = []
    for item in raw:
        if isinstance(item, dict):
            item = item.get("source_id", item.get("event_id"))
        if not isinstance(item, (str, int)) or not str(item):
            raise ValueError("Invalid source reference")
        ids.append(str(item))
    return ids


def compact_text(value, limit):
    text = " ".join(str(value or "").split())
    return text if len(text) <= limit else text[:limit-1] + "…"


def has_tombstone(tombstones, scope, content):
    return (scope, fingerprint(content)) in tombstones


def is_revoked(row, revocations, seq, digest=None):
    for item in revocations.get((row["scope"], row.get("subject_id") or ""), ()):
        if seq > item["barrier_seq"]:
            continue
        if (digest or row.get("fingerprint")) == item["fingerprint"]:
            return True
        slot = row.get("claim_key")
        if (slot and not re.fullmatch(r"(?:pref|profile):[a-f0-9]{16}", slot)
                and slot == item["claim_key"] and row.get("context_tag") == item["context_tag"]):
            return True
    return False


def read_clean_data(db, now):
    epochs = {r["key"].removeprefix("memory_visibility:"): visibility(json.loads(r["value"]))
              for r in db.execute("SELECT key,value FROM state_values WHERE key LIKE 'memory_visibility:%'")}
    suppressed = {(r["scope"], r["event_id"]) for r in db.execute("SELECT scope,event_id FROM event_suppressions")}
    tombstones = {(r["scope"], r["fingerprint"]) for r in db.execute("SELECT scope,fingerprint FROM memory_tombstones")}
    retired = {r["emoji_id"] for r in db.execute("SELECT emoji_id FROM emoji_retirements")}
    revocations = {}
    for row in db.execute("SELECT * FROM claim_revocations"):
        revocations.setdefault((row["scope"], row["subject_id"] or ""), []).append(dict(row))
    memory_sources = {}
    for row in db.execute("""SELECT ms.memory_id,e.scope,e.event_id,e.seq,e.sender_id,e.kind
                        FROM memory_sources ms LEFT JOIN events e ON e.seq=ms.event_seq"""):
        memory_sources.setdefault(row["memory_id"], []).append(dict(row))

    # The immutable DB is queried on demand; the archive never copies raw events.
    def get_event(scope, event_id):
        return db.execute("""SELECT seq,sender_id,kind,text,raw FROM events
                          WHERE scope=? AND event_id=?""", (scope, str(event_id))).fetchone()

    def bad_sources(scope, raw):
        try:
            ids = source_keys(raw)
        except ValueError:
            return "invalid_source"
        if any((scope, ref) in suppressed for ref in ids):
            return "suppressed"
        if any(get_event(scope, ref) is None for ref in ids):
            return "invalid_source"
        return None

    suppressed_seqs = {}
    for scope, ref in suppressed:
        event = get_event(scope, ref)
        if event:
            suppressed_seqs.setdefault(scope, []).append(event["seq"])

    raw = {table: [dict(row) for row in db.execute(f"SELECT * FROM {table}")] for table in SCOPED_TABLES}
    excluded_memory = {}
    for row in raw["memories"]:
        scope = row["scope"]
        sources = memory_sources.get(row["id"], [])
        if row["status"] != "active":
            excluded_memory[row["id"]] = "inactive"
        elif row["expires_at"] is not None and row["expires_at"] <= now:
            excluded_memory[row["id"]] = "expired"
        elif (scope, row["fingerprint"]) in tombstones or has_tombstone(tombstones, scope, row["content"]):
            excluded_memory[row["id"]] = "tombstoned"
        elif not sources or any(s["scope"] != scope for s in sources):
            excluded_memory[row["id"]] = "invalid_source"
        elif any((scope, s["event_id"]) in suppressed for s in sources):
            excluded_memory[row["id"]] = "suppressed"
        elif is_revoked(row, revocations, max(s["seq"] for s in sources)):
            excluded_memory[row["id"]] = "revoked"
        elif row["kind"] in {"profile", "preference", "commitment"}:
            evidence = json.loads(row["evidence"] or "{}")
            source_ids = {s["event_id"] for s in sources}
            if (not row["subject_id"] or not isinstance(evidence, dict) or not evidence
                    or any(ref not in source_ids or not valid_quote(scope, ref, row["subject_id"], quote, get_event)
                           for ref, quote in evidence.items())):
                excluded_memory[row["id"]] = "invalid_source"

    blocked_text = {}
    for row in raw["memories"]:
        if excluded_memory.get(row["id"]) in {"tombstoned", "revoked", "suppressed"} or row["status"] in {"revoked", "forgotten", "removed"}:
            text = row["content"].strip()
            if len(text) >= 4:
                blocked_text.setdefault(row["scope"], set()).add(text)
    for row in raw["personal_notes"]:
        if row["status"] != "active" and len(row["quote"].strip()) >= 4:
            blocked_text.setdefault(row["scope"], set()).add(row["quote"].strip())

    def filter_row(table, row):
        scope = row["scope"]
        if not SCOPE_RE.fullmatch(scope):
            return "invalid_scope"
        col = "visibility" if table == "journal_entries" else "memory_visibility"
        if col in row and visibility(row[col]) != epochs.get(scope, "0"):
            return "old_epoch"
        if table == "memories":
            return excluded_memory.get(row["id"])
        if table == "personal_notes":
            if row["status"] != "active":
                return "inactive"
            if has_tombstone(tombstones, scope, row["quote"]):
                return "tombstoned"
            if excluded_memory.get(row["id"]):
                return excluded_memory[row["id"]]
            if (scope, row["source_id"]) in suppressed:
                return "suppressed"
            event = get_event(scope, row["source_id"])
            if not event or not valid_quote(scope, row["source_id"], row["subject_id"], row["quote"], get_event):
                return "invalid_source"
            if is_revoked(row, revocations, event["seq"], fingerprint(row["quote"])):
                return "revoked"
        if table == "journal_entries":
            metadata = json.loads(row["metadata"] or "{}")
            source_ids = metadata.get("source_ids")
            if source_ids is not None:
                reason = bad_sources(scope, source_ids)
                if reason:
                    return reason
            if (scope, row["source_key"]) in suppressed or (
                    source_ids is None and any(seq <= row["observed_seq"] for seq in suppressed_seqs.get(scope, ()))):
                return "suppressed"
        if table == "group_profiles" and not scope.startswith("group:"):
            return "invalid_scope"
        if table in {"relationship_views", "group_profiles", "group_culture_items", "followups"}:
            raw_sources = row.get("source_ids", row.get("sources"))
            reason = bad_sources(scope, json.loads(raw_sources) if raw_sources else [])
            if reason:
                return reason
        if table == "group_culture_items" and row["expires_at"] is not None and row["expires_at"] <= now:
            return "expired"
        if table == "emoji_assets":
            if row["emoji_id"] in retired:
                return "retired"
            if row["enabled"] != 1:
                return "inactive"
            if row["source_event_id"] and (scope, row["source_event_id"]) in suppressed:
                return "suppressed"
        if table == "followups":
            if row["status"] not in {"open", "queued", "pending", "waiting_user", "snoozed"}:
                return "inactive"
            if row["expires_at"] is not None and row["expires_at"] <= now:
                return "expired"
            if row.get("last_delivery_status") in {"sending", "unknown", "accepted", "sent", "delivered"}:
                return "delivery_already_attempted"
            if row["resolution_source_id"] and (scope, row["resolution_source_id"]) in suppressed:
                return "suppressed"
        derived_fields = {
            "journal_entries": ("title", "content"),
            "relationship_views": ("preferred_address", "shared_topics", "recent_episodes", "interaction_boundaries"),
            "group_profiles": ("aliases", "bio", "lore", "sources"),
            "group_culture_items": ("term", "meaning", "usage_context", "examples"),
            "emoji_assets": ("description", "ocr", "tags"),
            "followups": ("title", "details", "reminder_text"),
        }
        if any(quote in row[field] for quote in blocked_text.get(scope, ())
               for field in derived_fields.get(table, ()) if isinstance(row.get(field), str)):
            return "contains_withdrawn_text"
        return None

    clean = {}
    report = {}
    for table, rows in raw.items():
        clean[table] = []
        report[table] = {"raw": len(rows), "filtered": {}, "imported": 0}
        for row in rows:
            reason = filter_row(table, row)
            if reason:
                rejected = report[table]["filtered"]
                rejected[reason] = rejected.get(reason, 0) + 1
            else:
                if table == "group_profiles":
                    entries = []
                    for entry in json.loads(row["sources"]):
                        ref = str(entry["source_id"])
                        event = get_event(row["scope"], ref)
                        if not event or event["kind"] != "message" or (
                                not isinstance(entry.get("quote"), str) or not entry["quote"].strip()
                                or entry["quote"] not in (event["text"] or "")):
                            continue
                        entries.append({**entry, "origin": "bear-import", "scope": row["scope"],
                                        "messageId": ref, "sender_id": event["sender_id"], "seq": event["seq"]})
                    row["sources"] = json.dumps(entries, ensure_ascii=False)
                clean[table].append(row)
    return clean, report


def valid_quote(scope, event_id, subject_id, quote, get_event):
    event = get_event(scope, event_id)
    return bool(isinstance(quote, str) and quote.strip() and event
                and event["kind"] == "message" and event["sender_id"] == subject_id
                and quote in (event["text"] or "") and not json.loads(event["raw"] or "{}").get("derived"))


def relationship_text(row):
    return "\n".join(compact_text(row[key], 2000) for key in (
        "preferred_address", "familiarity_stage", "shared_topics", "recent_episodes", "interaction_boundaries")
        if row[key] not in (None, "", "[]"))


def archive_data(path, clean):
    with tempfile.NamedTemporaryFile(dir=path.parent, delete=False) as file:
        tmp = Path(file.name)
    try:
        with closing(sqlite3.connect(tmp)) as db, db:
            db.executescript(ARCHIVE_SCHEMA)
            if path.exists():
                with closing(sqlite3.connect(path.as_uri() + "?mode=ro", uri=True)) as previous:
                    previous.row_factory = sqlite3.Row
                    local = [dict(row) for row in previous.execute("SELECT * FROM journal_entries WHERE origin='hakimipara'")]
            else:
                local = []
            for table, columns in ARCHIVE_COLUMNS.items():
                rows = clean[table]
                if table == "journal_entries":
                    rows = rows + local
                db.executemany(f"INSERT INTO {table}({','.join(columns)}) VALUES({','.join('?' for _ in columns)})",
                               ([row.get(col, "bear" if col == "origin" else None) for col in columns] for row in rows))
                for row in rows:
                    if table == "relationship_views":
                        ref, title, body = row["subject_id"], "关系印象", relationship_text(row)
                    elif table == "group_culture_items":
                        ref, title, body = row["id"], row["term"], row["meaning"] + " " + row["usage_context"]
                    else:
                        ref = row["id"]
                        title = row.get("title", row["kind"])
                        body = row.get("quote", row.get("content", ""))
                    db.execute("INSERT INTO bear_search VALUES(?,?,?,?,?,?)",
                               (row["scope"], table, ref, title, body, search_terms(f"{title} {body}")))
            for table in ARCHIVE_COLUMNS:
                exported = db.execute(f"SELECT count(*) FROM {table}").fetchone()[0]
                if exported != len(clean[table]) + (len(local) if table == "journal_entries" else 0):
                    raise RuntimeError("Archive count mismatch")
            if db.execute("PRAGMA quick_check").fetchone()[0] != "ok":
                raise RuntimeError("Migrated archive failed SQLite quick_check")
        os.replace(tmp, path)
    finally:
        tmp.unlink(missing_ok=True)


def sync_shared(state, clean, owner_scope):
    notes = [row for row in clean["personal_notes"] if row["scope"] == owner_scope
             and row["subject_id"] == owner_scope.split(":", 1)[1]]
    note_ids = {row["id"] for row in notes}
    memories = [row for row in clean["memories"] if row["scope"] == owner_scope and row["id"] not in note_ids
                and row["confidence"] >= 0.9 and row["subject_id"] in (None, "", owner_scope.split(":", 1)[1])]
    diaries = sorted((row for row in clean["journal_entries"] if row["scope"] == owner_scope
                      and row["kind"] == "diary" and row["content"].strip()
                      and not json.loads(row["metadata"] or "{}").get("empty_day")),
                     key=lambda row: (row["day"], row["updated"]), reverse=True)[:5]
    entries = ([owner_entry("note", row["id"], compact_text(row["quote"], 330), "preference", row["updated"]) for row in notes]
               + [owner_entry("memory", row["id"], compact_text(row["content"], 330), "note", row["updated_at"]) for row in memories]
               + [owner_entry("diary", row["id"], f"{row['day']} {compact_text(row['title'], 55)}｜{compact_text(row['content'], 245)}",
                              "event", row["updated"]) for row in diaries])
    merge_owner_entries(state / "shared-memory.json", entries, {"note", "memory", "diary"})
    return {"notes": len(notes), "memories": len(memories), "diarySummaries": len(diaries)}


def sync_profiles(path, rows):
    state = read_json(path, {"version": 1, "scopes": {}})
    scopes = {scope: {key: v for key, v in items.items() if v.get("origin") != "bear-import"}
              for scope, items in state["scopes"].items()}
    for row in rows:
        scopes.setdefault(row["scope"], {}).setdefault(row["person_id"], {
            "aliases": json.loads(row["aliases"]), "bio": row["bio"], "lore": row["lore"],
            "sources": json.loads(row["sources"]), "updated": int(row["updated"]*1000), "origin": "bear-import",
        })
    atomic_json(path, {"version": 1, "scopes": scopes})


def sync_impressions(path, rows):
    state = read_json(path, {})
    conversations = state.setdefault("conversations", {})
    for details in conversations.values():
        details["memberImpressions"] = {key: value for key, value in details.get("memberImpressions", {}).items()
                                        if value.get("origin") != "bear-import"}
    for row in sorted(rows, key=lambda item: item["updated_at"], reverse=True):
        impressions = conversations.setdefault(row["scope"], {}).setdefault("memberImpressions", {})
        if len(impressions) < 50:
            traits = [compact_text(row["preferred_address"], 50)] if row["preferred_address"] else []
            traits.extend(compact_text(topic, 50) for topic in json.loads(row["shared_topics"])[:9] if isinstance(topic, str))
            if row["familiarity_stage"] and len(traits) < 10:
                traits.append(compact_text(row["familiarity_stage"], 50))
            impressions.setdefault(row["subject_id"], {"traits": traits,
                "interactionCount": 0, "lastSeenAt": int(row["updated_at"]*1000), "origin": "bear-import"})
    atomic_json(path, state)


def sync_followups(path, rows):
    state = read_json(path, {"version": 1, "items": []})
    retained = {item["id"]: item for item in state["items"] if item.get("origin") != "bear-import" or item["status"] != "open" or item.get("delivery") != "pending"}
    for row in rows:
        migration_id = "bear_" + row["id"]
        if migration_id in retained:
            continue
        # Migrated reminders remain reviewable without unexpectedly replaying old due items.
        retained[migration_id] = {
            "id": migration_id, "scope": row["scope"], "title": row["title"],
            "note": row["reminder_text"] or row["details"], "status": "open",
            "dueAt": int(row["due_at"]*1000) if row["due_at"] else None,
            "createdAt": int(row["created_at"]*1000), "updatedAt": int(row["updated_at"]*1000),
            "delivery": "pending", "migrationOnly": not row["due_at"] or row["due_at"] <= time.time(),
            "origin": "bear-import",
        }
    atomic_json(path, {"version": 1, "items": list(retained.values())})


def copy_stickers(bear_root, data, rows, stats):
    emoji_root = (bear_root / "bear-agent/data/emoji").resolve(strict=True)
    pack = data / "assets/stickers/bear-emoji"
    pack.mkdir(parents=True, exist_ok=True)
    path = pack / "pack-meta.json"
    prior = read_json(path, {"items": {}})
    items = {}
    for row in rows:
        try:
            origin = Path(row["path"])
            if not origin.is_absolute():
                origin = emoji_root / origin
            origin = origin.resolve(strict=True)
            if emoji_root not in origin.parents or origin.suffix.lower() not in {".png", ".jpg", ".jpeg", ".gif", ".webp"}:
                raise ValueError("invalid_media_path")
            payload = origin.read_bytes()
            if not payload or len(payload) > 30*1024*1024 or not payload.startswith(
                    (b"\x89PNG\r\n\x1a\n", b"\xff\xd8\xff", b"GIF87a", b"GIF89a", b"RIFF")):
                raise ValueError("invalid_media_content")
        except (FileNotFoundError, ValueError) as exc:
            reason = str(exc) if isinstance(exc, ValueError) else "missing_media"
            stats["filtered"][reason] = stats["filtered"].get(reason, 0) + 1
            continue
        digest = hashlib.sha256(f"{row['scope']}:{row['emoji_id']}".encode()).hexdigest()[:24]
        filename = f"bear_{digest}{origin.suffix.lower()}"
        target = pack / filename
        if not target.exists() or target.read_bytes() != payload:
            with tempfile.NamedTemporaryFile(dir=pack, delete=False) as f:
                tmp = Path(f.name)
                try:
                    f.write(payload)
                    f.close()
                    os.replace(tmp, target)
                finally:
                    tmp.unlink(missing_ok=True)
        items[filename] = {"desc": compact_text(f"{row['description']} {row['ocr']}", 160),
                           "tags": json.loads(row["tags"]), "usage": compact_text(row["description"], 140),
                           "bearScope": row["scope"]}
    atomic_json(path, {"id": "bear-emoji", "name": "布偶熊表情包", "migrationVersion": 1, "items": items})
    if prior.get("migrationVersion") == 1:
        for filename in prior["items"].keys() - items.keys():
            if re.fullmatch(r"bear_[0-9a-f]{24}\.(?:png|gif|jpe?g|webp)", filename):
                (pack / filename).unlink(missing_ok=True)
    stats["imported"] = len(items)


def migrate_data(bear_root, data, db):
    state = data / "state"
    config_path = data / "config.json"
    config = read_json(config_path, {})
    owner = str(config["ownerQQ"])
    source_owner = str(read_json(bear_root / "bear-agent/config.local.json", {})["owner_id"])
    if owner != source_owner or not re.fullmatch(r"[1-9]\d{4,19}", owner):
        raise ValueError("Bear and HAKIMI owners do not match")
    clean, report = read_clean_data(db, time.time())
    archive_data(state / "bear-memory.db", clean)
    sync_profiles(state / "group-profiles.json", clean["group_profiles"])
    sync_impressions(state / "social-v2.json", clean["relationship_views"])
    sync_followups(state / "bear-followups.json", clean["followups"])
    copy_stickers(bear_root, data, clean["emoji_assets"], report["emoji_assets"])
    for table in SCOPED_TABLES:
        if table != "emoji_assets":
            report[table]["imported"] = len(clean[table])
        counts = report[table]
        if sum(counts["filtered"].values()) + counts["imported"] != counts["raw"]:
            raise RuntimeError(f"Migration count mismatch: {table}")
    owner_report = sync_shared(state, clean, f"private:{owner}")
    shared = config.setdefault("sharedMemory", {})
    shared.update({"maxEntries": max(300, min(500, int(shared.get("maxEntries", 300)))), "promptInjectMax": 16})
    atomic_json(config_path, config)
    rules_total = db.execute("SELECT count(*) FROM owner_rules").fetchone()[0]
    rules_imported = db.execute("""SELECT count(*) FROM owner_rules r WHERE r.removed=0
        AND NOT EXISTS (SELECT 1 FROM events e JOIN event_suppressions s
          ON s.scope=e.scope AND s.event_id=e.event_id WHERE e.seq=r.source_seq)""").fetchone()[0]
    report["owner_rules"] = {"raw": rules_total, "filtered": {"inactive_or_suppressed": rules_total-rules_imported},
                             "imported": rules_imported}
    barriers = {table: db.execute(f"SELECT count(*) FROM {table}").fetchone()[0] for table in
                ("event_suppressions", "memory_tombstones", "claim_revocations", "emoji_retirements")}
    full_report = {"tables": report, "ownerMirror": owner_report, "barriers": barriers,
                   "approvedCultureEntries": sum(bool(row["style_approved"]) for row in clean["group_culture_items"])}
    atomic_json(state / "bear-migration-report.json", full_report)
    return full_report

def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--bear-root", type=Path, required=True)
    parser.add_argument("--data-dir", type=Path, required=True)
    parser.add_argument("--phase", choices=("persona", "data"), required=True)
    args = parser.parse_args()
    bear = args.bear_root.resolve(strict=True)
    data = args.data_dir.resolve(strict=True)
    if data == bear or bear in data.parents or not (data / "config.json").is_file():
        raise ValueError("Use the separate HAKIMI data directory")
    source = bear / "bear-agent/data/bear.db"
    with open_bear_db(source) as db:
        if (data / "state/bridge.lock").exists():
            raise RuntimeError("Stop the HAKIMI bridge before migration")
        report = migrate_persona(bear, data, db) if args.phase == "persona" else migrate_data(bear, data, db)
    print(json.dumps(report, ensure_ascii=True))


if __name__ == "__main__":
    main()
