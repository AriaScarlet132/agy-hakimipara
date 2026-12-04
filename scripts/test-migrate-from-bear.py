"""Offline fixture for visibility epochs, withdrawn claims, retirements and FTS scopes."""
from contextlib import closing
import importlib.util
import json
from pathlib import Path
import sqlite3
import tempfile
import unittest

source = Path(__file__).with_name("migrate-from-bear.py")
spec = importlib.util.spec_from_file_location("migrate_bear", source)
migrate = importlib.util.module_from_spec(spec)
spec.loader.exec_module(migrate)
browser_spec = importlib.util.spec_from_file_location("browser_worker", source.with_name("web-browser-worker.py"))
browser_worker = importlib.util.module_from_spec(browser_spec)
browser_spec.loader.exec_module(browser_worker)


class MigrationTest(unittest.TestCase):
    def test_make_role_softens_idle_metaphor_without_extra_ban_rule(self):
        bear_persona = Path(__file__).resolve().parents[2] / "buouxiong-qqbot" / "bear-agent" / "bear_agent" / "persona.py"
        if not bear_persona.exists():
            self.skipTest("Sibling buouxiong-qqbot repo not present")
        role = migrate.make_role(bear_persona, [{"id": 1, "text": "测试规则"}])
        self.assertIn("平时偏慵懒随性、不爱凑热闹的电波系极客少女", role)
        self.assertNotIn("挂机", role)
        self.assertIn("不主动播报“正在切采样/调合成器/喝红茶”来硬凹人设", role)

    def test_proxy_accepts_only_loopback_config_and_rejects_private_connect_target(self):
        self.assertEqual(browser_worker.parse_proxy("http://127.0.0.1:8080"), ("127.0.0.1", 8080))
        with self.assertRaises(ValueError):
            browser_worker.parse_proxy("https://example.invalid")
        for address in ("127.0.0.1", "192.168.1.5", "::1"):
            with self.assertRaisesRegex(ValueError, "Nonpublic proxy target"):
                browser_worker.proxy_request(("127.0.0.1", 8080), "https://example.invalid/", address, "GET", {}, 1024)

    def test_only_visible_and_authorized_records_get_indexed(self):
        scope = "private:11111"
        group = "group:22222"
        other = "group:33333"
        person = "11111"
        with closing(sqlite3.connect(":memory:")) as db:
            db.row_factory = sqlite3.Row
            db.executescript("""
                CREATE TABLE state_values(key,value);
                CREATE TABLE memory_tombstones(scope,fingerprint);
                CREATE TABLE claim_revocations(scope,subject_id,claim_key,context_tag,fingerprint,barrier_seq);
                CREATE TABLE event_suppressions(scope,event_id);
                CREATE TABLE emoji_retirements(emoji_id);
                CREATE TABLE events(seq,scope,event_id,sender_id,kind,text,raw);
                CREATE TABLE memory_sources(memory_id,event_seq);
                CREATE TABLE personal_notes(id,scope,subject_id,kind,quote,source_id,status,updated);
                CREATE TABLE memories(id,scope,kind,subject_id,content,fingerprint,status,confidence,
                    expires_at,evidence,claim_key,context_tag,origin,updated_at);
                CREATE TABLE journal_entries(id,scope,kind,day,title,content,visibility,
                    observed_seq,source_key,metadata,created,updated);
                CREATE TABLE relationship_views(scope,subject_id,memory_visibility,source_ids);
                CREATE TABLE group_profiles(scope,person_id,sources);
                CREATE TABLE group_culture_items(scope,memory_visibility,source_ids,expires_at);
                CREATE TABLE emoji_assets(scope,emoji_id,enabled,source_event_id);
                CREATE TABLE followups(scope,memory_visibility);
            """)
            db.execute("INSERT INTO state_values VALUES(?,?)", ("memory_visibility:" + scope, json.dumps(' "3" ')))
            # The normalized current phase is 3 even though the DB value was encoded twice.
            for seq, key, marker, text in [
                (1, scope, "lost", "已撤销偏好"), (2, scope, "gone", "已撤回偏好"),
                (3, scope, "keep", "红茶喜欢"), (4, group, "group-ref", "这一群的红茶"),
                (5, other, "other-ref", "另一群的红茶"), (6, scope, "tomb", "墓碑偏好"),
                (7, scope, "old", "后来失效")
            ]:
                db.execute("INSERT INTO events VALUES(?,?,?,?,'message',?,'{}')", (seq, key, marker, person, text))
                digest = migrate.fingerprint(text)
                evidence = json.dumps({marker: text})
                db.execute("""INSERT INTO memories VALUES(?,?,?,?,?,?,'active',1,?,?,NULL,'general','explicit_quote',10)""",
                           (marker, key, "preference", person, text, digest, 8 if marker == "old" else None, evidence))
                db.execute("INSERT INTO memory_sources VALUES(?,?)", (marker, seq))
                db.execute("INSERT INTO personal_notes VALUES(?,?,?,?,?,?,'active',10)",
                           (marker, key, person, "preference", text, marker))
            db.execute("INSERT INTO claim_revocations VALUES(?,?,?,?,?,?)",
                       (scope, person, "legacy", "general", migrate.fingerprint("已撤销偏好"), 1))
            db.execute("INSERT INTO event_suppressions VALUES(?,?)", (scope, "gone"))
            db.execute("INSERT INTO memory_tombstones VALUES(?,?)", (scope, migrate.fingerprint("墓碑偏好")))
            for item in [
                ("journal-old", scope, "diary", "2025-02-02", "旧纪元", "不可导入", "2", 3, "diary:old", "{}", 4, 4),
                ("journal-good", scope, "diary", "2025-02-02", "现行纪元", "可以导入", ' "3" ', 3, "diary:new",
                 '{"source_ids":["keep"]}', 4, 4),
                ("journal-leaked", scope, "diary", "2025-02-02", "当前纪元", "已撤销偏好", "3", 1, "diary:leak", "{}", 4, 4),
            ]:
                db.execute("INSERT INTO journal_entries VALUES(?,?,?,?,?,?,?,?,?,?,?,?)", item)
            db.execute("INSERT INTO emoji_retirements VALUES('retired')")
            db.executemany("INSERT INTO emoji_assets VALUES(?,?,?,?)", [
                (group, "retired", 1, ""), (other, "retired", 1, ""), (group, "visible", 1, ""),
            ])
            clean, report = migrate.read_clean_data(db, 20)
        self.assertEqual({row["id"] for row in clean["memories"]}, {"keep", "group-ref", "other-ref"})
        self.assertEqual(report["memories"]["filtered"], {"revoked": 1, "suppressed": 1, "tombstoned": 1, "expired": 1})
        self.assertEqual([row["id"] for row in clean["journal_entries"]], ["journal-good"])
        self.assertEqual(report["journal_entries"]["filtered"], {"old_epoch": 1, "contains_withdrawn_text": 1})
        self.assertEqual(report["emoji_assets"]["filtered"], {"retired": 2})
        with tempfile.TemporaryDirectory() as tmp:
            target = Path(tmp) / "bear-memory.db"
            migrate.archive_data(target, clean)
            with closing(sqlite3.connect(target.as_uri() + "?mode=ro&immutable=1", uri=True)) as archive:
                matches = archive.execute("""SELECT row_ref FROM bear_search WHERE scope=? AND kind='memories'
                                           AND bear_search MATCH '"红茶"'""", (scope,)).fetchall()
                self.assertEqual(matches, [("keep",)])
                self.assertEqual(archive.execute("PRAGMA quick_check").fetchone()[0], "ok")


if __name__ == "__main__":
    unittest.main()
