#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
石岛凤凰中学 · 校园失物招领
零第三方依赖，只使用 Python 3 标准库。

本地运行：  python server.py
部署运行：  PORT 由平台提供时自动使用（如 Render）
"""

import json
import os
import re
import secrets
import sqlite3
import threading
import traceback
import webbrowser
from datetime import datetime, timedelta, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qs, unquote, urlparse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
PUBLIC_DIR = os.path.join(BASE_DIR, "public")
DATA_DIR = os.path.join(BASE_DIR, "data")
DB_PATH = os.path.join(DATA_DIR, "lostfound.db")

TZ = timezone(timedelta(hours=8))
MAX_BODY = 5 * 1024 * 1024
CATEGORIES = ["证件卡类", "电子产品", "书籍文具", "衣物鞋帽", "钥匙饰品", "水杯饭卡", "其他"]
IMAGE_RE = re.compile(r"^data:image/(png|jpe?g|webp|gif);base64,[A-Za-z0-9+/=\s]+$")

_db_lock = threading.Lock()


# ---------------------------------------------------------------- 数据存储

def now_iso():
    return datetime.now(TZ).isoformat(timespec="seconds")


def get_db():
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    os.makedirs(DATA_DIR, exist_ok=True)
    conn = get_db()
    try:
        conn.executescript(
            """
            PRAGMA journal_mode=WAL;
            CREATE TABLE IF NOT EXISTS users (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                student_id TEXT NOT NULL UNIQUE,
                name TEXT NOT NULL,
                class_name TEXT NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS sessions (
                token TEXT PRIMARY KEY,
                user_id INTEGER NOT NULL,
                created_at TEXT NOT NULL
            );
            CREATE TABLE IF NOT EXISTS posts (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                type TEXT NOT NULL,
                title TEXT NOT NULL,
                category TEXT NOT NULL DEFAULT '其他',
                location TEXT NOT NULL DEFAULT '',
                happened_at TEXT NOT NULL DEFAULT '',
                description TEXT NOT NULL DEFAULT '',
                contact TEXT NOT NULL DEFAULT '',
                image TEXT NOT NULL DEFAULT '',
                status TEXT NOT NULL DEFAULT 'open',
                user_id INTEGER NOT NULL,
                author_name TEXT NOT NULL,
                class_name TEXT NOT NULL,
                created_at TEXT NOT NULL,
                updated_at TEXT NOT NULL
            );
            CREATE INDEX IF NOT EXISTS idx_posts_created ON posts(created_at DESC);
            CREATE INDEX IF NOT EXISTS idx_posts_status ON posts(status);
            """
        )
        conn.commit()
    finally:
        conn.close()


def db_query(sql, args=()):
    conn = get_db()
    try:
        return [dict(r) for r in conn.execute(sql, args).fetchall()]
    finally:
        conn.close()


def db_query_one(sql, args=()):
    rows = db_query(sql, args)
    return rows[0] if rows else None


def db_exec(sql, args=()):
    with _db_lock:
        conn = get_db()
        try:
            cur = conn.execute(sql, args)
            conn.commit()
            return cur.lastrowid
        finally:
            conn.close()


# ---------------------------------------------------------------- 工具函数

class ApiError(Exception):
    def __init__(self, status, message):
        super().__init__(message)
        self.status = status
        self.message = message


def text(value, max_len):
    return str(value or "").strip()[:max_len]


def present_post(row, viewer_id=None):
    """对外输出的帖子结构：未登录 / 非本人不返回联系方式。"""
    is_mine = bool(viewer_id and row["user_id"] == viewer_id)
    contact = row["contact"] if viewer_id else ""
    return {
        "id": row["id"],
        "type": row["type"],
        "title": row["title"],
        "category": row["category"],
        "location": row["location"],
        "happened_at": row["happened_at"],
        "description": row["description"],
        "contact": contact,
        "has_contact": bool(row["contact"]),
        "image": row["image"],
        "status": row["status"],
        "author_name": row["author_name"],
        "class_name": row["class_name"],
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
        "is_mine": is_mine,
    }


# ---------------------------------------------------------------- HTTP 服务

class App(BaseHTTPRequestHandler):
    server_version = "ShidaoLostFound/1.0"
    protocol_version = "HTTP/1.0"

    # ------------------------------ 基础响应
    def log_message(self, fmt, *args):
        print("[%s] %s" % (datetime.now(TZ).strftime("%H:%M:%S"), fmt % args))

    def send_json(self, data, status=200):
        payload = json.dumps(data, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(payload)

    def send_bytes(self, payload, content_type, status=200, cache="no-cache"):
        self.send_response(status)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(payload)))
        self.send_header("Cache-Control", cache)
        self.end_headers()
        self.wfile.write(payload)

    def read_json(self):
        length = int(self.headers.get("Content-Length") or 0)
        if length <= 0:
            return {}
        if length > MAX_BODY:
            raise ApiError(413, "内容太大，请压缩图片后重试")
        raw = self.rfile.read(length)
        try:
            data = json.loads(raw.decode("utf-8"))
        except Exception:
            raise ApiError(400, "请求格式不正确")
        if not isinstance(data, dict):
            raise ApiError(400, "请求格式不正确")
        return data

    def current_user(self):
        auth = self.headers.get("Authorization") or ""
        if not auth.startswith("Bearer "):
            return None
        token = auth[7:].strip()
        if not token:
            return None
        row = db_query_one(
            "SELECT u.id, u.student_id, u.name, u.class_name, s.created_at AS login_at "
            "FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?",
            (token,),
        )
        if not row:
            return None
        try:
            login_at = datetime.fromisoformat(row["login_at"])
            if datetime.now(TZ) - login_at > timedelta(days=60):
                db_exec("DELETE FROM sessions WHERE token = ?", (token,))
                return None
        except Exception:
            pass
        row.pop("login_at", None)
        return row

    def require_user(self):
        user = self.current_user()
        if not user:
            raise ApiError(401, "请先登录")
        return user

    # ------------------------------ 方法入口
    def do_GET(self):
        self.dispatch("GET")

    def do_POST(self):
        self.dispatch("POST")

    def do_PATCH(self):
        self.dispatch("PATCH")

    def do_DELETE(self):
        self.dispatch("DELETE")

    def do_OPTIONS(self):
        self.send_response(204)
        self.send_header("Access-Control-Allow-Origin", "*")
        self.send_header("Access-Control-Allow-Headers", "Content-Type, Authorization")
        self.send_header("Access-Control-Allow-Methods", "GET, POST, PATCH, DELETE, OPTIONS")
        self.end_headers()

    def dispatch(self, method):
        parsed = urlparse(self.path)
        path = unquote(parsed.path)
        try:
            if path.startswith("/api/"):
                self.handle_api(method, path, parse_qs(parsed.query))
            elif method == "GET":
                self.serve_static(path)
            else:
                raise ApiError(405, "不支持的请求")
        except ApiError as e:
            self.send_json({"error": e.message}, e.status)
        except BrokenPipeError:
            pass
        except Exception:
            traceback.print_exc()
            self.send_json({"error": "服务器开小差了，请稍后重试"}, 500)

    # ------------------------------ API 路由
    def handle_api(self, method, path, query):
        parts = [p for p in path.split("/") if p]
        # ['api', 'posts', '12']

        if parts == ["api", "health"] and method == "GET":
            return self.send_json({"ok": True})

        if parts == ["api", "login"] and method == "POST":
            return self.api_login()

        if parts == ["api", "logout"] and method == "POST":
            auth = self.headers.get("Authorization") or ""
            if auth.startswith("Bearer "):
                db_exec("DELETE FROM sessions WHERE token = ?", (auth[7:].strip(),))
            return self.send_json({"ok": True})

        if parts == ["api", "me"] and method == "GET":
            user = self.require_user()
            return self.send_json({"user": user})

        if parts == ["api", "stats"] and method == "GET":
            return self.api_stats()

        if parts == ["api", "categories"] and method == "GET":
            return self.send_json({"categories": CATEGORIES})

        if parts == ["api", "posts"] and method == "GET":
            return self.api_list_posts(query)

        if parts == ["api", "posts"] and method == "POST":
            return self.api_create_post()

        if len(parts) == 3 and parts[:2] == ["api", "posts"] and parts[2].isdigit():
            post_id = int(parts[2])
            if method == "GET":
                return self.api_get_post(post_id)
            if method in ("PATCH", "PUT"):
                return self.api_update_post(post_id)
            if method == "DELETE":
                return self.api_delete_post(post_id)

        raise ApiError(404, "接口不存在")

    # ------------------------------ 登录
    def api_login(self):
        body = self.read_json()
        student_id = text(body.get("studentId"), 20)
        name = text(body.get("name"), 20)
        class_name = text(body.get("className"), 30)

        if not re.fullmatch(r"[0-9A-Za-z\-]{3,20}", student_id):
            raise ApiError(400, "学号格式不正确（3-20 位字母或数字）")
        if len(name) < 2:
            raise ApiError(400, "请填写真实姓名")
        if len(class_name) < 2:
            raise ApiError(400, "请填写班级，例如：高二(3)班")

        user = db_query_one("SELECT * FROM users WHERE student_id = ?", (student_id,))
        if user:
            if user["name"] != name:
                raise ApiError(403, "该学号已被登记，姓名与记录不一致")
            if user["class_name"] != class_name:
                db_exec("UPDATE users SET class_name = ? WHERE id = ?", (class_name, user["id"]))
        else:
            user_id = db_exec(
                "INSERT INTO users (student_id, name, class_name, created_at) VALUES (?, ?, ?, ?)",
                (student_id, name, class_name, now_iso()),
            )
            user = {"id": user_id, "student_id": student_id, "name": name, "class_name": class_name}

        token = secrets.token_urlsafe(32)
        db_exec(
            "INSERT INTO sessions (token, user_id, created_at) VALUES (?, ?, ?)",
            (token, user["id"], now_iso()),
        )
        return self.send_json(
            {
                "token": token,
                "user": {
                    "id": user["id"],
                    "student_id": user["student_id"],
                    "name": user["name"],
                    "class_name": user["class_name"],
                },
            }
        )

    # ------------------------------ 帖子：列表 / 详情
    def api_list_posts(self, query):
        user = self.current_user()
        where = []
        args = []

        post_type = (query.get("type") or [""])[0]
        if post_type in ("lost", "found"):
            where.append("type = ?")
            args.append(post_type)

        category = (query.get("category") or [""])[0]
        if category in CATEGORIES:
            where.append("category = ?")
            args.append(category)

        status = (query.get("status") or [""])[0]
        if status in ("open", "done"):
            where.append("status = ?")
            args.append(status)

        keyword = (query.get("q") or [""])[0].strip()[:40]
        if keyword:
            like = "%" + keyword + "%"
            where.append("(title LIKE ? OR description LIKE ? OR location LIKE ?)")
            args.extend([like, like, like])

        if (query.get("mine") or [""])[0] == "1":
            if not user:
                raise ApiError(401, "请先登录")
            where.append("user_id = ?")
            args.append(user["id"])

        sql = "SELECT * FROM posts"
        if where:
            sql += " WHERE " + " AND ".join(where)
        sql += " ORDER BY CASE status WHEN 'open' THEN 0 ELSE 1 END, created_at DESC LIMIT 200"

        rows = db_query(sql, tuple(args))
        viewer_id = user["id"] if user else None
        return self.send_json({"posts": [present_post(r, viewer_id) for r in rows]})

    def api_get_post(self, post_id):
        user = self.current_user()
        row = db_query_one("SELECT * FROM posts WHERE id = ?", (post_id,))
        if not row:
            raise ApiError(404, "这条信息不存在或已被删除")
        return self.send_json({"post": present_post(row, user["id"] if user else None)})

    # ------------------------------ 帖子：创建
    def api_create_post(self):
        user = self.require_user()
        body = self.read_json()

        post_type = body.get("type")
        if post_type not in ("lost", "found"):
            raise ApiError(400, "请选择发布类型")

        title = text(body.get("title"), 40)
        if len(title) < 2:
            raise ApiError(400, "请填写物品名称（至少 2 个字）")

        category = body.get("category")
        if category not in CATEGORIES:
            category = "其他"

        location = text(body.get("location"), 40)
        happened_at = text(body.get("happenedAt"), 20)
        description = text(body.get("description"), 800)
        contact = text(body.get("contact"), 60)
        image = str(body.get("image") or "").strip()

        if image:
            if len(image) > 3_500_000:
                raise ApiError(400, "图片太大了，请换一张或压缩后再上传")
            if not IMAGE_RE.match(image):
                raise ApiError(400, "图片格式不支持")

        if not location:
            raise ApiError(400, "请填写大致地点")
        if not contact:
            raise ApiError(400, "请留下联系方式，方便同学找到你")

        now = now_iso()
        post_id = db_exec(
            "INSERT INTO posts (type, title, category, location, happened_at, description, contact, "
            "image, status, user_id, author_name, class_name, created_at, updated_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?)",
            (
                post_type, title, category, location, happened_at, description, contact,
                image, user["id"], user["name"], user["class_name"], now, now,
            ),
        )
        row = db_query_one("SELECT * FROM posts WHERE id = ?", (post_id,))
        return self.send_json({"post": present_post(row, user["id"])}, 201)

    # ------------------------------ 帖子：更新 / 删除
    def api_update_post(self, post_id):
        user = self.require_user()
        row = db_query_one("SELECT * FROM posts WHERE id = ?", (post_id,))
        if not row:
            raise ApiError(404, "这条信息不存在或已被删除")
        if row["user_id"] != user["id"]:
            raise ApiError(403, "只能修改自己发布的信息")

        body = self.read_json()
        allowed = {
            "title": (40, "物品名称"),
            "category": (20, None),
            "location": (40, "地点"),
            "happenedAt": (20, None),
            "description": (800, None),
            "contact": (60, "联系方式"),
            "image": (3_500_000, None),
            "status": (10, None),
        }
        updates = {}
        for field, (max_len, label) in allowed.items():
            if field not in body:
                continue
            value = body[field]
            if field == "image":
                value = str(value or "").strip()
                if value and (len(value) > 3_500_000 or not IMAGE_RE.match(value)):
                    raise ApiError(400, "图片格式不支持")
            elif field == "status":
                if value not in ("open", "done"):
                    raise ApiError(400, "状态不正确")
            elif field == "category":
                if value not in CATEGORIES:
                    value = "其他"
            else:
                value = text(value, max_len)
                if label and len(value) < 2:
                    raise ApiError(400, "请填写%s" % label)
            updates[field] = value

        if not updates:
            raise ApiError(400, "没有需要保存的内容")

        column_map = {"happenedAt": "happened_at"}
        sets = []
        args = []
        for field, value in updates.items():
            sets.append("%s = ?" % column_map.get(field, field))
            args.append(value)
        sets.append("updated_at = ?")
        args.append(now_iso())
        args.append(post_id)

        db_exec("UPDATE posts SET %s WHERE id = ?" % ", ".join(sets), tuple(args))
        row = db_query_one("SELECT * FROM posts WHERE id = ?", (post_id,))
        return self.send_json({"post": present_post(row, user["id"])})

    def api_delete_post(self, post_id):
        user = self.require_user()
        row = db_query_one("SELECT * FROM posts WHERE id = ?", (post_id,))
        if not row:
            raise ApiError(404, "这条信息不存在或已被删除")
        if row["user_id"] != user["id"]:
            raise ApiError(403, "只能删除自己发布的信息")
        db_exec("DELETE FROM posts WHERE id = ?", (post_id,))
        return self.send_json({"ok": True})

    # ------------------------------ 统计
    def api_stats(self):
        total = db_query_one("SELECT COUNT(*) AS n FROM posts WHERE status = 'open'")
        done = db_query_one("SELECT COUNT(*) AS n FROM posts WHERE status = 'done'")
        users = db_query_one("SELECT COUNT(*) AS n FROM users")
        return self.send_json(
            {
                "open": total["n"] if total else 0,
                "done": done["n"] if done else 0,
                "users": users["n"] if users else 0,
            }
        )

    # ------------------------------ 静态文件
    MIME = {
        ".html": "text/html; charset=utf-8",
        ".css": "text/css; charset=utf-8",
        ".js": "application/javascript; charset=utf-8",
        ".json": "application/json; charset=utf-8",
        ".svg": "image/svg+xml",
        ".png": "image/png",
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".webp": "image/webp",
        ".ico": "image/x-icon",
        ".woff2": "font/woff2",
        ".txt": "text/plain; charset=utf-8",
    }

    def serve_static(self, path):
        if path in ("", "/"):
            path = "/index.html"
        rel = path.lstrip("/")
        full = os.path.realpath(os.path.join(PUBLIC_DIR, rel))
        public_root = os.path.realpath(PUBLIC_DIR)
        if not (full == public_root or full.startswith(public_root + os.sep)):
            raise ApiError(404, "页面不存在")
        if not os.path.isfile(full):
            raise ApiError(404, "页面不存在")

        ext = os.path.splitext(full)[1].lower()
        with open(full, "rb") as f:
            payload = f.read()
        cache = "no-cache" if ext in (".html", ".js", ".css") else "public, max-age=86400"
        self.send_bytes(payload, self.MIME.get(ext, "application/octet-stream"), 200, cache)


# ---------------------------------------------------------------- 启动

def run():
    init_db()
    port = int(os.environ.get("PORT") or 8000)
    httpd = None
    chosen = port
    for candidate in range(port, port + 10):
        try:
            httpd = ThreadingHTTPServer(("0.0.0.0", candidate), App)
            chosen = candidate
            break
        except OSError:
            continue
    if httpd is None:
        print("端口被占用，无法启动。请关闭其他程序后重试。")
        return

    print("=" * 52)
    print("  石岛凤凰中学 · 校园失物招领")
    print("  本地访问：http://localhost:%d" % chosen)
    print("  停止运行：按 Ctrl + C")
    print("=" * 52)

    if not os.environ.get("PORT"):
        threading.Timer(1.0, lambda: webbrowser.open("http://localhost:%d" % chosen)).start()

    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止。")
    finally:
        httpd.server_close()


if __name__ == "__main__":
    run()
