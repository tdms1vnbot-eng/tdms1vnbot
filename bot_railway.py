# shop_bot.py - Bot Telegram riêng cho khách: đặt hàng, nạp tiền, liên kết tài khoản.
# Admin: duyệt nạp, thêm/xóa admin, broadcast nhóm và người dùng, thống kê, khóa/mở tài khoản.
# Dữ liệu (số dư, đơn nạp, đơn hàng) lưu trên Firestore cùng project với web.
#
# Cài đặt:
#   pip install -r requirements.txt
#   cp .env.example .env   (điền giá trị thật)
#   python shop_bot.py

from __future__ import annotations

import asyncio
import getpass
import hashlib
import json
import logging
import os
import re
import sys
from pathlib import Path
from datetime import datetime
from zoneinfo import ZoneInfo

import firebase_admin
from dotenv import load_dotenv
from firebase_admin import credentials, firestore
from telegram import InlineKeyboardButton, InlineKeyboardMarkup, Update
from telegram.constants import ParseMode
from telegram.ext import (
    Application, CallbackQueryHandler, CommandHandler, ContextTypes,
    ConversationHandler, MessageHandler, PicklePersistence, filters,
)

logging.basicConfig(format="%(asctime)s %(levelname)s %(message)s", level=logging.INFO)
log = logging.getLogger("shop_bot")

# ============================== CẤU HÌNH (ĐỌC TỪ BIẾN MÔI TRƯỜNG RAILWAY) ==============================
def _ids(raw: str) -> set[int]:
    """Tách ID từ chuỗi: dấu phẩy, dấu cách, chấm phẩy hoặc xuống dòng đều được."""
    return {int(x) for x in re.split(r"[,\s;]+", (raw or "").strip()) if x.isdigit()}


BOT_TOKEN = os.getenv("BOT_TOKEN", "").strip()
OWNER_IDS = _ids(os.getenv("OWNER_IDS", ""))
EXTRA_ADMIN_IDS = _ids(os.getenv("EXTRA_ADMIN_IDS", ""))
GROUP_CHAT_ID = os.getenv("GROUP_CHAT_ID", "").strip()
BANK_NAME = os.getenv("BANK_NAME", "MB Bank").strip()
BANK_ACCOUNT = os.getenv("BANK_ACCOUNT", "").strip()
BANK_HOLDER = os.getenv("BANK_HOLDER", "").strip()
MIN_DEPOSIT = int(os.getenv("MIN_DEPOSIT", "10000") or 10000)
# Railway: dán nội dung serviceAccountKey.json (một dòng) vào FIREBASE_SERVICE_ACCOUNT_JSON
FIREBASE_PATH = ""
FIREBASE_JSON = os.getenv("FIREBASE_SERVICE_ACCOUNT_JSON", "").strip()

TZ = ZoneInfo("Asia/Ho_Chi_Minh")
KEY_RE = re.compile(r"^TDMS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$")
TOKEN_RE = re.compile(r"^\d{6,}:[A-Za-z0-9_-]{25,}$")
ENV_PATH = None

# ============================== NHẬP CẤU HÌNH (LẦN ĐẦU / --setup) ==============================
def parse_ids(text: str) -> set[int]:
    """Tách ID từ chuỗi nhập: chấp nhận dấu phẩy, dấu cách, chấm phẩy, xuống dòng, tab."""
    return {int(x) for x in re.split(r"[,\s;]+", text.strip()) if x.isdigit()}


def ask(prompt: str, default: str = "", required: bool = True, secret: bool = False) -> str:
    """Hỏi một mục. Enter để giữ giá trị mặc định (nếu có)."""
    while True:
        suffix = f" [{default}]" if default and not secret else ""
        value = (getpass.getpass(f"{prompt}: ") if secret else input(f"{prompt}{suffix}: ")).strip()
        if not value:
            value = default
        if value or not required:
            return value
        print("  -> Mục này bắt buộc, nhập lại.")


def setup_wizard(current: dict) -> dict:
    """Hỏi từng mục, trả về dict cấu hình mới. Mục đã có sẵn thì Enter để giữ."""
    print("\n=== CÀI ĐẶT BOT SHOP ===")
    print("Lấy token: Telegram → @BotFather → /newbot (hoặc /token để xem token bot cũ).\n")

    token = current.get("BOT_TOKEN", "")
    while True:
        t = ask("BOT_TOKEN (ẩn khi nhập)", secret=True) or token
        if TOKEN_RE.match(t):
            token = t
            break
        print("  -> Token không đúng dạng (ví dụ 123456789:AAE...). Nhập lại.")

    owners = current.get("OWNER_IDS", "")
    while True:
        o = parse_ids(ask("ID chủ bot (nhiều ID: cách nhau bằng , hoặc dấu cách)", default=owners))
        if o:
            owners = ",".join(str(i) for i in sorted(o))
            break
        print("  -> Cần ít nhất một ID số. Nhập lại.")

    extra = ",".join(str(i) for i in sorted(parse_ids(ask(
        "ID admin phụ (không bắt buộc, có thể thêm sau bằng /themadmin)",
        default=current.get("EXTRA_ADMIN_IDS", ""), required=False))))

    group = ask("ID nhóm để broadcast (ví dụ -1001234567890, để trống nếu không dùng)",
                default=current.get("GROUP_CHAT_ID", ""), required=False)
    if group and not re.match(r"^-?\d+$", group):
        print("  -> ID nhóm không đúng, bỏ qua (có thể sửa sau bằng --setup).")
        group = ""

    fb_default = current.get("FIREBASE_SERVICE_ACCOUNT_PATH", "") or str(SCRIPT_DIR / "serviceAccountKey.json")
    while True:
        fb = ask("Đường dẫn file serviceAccountKey.json trên máy", default=fb_default)
        p = Path(fb).expanduser()
        if p.is_file():
            try:
                json.loads(p.read_text(encoding="utf-8"))
                fb = str(p.resolve())
                break
            except (OSError, json.JSONDecodeError):
                print("  -> File không đọc được hoặc không phải JSON. Nhập lại.")
        else:
            print(f"  -> Không thấy file: {p}. Chép file vào máy rồi nhập lại đường dẫn.")

    bank_name = ask("Tên ngân hàng nhận chuyển khoản", default=current.get("BANK_NAME", "MB Bank"))
    bank_acc = ask("Số tài khoản nhận", default=current.get("BANK_ACCOUNT", ""))
    bank_holder = ask("Chủ tài khoản", default=current.get("BANK_HOLDER", ""))
    min_dep = ask("Số tiền nạp tối thiểu (VNĐ)", default=current.get("MIN_DEPOSIT", "10000"))
    if not min_dep.isdigit():
        min_dep = "10000"

    return {
        "BOT_TOKEN": token,
        "OWNER_IDS": owners,
        "EXTRA_ADMIN_IDS": extra,
        "GROUP_CHAT_ID": group,
        "FIREBASE_SERVICE_ACCOUNT_PATH": fb,
        "BANK_NAME": bank_name,
        "BANK_ACCOUNT": bank_acc,
        "BANK_HOLDER": bank_holder,
        "MIN_DEPOSIT": min_dep,
    }


def read_env_file() -> dict:
    data = {}
    if ENV_PATH.exists():
        for line in ENV_PATH.read_text(encoding="utf-8").splitlines():
            if "=" in line and not line.lstrip().startswith("#"):
                k, v = line.split("=", 1)
                data[k.strip()] = v.strip()
    return data


def write_env_file(data: dict) -> None:
    lines = ["# Tự tạo bởi bot.py --setup. Không chia sẻ file này."]
    lines += [f"{k}={v}" for k, v in data.items()]
    ENV_PATH.write_text("\n".join(lines) + "\n", encoding="utf-8")
    try:
        os.chmod(ENV_PATH, 0o600)  # chỉ chủ file đọc được (Termux/Linux)
    except OSError:
        pass


def ensure_config(force_setup: bool = False) -> None:
    """Nạp .env; thiếu mục bắt buộc hoặc có --setup thì hỏi lại rồi lưu."""
    current = read_env_file()
    required = ["BOT_TOKEN", "OWNER_IDS", "FIREBASE_SERVICE_ACCOUNT_PATH"]
    if force_setup or any(not current.get(k) for k in required):
        new = setup_wizard(current)
        current.update(new)
        write_env_file(current)
        print(f"\nĐã lưu cấu hình vào {ENV_PATH}\n")


def load_config() -> None:
    """Đưa giá trị từ .env (và biến môi trường nếu có) vào các biến toàn cục."""
    global BOT_TOKEN, OWNER_IDS, EXTRA_ADMIN_IDS, GROUP_CHAT_ID, BANK_NAME, BANK_ACCOUNT
    global BANK_HOLDER, MIN_DEPOSIT, FIREBASE_PATH, FIREBASE_JSON
    load_dotenv(ENV_PATH, override=True)
    env = os.environ
    BOT_TOKEN = env.get("BOT_TOKEN", "").strip()
    OWNER_IDS = parse_ids(env.get("OWNER_IDS", ""))
    EXTRA_ADMIN_IDS = parse_ids(env.get("EXTRA_ADMIN_IDS", ""))
    GROUP_CHAT_ID = env.get("GROUP_CHAT_ID", "").strip()
    BANK_NAME = env.get("BANK_NAME", "MB Bank").strip()
    BANK_ACCOUNT = env.get("BANK_ACCOUNT", "").strip()
    BANK_HOLDER = env.get("BANK_HOLDER", "").strip()
    MIN_DEPOSIT = int(env.get("MIN_DEPOSIT", "10000") or 10000)
    FIREBASE_PATH = env.get("FIREBASE_SERVICE_ACCOUNT_PATH", "").strip()
    FIREBASE_JSON = env.get("FIREBASE_SERVICE_ACCOUNT_JSON", "").strip()


# ============================== FIREBASE ==============================
def init_firebase():
    """Khởi tạo Firebase từ file serviceAccountKey.json (ưu tiên) hoặc JSON trong .env."""
    if firebase_admin._apps:
        return firestore.client()
    try:
        if FIREBASE_PATH and Path(FIREBASE_PATH).is_file():
            cred = credentials.Certificate(FIREBASE_PATH)
        elif FIREBASE_JSON:
            cred = credentials.Certificate(json.loads(FIREBASE_JSON))
        else:
            raise RuntimeError("Không tìm thấy serviceAccountKey.json. Chạy: python bot.py --setup")
    except (json.JSONDecodeError, ValueError) as e:
        raise RuntimeError(f"Service account Firebase không hợp lệ: {e}") from e
    firebase_admin.initialize_app(cred)
    return firestore.client()


db = None  # gán trong main()

# ============================== TIỆN ÍCH ==============================
def now_vn() -> str:
    return datetime.now(TZ).strftime("%H:%M:%S %d/%m/%Y")


def vnd(n) -> str:
    try:
        return f"{int(round(float(n or 0))):,}".replace(",", ".") + "đ"
    except (TypeError, ValueError):
        return "0đ"


def sha256(text: str) -> str:
    return hashlib.sha256(text.encode()).hexdigest()


def esc(text) -> str:
    return str(text).replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")


def admin_ids_set() -> set[int]:
    """Gồm chủ bot (OWNER_IDS) và admin thêm qua lệnh (collection bot_admins)."""
    ids = set(OWNER_IDS)
    for doc in db.collection("bot_admins").stream():
        try:
            ids.add(int(doc.id))
        except ValueError:
            pass
    return ids


def is_owner(user_id: int) -> bool:
    return user_id in OWNER_IDS


def is_admin(user_id: int) -> bool:
    return user_id in admin_ids_set()


async def find_user_by_chat(chat_id: int):
    """Trả về (uid, data) của tài khoản đã liên kết với chat_id này, hoặc (None, None)."""
    snap = await asyncio.to_thread(
        lambda: list(db.collection("users").where("telegramChatId", "==", str(chat_id)).limit(1).stream())
    )
    if not snap:
        return None, None
    return snap[0].id, snap[0].to_dict() or {}


def main_menu() -> InlineKeyboardMarkup:
    return InlineKeyboardMarkup([
        [InlineKeyboardButton("💰 Số dư", callback_data="m:sodu"), InlineKeyboardButton("🧾 Đơn hàng", callback_data="m:donhang")],
        [InlineKeyboardButton("➕ Nạp tiền", callback_data="m:naptien"), InlineKeyboardButton("🛒 Đặt hàng", callback_data="m:dathang")],
        [InlineKeyboardButton("🔗 Liên kết", callback_data="m:xacthuc"), InlineKeyboardButton("❌ Gỡ liên kết", callback_data="m:huyxacthuc")],
    ])


async def reply(update: Update, text: str, **kwargs):
    """Trả lời đúng nơi người dùng gửi (tin nhắn hoặc nút bấm)."""
    if update.callback_query:
        return await update.callback_query.message.reply_text(text, parse_mode=ParseMode.HTML, **kwargs)
    return await update.effective_message.reply_text(text, parse_mode=ParseMode.HTML, **kwargs)


async def notify_admins(context: ContextTypes.DEFAULT_TYPE, text: str, markup=None):
    """Gửi riêng cho từng admin (không gửi vào nhóm)."""
    for admin_id in await asyncio.to_thread(admin_ids_set):
        try:
            await context.bot.send_message(admin_id, text, parse_mode=ParseMode.HTML, reply_markup=markup)
        except Exception as e:  # admin chưa bấm /start với bot thì Telegram không cho gửi
            log.warning("Không gửi được cho admin %s: %s", admin_id, e)


# ============================== LỆNH CƠ BẢN ==============================
async def cmd_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await reply(update,
        "<b>Chào mừng đến TDMS1VN</b>\n"
        "Đặt hàng, nạp tiền và theo dõi đơn ngay trên Telegram.\n\n"
        "Lần đầu, bấm <b>Liên kết</b> và dán mã lấy trên trang Tài khoản của web.",
        reply_markup=main_menu())


async def cmd_menu(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await reply(update, "Chọn chức năng:", reply_markup=main_menu())


async def cmd_help(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await reply(update,
        "<b>Lệnh cho khách</b>\n"
        "/sodu · xem số dư\n/donhang · 5 đơn gần nhất\n/naptien · nạp tiền chuyển khoản\n"
        "/dathang · đặt đơn\n/xacthuc · liên kết tài khoản\n/huyxacthuc · gỡ liên kết\n/menu · mở menu")


async def show_balance(update: Update, context: ContextTypes.DEFAULT_TYPE):
    uid, data = await find_user_by_chat(update.effective_chat.id)
    if not uid:
        return await reply(update, "Bạn chưa liên kết tài khoản. Bấm <b>Liên kết</b> để bắt đầu.", reply_markup=main_menu())
    await reply(update, f"💰 Số dư hiện tại: <b>{vnd(data.get('balance'))}</b>\nLúc: {now_vn()}", reply_markup=main_menu())


async def show_orders(update: Update, context: ContextTypes.DEFAULT_TYPE):
    uid, _ = await find_user_by_chat(update.effective_chat.id)
    if not uid:
        return await reply(update, "Bạn chưa liên kết tài khoản.", reply_markup=main_menu())
    docs = await asyncio.to_thread(lambda: list(db.collection("orders").where("uid", "==", uid).limit(100).stream()))
    rows = sorted([{"id": d.id, **(d.to_dict() or {})} for d in docs],
                  key=lambda o: (o.get("createdAt") and o["createdAt"].timestamp()) or 0, reverse=True)[:5]
    if not rows:
        return await reply(update, "Bạn chưa có đơn hàng nào.", reply_markup=main_menu())
    lines = [f"• <code>{esc(o['id'])}</code> · {esc(o.get('serviceName', 'Dịch vụ'))} · {vnd(o.get('totalPrice'))} · {esc(o.get('status', '—'))}" for o in rows]
    await reply(update, "<b>5 đơn gần nhất</b>\n" + "\n".join(lines), reply_markup=main_menu())


async def unlink(update: Update, context: ContextTypes.DEFAULT_TYPE):
    uid, _ = await find_user_by_chat(update.effective_chat.id)
    if not uid:
        return await reply(update, "Tài khoản chưa liên kết.", reply_markup=main_menu())
    d = firestore.DELETE_FIELD
    # Gỡ hẳn: chat Telegram, Discord và mã liên kết cũ đều bị xóa
    await asyncio.to_thread(lambda: db.collection("users").document(uid).set(
        {"telegramChatId": d, "telegramLinkedAt": d, "discordUserId": d, "discordLinkedAt": d, "tgKeyHash": d}, merge=True))
    await reply(update, "✅ Đã gỡ hoàn toàn liên kết. Dùng mã mới trên web để liên kết lại.", reply_markup=main_menu())


# ============================== LIÊN KẾT ==============================
async def link_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    await reply(update, "Gửi mã liên kết (dạng <code>TDMS-XXXX-XXXX-XXXX</code>) lấy trên trang Tài khoản.\nGõ /huy để thoát.")
    return LINK_KEY


async def link_key(update: Update, context: ContextTypes.DEFAULT_TYPE):
    key = (update.message.text or "").strip().upper()
    if not KEY_RE.match(key):
        await reply(update, "Mã không đúng định dạng. Thử lại hoặc gõ /huy.")
        return LINK_KEY
    chat_id = str(update.effective_chat.id)
    snap = await asyncio.to_thread(lambda: list(db.collection("users").where("tgKeyHash", "==", sha256(key)).limit(1).stream()))
    if not snap:
        await reply(update, "Mã không đúng hoặc đã đổi. Lấy mã mới trên trang Tài khoản.")
        return LINK_KEY
    uid = snap[0].id
    d = firestore.DELETE_FIELD

    def do_link():
        # Một chat Telegram chỉ gắn với một tài khoản
        for dup in db.collection("users").where("telegramChatId", "==", chat_id).stream():
            if dup.id != uid:
                db.collection("users").document(dup.id).set({"telegramChatId": d, "telegramLinkedAt": d}, merge=True)
        db.collection("users").document(uid).set(
            {"telegramChatId": chat_id, "telegramLinkedAt": firestore.SERVER_TIMESTAMP}, merge=True)

    await asyncio.to_thread(do_link)
    await reply(update, "✅ Đã liên kết tài khoản. Bạn sẽ nhận thông báo nạp tiền và đơn hàng tại đây.", reply_markup=main_menu())
    return ConversationHandler.END


# ============================== NẠP TIỀN CHUYỂN KHOẢN ==============================
def deposit_content(amount: int, chat_id: int) -> str:
    """Nội dung chuyển khoản: số tiền + id Telegram. Ví dụ 10.000đ -> 10K8000720207."""
    if amount % 1000 == 0:
        return f"{amount // 1000}K{chat_id}"
    return f"{amount}{chat_id}"


async def deposit_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    uid, _ = await find_user_by_chat(update.effective_chat.id)
    if not uid:
        await reply(update, "Bạn cần liên kết tài khoản trước khi nạp tiền. Bấm <b>Liên kết</b>.", reply_markup=main_menu())
        return ConversationHandler.END
    await reply(update, f"Nhập <b>số tiền</b> muốn nạp (tối thiểu {vnd(MIN_DEPOSIT)}), ví dụ <code>50000</code>.\nGõ /huy để thoát.")
    return DEP_AMOUNT


async def deposit_amount(update: Update, context: ContextTypes.DEFAULT_TYPE):
    raw = (update.message.text or "").replace(".", "").replace(",", "").strip()
    if not raw.isdigit() or int(raw) < MIN_DEPOSIT:
        await reply(update, f"Số tiền không hợp lệ. Nhập số nguyên từ {vnd(MIN_DEPOSIT)} trở lên.")
        return DEP_AMOUNT
    amount = int(raw)
    chat_id = update.effective_chat.id
    uid, data = await find_user_by_chat(chat_id)
    if not uid:
        await reply(update, "Tài khoản chưa liên kết. Bấm <b>Liên kết</b> rồi thử lại.")
        return ConversationHandler.END

    content = deposit_content(amount, chat_id)
    dep_ref = db.collection("deposits").document()
    await asyncio.to_thread(lambda: dep_ref.set({
        "uid": uid,
        "username": data.get("username") or "",
        "telegramChatId": str(chat_id),
        "type": "bank",
        "source": "telegram-bot",
        "faceValue": amount,
        "creditedAmount": amount,
        "transferContent": content,
        "status": "Chờ duyệt",
        "createdAt": firestore.SERVER_TIMESTAMP,
    }))

    await reply(update,
        "<b>Thông tin chuyển khoản</b>\n"
        f"Ngân hàng: <b>{esc(BANK_NAME)}</b>\n"
        f"Số tài khoản: <code>{esc(BANK_ACCOUNT)}</code>\n"
        f"Chủ tài khoản: <b>{esc(BANK_HOLDER)}</b>\n"
        f"Số tiền: <b>{vnd(amount)}</b>\n"
        f"Nội dung: <code>{esc(content)}</code>\n"
        f"Mã đơn: <code>{esc(dep_ref.id)}</code>\n\n"
        "Chuyển <b>đúng số tiền và đúng nội dung</b>. Khi admin xác nhận, số dư sẽ được cộng và bạn sẽ nhận thông báo.",
        reply_markup=main_menu())

    await notify_admins(context,
        "🔔 <b>Yêu cầu nạp tiền mới</b>\n"
        f"Mã đơn: <code>{esc(dep_ref.id)}</code>\n"
        f"Username: @{esc(data.get('username') or '—')}\n"
        f"Telegram ID: <code>{chat_id}</code>\n"
        f"Số tiền: <b>{vnd(amount)}</b>\n"
        f"Nội dung CK: <code>{esc(content)}</code>\n"
        f"Lúc: {now_vn()}\n\n"
        f"Duyệt: <code>/duyet {dep_ref.id}</code>\nTừ chối: <code>/tuchoi {dep_ref.id} lý do</code>")
    return ConversationHandler.END


# ============================== ĐẶT HÀNG ==============================
async def order_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    uid, data = await find_user_by_chat(update.effective_chat.id)
    if not uid:
        await reply(update, "Bạn cần liên kết tài khoản trước khi đặt hàng.", reply_markup=main_menu())
        return ConversationHandler.END
    context.user_data["order"] = {"uid": uid}
    await reply(update, "Nhập <b>mã dịch vụ</b> (lấy trên trang Dịch vụ của web).\nGõ /huy để thoát.")
    return ORD_SERVICE


async def order_service(update: Update, context: ContextTypes.DEFAULT_TYPE):
    sid = (update.message.text or "").strip()
    svc = await asyncio.to_thread(lambda: db.collection("services").document(sid).get())
    if not svc.exists:
        await reply(update, "Không tìm thấy dịch vụ. Nhập lại mã dịch vụ.")
        return ORD_SERVICE
    s = svc.to_dict() or {}
    if s.get("active") is False:
        await reply(update, "Dịch vụ này đang tạm ngừng. Chọn dịch vụ khác.")
        return ORD_SERVICE
    context.user_data["order"].update({
        "serviceId": sid,
        "serviceName": s.get("name", sid),
        "pricePer1000": float(s.get("pricePer1000") or 0),
        "min": int(s.get("min") or 1),
        "max": int(s.get("max") or 1000000),
    })
    o = context.user_data["order"]
    await reply(update, f"Dịch vụ: <b>{esc(o['serviceName'])}</b>\nSố lượng từ {o['min']} đến {o['max']}.\nNhập <b>link</b> cần chạy:")
    return ORD_LINK


async def order_link(update: Update, context: ContextTypes.DEFAULT_TYPE):
    link = (update.message.text or "").strip()
    if not link.startswith(("http://", "https://")):
        await reply(update, "Link phải bắt đầu bằng https://. Nhập lại.")
        return ORD_LINK
    context.user_data["order"]["link"] = link
    o = context.user_data["order"]
    await reply(update, f"Nhập <b>số lượng</b> ({o['min']} - {o['max']}):")
    return ORD_QTY


async def order_qty(update: Update, context: ContextTypes.DEFAULT_TYPE):
    raw = (update.message.text or "").strip()
    o = context.user_data["order"]
    if not raw.isdigit() or not (o["min"] <= int(raw) <= o["max"]):
        await reply(update, f"Số lượng không hợp lệ. Nhập số từ {o['min']} đến {o['max']}.")
        return ORD_QTY
    qty = int(raw)
    total = round(o["pricePer1000"] * qty / 1000)
    o["quantity"] = qty
    o["totalPrice"] = total
    if total <= 0:
        await reply(update, "Dịch vụ này chưa có giá trên bot. Liên hệ admin.")
        return ConversationHandler.END
    await reply(update,
        "<b>Xác nhận đơn</b>\n"
        f"Dịch vụ: {esc(o['serviceName'])}\nLink: {esc(o['link'])}\n"
        f"Số lượng: {qty}\nThành tiền: <b>{vnd(total)}</b>",
        reply_markup=InlineKeyboardMarkup([[
            InlineKeyboardButton("✅ Đặt đơn", callback_data="ord:yes"),
            InlineKeyboardButton("❌ Hủy", callback_data="ord:no"),
        ]]))
    return ORD_CONFIRM


async def order_confirm(update: Update, context: ContextTypes.DEFAULT_TYPE):
    q = update.callback_query
    await q.answer()
    if q.data == "ord:no":
        context.user_data.pop("order", None)
        await q.edit_message_text("Đã hủy đơn.")
        return ConversationHandler.END

    o = context.user_data.pop("order", None)
    if not o:
        await q.edit_message_text("Phiên đặt đơn đã hết hạn. Bấm /dathang để làm lại.")
        return ConversationHandler.END

    order_ref = db.collection("orders").document()
    user_ref = db.collection("users").document(o["uid"])

    @firestore.transactional
    def place(transaction):
        snap = user_ref.get(transaction=transaction)
        balance = float((snap.to_dict() or {}).get("balance") or 0)
        if balance < o["totalPrice"]:
            raise ValueError(f"Số dư không đủ (hiện {vnd(balance)}, cần {vnd(o['totalPrice'])})")
        new_balance = balance - o["totalPrice"]
        transaction.update(user_ref, {"balance": new_balance, "updatedAt": firestore.SERVER_TIMESTAMP})
        transaction.set(order_ref, {
            "uid": o["uid"], "serviceId": o["serviceId"], "serviceName": o["serviceName"],
            "link": o["link"], "quantity": o["quantity"], "totalPrice": o["totalPrice"],
            "status": "Chờ xử lý", "source": "telegram-bot", "createdAt": firestore.SERVER_TIMESTAMP,
        })
        transaction.set(db.collection("balance_logs").document(), {
            "uid": o["uid"], "amount": -o["totalPrice"], "type": "debit",
            "reason": f"Đơn {order_ref.id} (bot)", "oldBalance": balance, "newBalance": new_balance,
            "adminAction": "bot_order", "createdAt": firestore.SERVER_TIMESTAMP,
        })
        return balance, new_balance

    try:
        old, new = await asyncio.to_thread(lambda: place(db.transaction()))
    except ValueError as e:
        await q.edit_message_text(f"❌ {esc(e)}", parse_mode=ParseMode.HTML)
        return ConversationHandler.END

    await q.edit_message_text(
        f"✅ Đã đặt đơn <code>{esc(order_ref.id)}</code>\n"
        f"Trừ {vnd(o['totalPrice'])}, số dư còn {vnd(new)}\nLúc: {now_vn()}",
        parse_mode=ParseMode.HTML, reply_markup=main_menu())
    await notify_admins(context,
        "🛒 <b>Đơn hàng mới từ bot</b>\n"
        f"Mã đơn: <code>{esc(order_ref.id)}</code>\n"
        f"Dịch vụ: {esc(o['serviceName'])} (<code>{esc(o['serviceId'])}</code>)\n"
        f"Link: {esc(o['link'])}\nSố lượng: {o['quantity']}\nThành tiền: {vnd(o['totalPrice'])}\n"
        f"Lúc: {now_vn()}")
    return ConversationHandler.END


# ============================== ADMIN: DUYỆT NẠP ==============================
async def cmd_duyet(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user.id):
        return await reply(update, "Bạn không có quyền dùng lệnh này.")
    parts = (update.message.text or "").split()
    if len(parts) < 2:
        return await reply(update, "Cú pháp: /duyet MÃ_ĐƠN [số_tiền]")
    dep_id = parts[1]
    custom = int(parts[2]) if len(parts) > 2 and parts[2].isdigit() else None

    dep_ref = db.collection("deposits").document(dep_id)

    @firestore.transactional
    def approve(transaction):
        snap = dep_ref.get(transaction=transaction)
        if not snap.exists:
            raise ValueError("Không tìm thấy đơn nạp")
        d = snap.to_dict() or {}
        if d.get("status") in ("Thành công", "Đã duyệt"):
            raise ValueError("Đơn này đã duyệt trước đó")
        amount = custom or int(d.get("creditedAmount") or d.get("faceValue") or 0)
        if amount <= 0:
            raise ValueError("Số tiền không hợp lệ")
        user_ref = db.collection("users").document(d["uid"])
        user = user_ref.get(transaction=transaction).to_dict() or {}
        old = float(user.get("balance") or 0)
        new = old + amount
        transaction.update(dep_ref, {"status": "Thành công", "creditedAmount": amount,
                                     "approvedAt": firestore.SERVER_TIMESTAMP, "approvedBy": str(update.effective_user.id)})
        transaction.update(user_ref, {"balance": new, "updatedAt": firestore.SERVER_TIMESTAMP})
        transaction.set(db.collection("balance_logs").document(), {
            "uid": d["uid"], "amount": amount, "type": "credit", "reason": f"Nạp tiền {dep_id} (bot)",
            "oldBalance": old, "newBalance": new, "adminAction": "bot_approve", "depositId": dep_id,
            "createdAt": firestore.SERVER_TIMESTAMP})
        return d, amount, old, new

    try:
        d, amount, old, new = await asyncio.to_thread(lambda: approve(db.transaction()))
    except ValueError as e:
        return await reply(update, f"❌ {esc(e)}")

    await reply(update, f"✅ Đã duyệt <code>{esc(dep_id)}</code>: +{vnd(amount)}. Số dư: {vnd(old)} → {vnd(new)}")
    chat = d.get("telegramChatId")
    if chat:
        try:
            await context.bot.send_message(int(chat),
                f"✅ <b>Nạp tiền thành công</b>\nMã đơn: <code>{esc(dep_id)}</code>\n"
                f"Đã cộng: <b>{vnd(amount)}</b>\nSố dư mới: <b>{vnd(new)}</b>\nLúc: {now_vn()}",
                parse_mode=ParseMode.HTML)
        except Exception as e:
            log.warning("Không báo được khách %s: %s", chat, e)


async def cmd_tuchoi(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user.id):
        return await reply(update, "Bạn không có quyền dùng lệnh này.")
    parts = (update.message.text or "").split(maxsplit=2)
    if len(parts) < 2:
        return await reply(update, "Cú pháp: /tuchoi MÃ_ĐƠN [lý do]")
    dep_id = parts[1]
    reason = parts[2] if len(parts) > 2 else "Không hợp lệ"
    ref = db.collection("deposits").document(dep_id)
    snap = await asyncio.to_thread(ref.get)
    if not snap.exists:
        return await reply(update, "Không tìm thấy đơn nạp.")
    d = snap.to_dict() or {}
    if d.get("status") in ("Thành công", "Đã duyệt"):
        return await reply(update, "Đơn đã duyệt, không thể từ chối.")
    await asyncio.to_thread(lambda: ref.update({"status": "Từ chối", "rejectReason": reason,
                                                 "rejectedAt": firestore.SERVER_TIMESTAMP}))
    await reply(update, f"🚫 Đã từ chối <code>{esc(dep_id)}</code>. Lý do: {esc(reason)}")
    if d.get("telegramChatId"):
        try:
            await context.bot.send_message(int(d["telegramChatId"]),
                f"🚫 Đơn nạp <code>{esc(dep_id)}</code> không được duyệt.\nLý do: {esc(reason)}",
                parse_mode=ParseMode.HTML)
        except Exception as e:
            log.warning("Không báo được khách: %s", e)


# ============================== ADMIN: QUẢN LÝ ADMIN ==============================
async def cmd_themadmin(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_owner(update.effective_user.id):
        return await reply(update, "Chỉ chủ bot mới thêm admin.")
    parts = (update.message.text or "").split()
    if len(parts) < 2 or not parts[1].isdigit():
        return await reply(update, "Cú pháp: /themadmin TELEGRAM_ID (số)")
    new_id = parts[1]
    await asyncio.to_thread(lambda: db.collection("bot_admins").document(new_id).set(
        {"addedBy": str(update.effective_user.id), "addedAt": firestore.SERVER_TIMESTAMP}))
    await reply(update, f"✅ Đã thêm admin <code>{esc(new_id)}</code>.")


async def cmd_xoaadmin(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_owner(update.effective_user.id):
        return await reply(update, "Chỉ chủ bot mới xóa admin.")
    parts = (update.message.text or "").split()
    if len(parts) < 2 or not parts[1].isdigit():
        return await reply(update, "Cú pháp: /xoaadmin TELEGRAM_ID (số)")
    target = int(parts[1])
    if target in OWNER_IDS:
        return await reply(update, "Không thể xóa chủ bot (đặt trong OWNER_IDS).")
    await asyncio.to_thread(lambda: db.collection("bot_admins").document(str(target)).delete())
    await reply(update, f"🗑️ Đã xóa admin <code>{target}</code>.")


async def cmd_dsadmin(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user.id):
        return await reply(update, "Bạn không có quyền dùng lệnh này.")
    owners = "\n".join(f"• <code>{i}</code> (chủ bot)" for i in sorted(OWNER_IDS)) or "—"
    extra = [d.id for d in await asyncio.to_thread(lambda: list(db.collection("bot_admins").stream()))]
    extra_txt = "\n".join(f"• <code>{esc(i)}</code>" for i in extra) or "—"
    await reply(update, f"<b>Chủ bot</b>\n{owners}\n\n<b>Admin</b>\n{extra_txt}")


# ============================== ADMIN: BROADCAST ==============================
async def bc_start(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user.id):
        await reply(update, "Bạn không có quyền dùng lệnh này.")
        return ConversationHandler.END
    await reply(update, "Gửi thông báo đến đâu?", reply_markup=InlineKeyboardMarkup([
        [InlineKeyboardButton("👥 Nhóm", callback_data="bc:group")],
        [InlineKeyboardButton("📣 Tất cả người dùng đã liên kết", callback_data="bc:users")],
        [InlineKeyboardButton("🌐 Cả nhóm và người dùng", callback_data="bc:all")],
        [InlineKeyboardButton("❌ Hủy", callback_data="bc:cancel")],
    ]))
    return BC_TARGET


async def bc_target(update: Update, context: ContextTypes.DEFAULT_TYPE):
    q = update.callback_query
    await q.answer()
    if q.data == "bc:cancel":
        await q.edit_message_text("Đã hủy.")
        return ConversationHandler.END
    context.user_data["bc_target"] = q.data.split(":", 1)[1]
    await q.edit_message_text("Nhập <b>nội dung thông báo</b> (có thể dùng HTML cơ bản: &lt;b&gt;, &lt;i&gt;).\nGõ /huy để thoát.",
                              parse_mode=ParseMode.HTML)
    return BC_MESSAGE


async def bc_message(update: Update, context: ContextTypes.DEFAULT_TYPE):
    text = (update.message.text or "").strip()
    if not text:
        await reply(update, "Nội dung trống. Nhập lại.")
        return BC_MESSAGE
    context.user_data["bc_text"] = text
    target = context.user_data["bc_target"]
    names = {"group": "Nhóm", "users": "Tất cả người dùng đã liên kết", "all": "Nhóm và người dùng"}
    await reply(update,
        f"<b>Xem trước</b> (gửi tới: {names[target]})\n\n{text}\n\nXác nhận gửi?",
        reply_markup=InlineKeyboardMarkup([[
            InlineKeyboardButton("🚀 Gửi ngay", callback_data="bcc:yes"),
            InlineKeyboardButton("❌ Hủy", callback_data="bcc:no"),
        ]]))
    return BC_CONFIRM


async def bc_confirm(update: Update, context: ContextTypes.DEFAULT_TYPE):
    q = update.callback_query
    await q.answer()
    if q.data == "bcc:no":
        context.user_data.clear()
        await q.edit_message_text("Đã hủy gửi thông báo.")
        return ConversationHandler.END

    target = context.user_data.pop("bc_target", None)
    text = context.user_data.pop("bc_text", None)
    if not target or not text:
        await q.edit_message_text("Phiên đã hết hạn. Bấm /broadcast để làm lại.")
        return ConversationHandler.END

    await q.edit_message_text("Đang gửi... (có thể mất vài phút với danh sách lớn)")
    ok, fail = 0, 0
    if target in ("group", "all"):
        if GROUP_CHAT_ID:
            try:
                await context.bot.send_message(int(GROUP_CHAT_ID), text, parse_mode=ParseMode.HTML)
                ok += 1
            except Exception as e:
                log.warning("Gửi nhóm lỗi: %s", e)
                fail += 1
        else:
            fail += 1

    if target in ("users", "all"):
        # Lấy mọi tài khoản có chat Telegram đã liên kết (chuỗi không rỗng)
        docs = await asyncio.to_thread(lambda: list(
            db.collection("users").where("telegramChatId", ">", "").stream()))
        seen = set()
        for doc in docs:
            chat = (doc.to_dict() or {}).get("telegramChatId")
            if not chat or chat in seen:
                continue
            seen.add(chat)
            try:
                await context.bot.send_message(int(chat), text, parse_mode=ParseMode.HTML)
                ok += 1
            except Exception:
                fail += 1
            await asyncio.sleep(0.05)  # tránh vượt giới hạn gửi của Telegram

    await q.message.reply_text(f"✅ Hoàn tất. Thành công: {ok}, lỗi: {fail}.")
    return ConversationHandler.END


# ============================== ADMIN: THỐNG KÊ, KHÓA TÀI KHOẢN ==============================
async def cmd_thongke(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user.id):
        return await reply(update, "Bạn không có quyền dùng lệnh này.")

    def stats():
        users = list(db.collection("users").stream())
        linked = sum(1 for u in users if (u.to_dict() or {}).get("telegramChatId"))
        pending = len(list(db.collection("deposits").where("status", "==", "Chờ duyệt").stream()))
        return len(users), linked, pending
    total, linked, pending = await asyncio.to_thread(stats)
    await reply(update, f"<b>Thống kê</b>\nTổng tài khoản: {total}\nĐã liên kết Telegram: {linked}\n"
                        f"Đơn nạp chờ duyệt: {pending}\nLúc: {now_vn()}")


async def cmd_ban(update: Update, context: ContextTypes.DEFAULT_TYPE):
    if not is_admin(update.effective_user.id):
        return await reply(update, "Bạn không có quyền dùng lệnh này.")
    parts = (update.message.text or "").split()
    if len(parts) < 2 or not parts[1].isdigit():
        return await reply(update, "Cú pháp: /ban TELEGRAM_ID hoặc /unban TELEGRAM_ID")
    uid, _ = await find_user_by_chat(int(parts[1]))
    if not uid:
        return await reply(update, "Không tìm thấy tài khoản liên kết với ID này.")
    banned = (parts[0] == "/ban")
    await asyncio.to_thread(lambda: db.collection("users").document(uid).set({"isBanned": banned}, merge=True))
    await reply(update, f"{'🔒 Đã khóa' if banned else '🔓 Đã mở khóa'} tài khoản <code>{uid}</code>.")


# ============================== HỦY & LỖI ==============================
async def cancel(update: Update, context: ContextTypes.DEFAULT_TYPE):
    context.user_data.clear()
    await reply(update, "Đã hủy thao tác.", reply_markup=main_menu())
    return ConversationHandler.END


async def on_menu_button(update: Update, context: ContextTypes.DEFAULT_TYPE):
    """Nút trên menu chính (không phải hội thoại)."""
    q = update.callback_query
    await q.answer()
    action = q.data.split(":", 1)[1]
    if action == "sodu":
        return await show_balance(update, context)
    if action == "donhang":
        return await show_orders(update, context)
    if action == "huyxacthuc":
        return await unlink(update, context)


async def on_error(update: object, context: ContextTypes.DEFAULT_TYPE):
    log.exception("Lỗi khi xử lý cập nhật: %s", context.error)


# ============================== KHỞI ĐỘNG ==============================
def build_app() -> Application:
    persistence = PicklePersistence(filepath="shop_bot_state.pickle")  # giữ trạng thái hội thoại khi khởi động lại
    app = Application.builder().token(BOT_TOKEN).persistence(persistence).build()

    text = filters.TEXT & ~filters.COMMAND
    app.add_handler(ConversationHandler(
        entry_points=[CommandHandler("naptien", deposit_start), CallbackQueryHandler(deposit_start, pattern=r"^m:naptien$")],
        states={DEP_AMOUNT: [MessageHandler(text, deposit_amount)]},
        fallbacks=[CommandHandler("huy", cancel)], name="naptien", persistent=True,
    ))
    app.add_handler(ConversationHandler(
        entry_points=[CommandHandler("dathang", order_start), CallbackQueryHandler(order_start, pattern=r"^m:dathang$")],
        states={
            ORD_SERVICE: [MessageHandler(text, order_service)],
            ORD_LINK: [MessageHandler(text, order_link)],
            ORD_QTY: [MessageHandler(text, order_qty)],
            ORD_CONFIRM: [CallbackQueryHandler(order_confirm, pattern=r"^ord:")],
        },
        fallbacks=[CommandHandler("huy", cancel)], name="dathang", persistent=True,
    ))
    app.add_handler(ConversationHandler(
        entry_points=[CommandHandler("xacthuc", link_start), CallbackQueryHandler(link_start, pattern=r"^m:xacthuc$")],
        states={LINK_KEY: [MessageHandler(text, link_key)]},
        fallbacks=[CommandHandler("huy", cancel)], name="xacthuc", persistent=True,
    ))
    app.add_handler(ConversationHandler(
        entry_points=[CommandHandler("broadcast", bc_start)],
        states={
            BC_TARGET: [CallbackQueryHandler(bc_target, pattern=r"^bc:")],
            BC_MESSAGE: [MessageHandler(text, bc_message)],
            BC_CONFIRM: [CallbackQueryHandler(bc_confirm, pattern=r"^bcc:")],
        },
        fallbacks=[CommandHandler("huy", cancel)], name="broadcast", persistent=True,
    ))

    app.add_handler(CommandHandler("start", cmd_start))
    app.add_handler(CommandHandler("menu", cmd_menu))
    app.add_handler(CommandHandler("help", cmd_help))
    app.add_handler(CommandHandler("sodu", show_balance))
    app.add_handler(CommandHandler("donhang", show_orders))
    app.add_handler(CommandHandler("huyxacthuc", unlink))
    app.add_handler(CommandHandler("duyet", cmd_duyet))
    app.add_handler(CommandHandler("tuchoi", cmd_tuchoi))
    app.add_handler(CommandHandler("themadmin", cmd_themadmin))
    app.add_handler(CommandHandler("xoaadmin", cmd_xoaadmin))
    app.add_handler(CommandHandler("dsadmin", cmd_dsadmin))
    app.add_handler(CommandHandler("thongke", cmd_thongke))
    app.add_handler(CommandHandler("ban", cmd_ban))
    app.add_handler(CommandHandler("unban", cmd_ban))
    app.add_handler(CommandHandler("huy", cancel))
    app.add_handler(CallbackQueryHandler(on_menu_button, pattern=r"^m:(sodu|donhang|huyxacthuc)$"))
    app.add_error_handler(on_error)
    return app


def main():
    global db
    if not BOT_TOKEN or not TOKEN_RE.match(BOT_TOKEN):
        raise SystemExit("Thiếu hoặc sai BOT_TOKEN trong biến môi trường Railway")
    if not OWNER_IDS:
        raise SystemExit("Thiếu OWNER_IDS trong biến môi trường Railway")
    if not FIREBASE_JSON:
        raise SystemExit("Thiếu FIREBASE_SERVICE_ACCOUNT_JSON trong biến môi trường Railway")
    db = init_firebase()
    for admin_id in EXTRA_ADMIN_IDS:
        ref = db.collection("bot_admins").document(str(admin_id))
        if not ref.get().exists:
            ref.set({"addedBy": "env", "addedAt": firestore.SERVER_TIMESTAMP})
    log.info("Đã kết nối Firebase. Chủ bot: %s. Bot đang chạy...", ", ".join(map(str, sorted(OWNER_IDS))))
    build_app().run_polling(allowed_updates=Update.ALL_TYPES)


if __name__ == "__main__":
    main()
