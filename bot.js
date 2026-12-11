// bot.js - Bot Telegram riêng cho khách TDMS1VN (Node.js, Telegraf, firebase-admin)
// Người dùng: menu, liên kết, số dư, đơn hàng, đặt hàng theo menu, nạp chuyển khoản, redeem code, từ khóa.
// Admin: cộng/trừ tiền, ban/unban, tạo/xóa code, từ khóa, bạch từ (VIP), broadcast, duyệt nạp, quản lý admin.
const { Telegraf, Markup, session } = require('telegraf');
const admin = require('firebase-admin');
const crypto = require('crypto');

// ============================== CẤU HÌNH (biến môi trường) ==============================
const env = process.env;
const BOT_TOKEN = (env.BOT_TOKEN || '').trim();
const TOKEN_RE = /^\d{6,}:[A-Za-z0-9_-]{25,}$/;
const KEY_RE = /^TDMS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;
const parseIds = raw => new Set((raw || '').split(/[,\s;]+/).filter(x => /^-?\d+$/.test(x)).map(Number));
const OWNER_IDS = parseIds(env.OWNER_IDS);
const EXTRA_ADMIN_IDS = parseIds(env.EXTRA_ADMIN_IDS);
const BANK_NAME = (env.BANK_NAME || 'MB Bank').trim();
const BANK_ACCOUNT = (env.BANK_ACCOUNT || '').trim();
const BANK_HOLDER = (env.BANK_HOLDER || '').trim();
const MIN_DEPOSIT = Number(env.MIN_DEPOSIT || 10000);
const SHOP_API_URL = (env.SHOP_API_URL || '').replace(/\/$/, '');   // ví dụ https://tdms1vnback-...railway.app
const BOT_API_SECRET = (env.BOT_API_SECRET || '').trim();

// ============================== FIREBASE ==============================
function initFirebase() {
  const raw = (env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) throw new Error('Thiếu FIREBASE_SERVICE_ACCOUNT_JSON');
  let cred;
  try { cred = JSON.parse(raw); }
  catch (e) {
    try { cred = JSON.parse(raw.replace(/\r?\n/g, '\\n')); }
    catch (e2) { throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON không phải JSON hợp lệ: ' + e2.message); }
  }
  admin.initializeApp({ credential: admin.credential.cert(cred) });
  return admin.firestore();
}
const db = initFirebase();
const FV = admin.firestore.FieldValue;
const DEL = FV.delete();

// ============================== TIỆN ÍCH ==============================
const vnd = n => `${Math.round(Number(n) || 0).toLocaleString('vi-VN')}đ`;
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const nowVn = () => new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
const sleep = ms => new Promise(r => setTimeout(r, ms));
const randCode = () => Array.from({ length: 8 }, () => 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'[crypto.randomInt(32)]).join('');
const depositContent = (amount, chatId) => (amount % 1000 === 0 ? `${amount / 1000}K${chatId}` : `${amount}${chatId}`);

// Nhận cả "@username" và "123456" (ID). Trả về {id, username} hoặc null.
function parseTarget(raw) {
  const t = String(raw || '').trim();
  if (/^\d+$/.test(t)) return { id: t, username: null };
  const u = t.replace(/^@/, '').toLowerCase();
  return /^[a-z0-9_]{3,}$/.test(u) ? { id: null, username: u } : null;
}

async function findUserByChat(chatId) {
  const s = await db.collection('users').where('telegramChatId', '==', String(chatId)).limit(1).get();
  return s.empty ? null : { uid: s.docs[0].id, ref: s.docs[0].ref, ...s.docs[0].data() };
}
// Tìm tài khoản web theo ID Telegram hoặc username
// ----- Tài khoản Telegram: không cần liên kết web -----
// Khách chưa liên kết được định danh bằng tài khoản tg_<telegramId> (số dư riêng, đơn riêng).
async function botUser(from) {
  const linked = await findUserByChat(from.id);
  if (linked) return linked;
  const uid = `tg_${from.id}`;
  const ref = db.collection('users').doc(uid);
  await db.runTransaction(async tx => {
    const s = await tx.get(ref);
    if (!s.exists) {
      tx.set(ref, { uid, balance: 0, telegramChatId: String(from.id), username: from.username || '', telegramOnly: true, createdAt: FV.serverTimestamp() });
    } else if (!(s.data() || {}).telegramChatId) {
      tx.update(ref, { telegramChatId: String(from.id) });
    }
  });
  return { uid, ref, ...((await ref.get()).data() || {}) };
}

// Khi khách liên kết web: chuyển số dư và đơn/nạp từ tài khoản tg_ sang tài khoản web
async function mergeTgWallet(webUid, chatId) {
  const tgUid = `tg_${chatId}`;
  const tgRef = db.collection('users').doc(tgUid);
  const tg = await tgRef.get();
  if (!tg.exists) return;
  const webRef = db.collection('users').doc(webUid);
  await db.runTransaction(async tx => {
    const t = await tx.get(tgRef);
    const w = await tx.get(webRef);
    const add = Number((t.data() || {}).balance || 0);
    if (add > 0) {
      tx.update(webRef, { balance: Number((w.data() || {}).balance || 0) + add, updatedAt: FV.serverTimestamp() });
      tx.set(db.collection('balance_logs').doc(), { uid: webUid, amount: add, type: 'credit', reason: 'Chuyển số dư từ tài khoản Telegram',
        oldBalance: Number((w.data() || {}).balance || 0), newBalance: Number((w.data() || {}).balance || 0) + add,
        adminAction: 'tg_merge', createdAt: FV.serverTimestamp() });
    }
    tx.update(tgRef, { balance: 0, telegramChatId: DEL, mergedInto: webUid, mergedAt: FV.serverTimestamp() });
  });
  for (const col of ['orders', 'deposits']) {
    const snap = await db.collection(col).where('uid', '==', tgUid).get();
    let batch = db.batch(), n = 0;
    for (const d of snap.docs) {
      batch.update(d.ref, { uid: webUid });
      if (++n % 400 === 0) { await batch.commit(); batch = db.batch(); }
    }
    await batch.commit();
  }
}

async function findUserByTarget(t) {
  if (t.id) return findUserByChat(t.id);
  const s = await db.collection('users').where('username', '==', t.username).limit(1).get();
  if (s.empty) {
    const s2 = await db.collection('users').where('usernameLower', '==', t.username).limit(1).get();
    return s2.empty ? null : { uid: s2.docs[0].id, ref: s2.docs[0].ref, ...s2.docs[0].data() };
  }
  return { uid: s.docs[0].id, ref: s.docs[0].ref, ...s.docs[0].data() };
}

async function adminIdSet() {
  const s = await db.collection('bot_admins').get();
  const set = new Set([...OWNER_IDS, ...EXTRA_ADMIN_IDS]);
  s.docs.forEach(d => set.add(Number(d.id)));
  return set;
}
const isOwner = id => OWNER_IDS.has(id);
async function isAdmin(id) { return (await adminIdSet()).has(id); }

async function notifyAdmins(telegram, text) {
  for (const id of await adminIdSet()) {
    try { await telegram.sendMessage(id, text, { parse_mode: 'HTML' }); }
    catch (e) { console.warn('Không gửi được cho admin', id, e.description || e.message); }
  }
}

// ============================== BOT & MIDDLEWARE ==============================
if (!TOKEN_RE.test(BOT_TOKEN)) throw new Error('BOT_TOKEN thiếu hoặc sai định dạng');
if (OWNER_IDS.size === 0) throw new Error('Thiếu OWNER_IDS');
const bot = new Telegraf(BOT_TOKEN);
bot.use(session());

// 1) Ghi nhớ nhóm mà bot đang ở trong (để broadcast đúng nhóm)
bot.use(async (ctx, next) => {
  const c = ctx.chat;
  if (c && (c.type === 'group' || c.type === 'supergroup')) {
    await db.collection('bot_groups').doc(String(c.id)).set({ title: c.title || '', updatedAt: FV.serverTimestamp() }, { merge: true });
  }
  return next();
});

// 2) Chặn người bị ban (theo ID hoặc username): không trả lời gì
bot.use(async (ctx, next) => {
  const from = ctx.from;
  if (!from) return next();
  const byId = await db.collection('bot_banned').doc(String(from.id)).get();
  const byName = from.username ? await db.collection('bot_banned').doc('@' + from.username.toLowerCase()).get() : null;
  if (byId.exists || (byName && byName.exists)) return;
  return next();
});

// ============================== CHÀO BẠCH TỪ (VIP) ==============================
async function vipGreeting(ctx) {
  const from = ctx.from;
  const byId = await db.collection('bot_vip').doc(String(from.id)).get();
  const byName = from.username ? await db.collection('bot_vip').doc('@' + from.username.toLowerCase()).get() : null;
  if (!byId.exists && !(byName && byName.exists)) return false;
  const name = esc(from.first_name || from.username || 'Chủ tịch');
  await ctx.reply(`Kính chào <b>Chủ tịch ${name}</b>! 🙏\nRất hân hạnh được phục vụ ngài. Mọi nhu cầu xin cứ dặn, TDMS1VN luôn sẵn sàng.`, { parse_mode: 'HTML' });
  return true;
}

// ============================== MENU NGƯỜI DÙNG ==============================
const USER_MENU = Markup.inlineKeyboard([
  [Markup.button.callback('🛒 Đặt hàng', 'u:dathang'), Markup.button.callback('🧾 Đơn hàng', 'u:donhang')],
  [Markup.button.callback('💰 Số dư', 'u:sodu'), Markup.button.callback('➕ Nạp tiền', 'u:naptien')],
  [Markup.button.callback('🎁 Nhập code', 'u:redeem'), Markup.button.callback('🔗 Liên kết', 'u:xacthuc')],
  [Markup.button.callback('❌ Gỡ liên kết', 'u:huyxacthuc')],
]);

const ADMIN_MENU = Markup.inlineKeyboard([
  [Markup.button.callback('📊 Thống kê', 'a:thongke'), Markup.button.callback('📢 Broadcast', 'a:broadcast')],
  [Markup.button.callback('🎟 Tạo code', 'a:taocode'), Markup.button.callback('🧩 Từ khóa', 'a:tukhoa')],
  [Markup.button.callback('👑 Bạch từ', 'a:bachu'), Markup.button.callback('🔒 Ban', 'a:ban')],
  [Markup.button.callback('💳 Duyệt nạp', 'a:duyet'), Markup.button.callback('👥 Admin', 'a:admin')],
]);

const USER_HELP = [
  '<b>📋 Lệnh cho khách</b>',
  '/menu · mở menu',
  '/dathang · đặt đơn theo menu',
  '/donhang · 5 đơn gần nhất',
  '/sodu · xem số dư',
  '/naptien · nạp chuyển khoản',
  '/redeem MÃ · nhập mã nhận tiền',
  '/xacthuc · liên kết tài khoản web',
  '/huyxacthuc · gỡ liên kết',
  '/huy · hủy thao tác',
].join('\n');

const ADMIN_HELP = [
  '<b>🛠 Lệnh cho admin</b>',
  '/cong &lt;id|@user&gt; &lt;số_tiền&gt; · cộng tiền',
  '/tru &lt;id|@user&gt; &lt;số_tiền&gt; · trừ tiền',
  '/ban &lt;id|@user&gt; · /unban &lt;id|@user&gt;',
  '/taocode &lt;số_tiền&gt; &lt;số_lượt&gt; · tạo mã nhận tiền',
  '/xoacode &lt;MÃ&gt; · xóa mã',
  '/tukhoa &lt;từ_khóa&gt; &lt;nội_dung&gt; · tự động trả lời',
  '/xoatukhoa &lt;từ_khóa&gt;',
  '/bachu &lt;id|@user&gt; · /xoabachu &lt;id|@user&gt;',
  '/broadcast · gửi 📢 Thông báo',
  '/duyet &lt;MÃ_ĐƠN&gt; [số_tiền] · /tuchoi &lt;MÃ_ĐƠN&gt; [lý do]',
  '/thongke · thống kê',
  '/themadmin &lt;id&gt; · /xoaadmin &lt;id&gt; · /dsadmin (chủ bot)',
].join('\n');

bot.command(['start', 'menu'], async ctx => {
  await vipGreeting(ctx);
  return ctx.reply('<b>Chào mừng đến TDMS1VN</b>\nĐặt hàng, nạp tiền và theo dõi đơn ngay trên Telegram.\nChọn chức năng bên dưới:', { parse_mode: 'HTML', ...USER_MENU });
});
bot.command('lenh', ctx => ctx.reply(USER_HELP, { parse_mode: 'HTML' }));
bot.command('help', ctx => ctx.reply(USER_HELP, { parse_mode: 'HTML' }));
bot.command('admin', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  return ctx.reply('<b>Bảng điều khiển admin</b>', { parse_mode: 'HTML', ...ADMIN_MENU });
});
bot.command('lenhadmin', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  return ctx.reply(ADMIN_HELP, { parse_mode: 'HTML' });
});
bot.command('huy', ctx => { ctx.session = {}; return ctx.reply('Đã hủy thao tác.', USER_MENU); });

// ============================== SỐ DƯ, ĐƠN HÀNG, LIÊN KẾT ==============================
async function showBalance(ctx) {
  const u = await botUser(ctx.from);
  if (!u) return ctx.reply('Bạn chưa liên kết tài khoản. Bấm <b>🔗 Liên kết</b>.', { parse_mode: 'HTML', ...USER_MENU });
  return ctx.reply(`💰 Số dư hiện tại: <b>${vnd(u.balance)}</b>\nLúc: ${nowVn()}`, { parse_mode: 'HTML', ...USER_MENU });
}
bot.command('sodu', showBalance);

async function showOrders(ctx) {
  const u = await botUser(ctx.from);
  if (!u) return ctx.reply('Bạn chưa liên kết tài khoản.', USER_MENU);
  const s = await db.collection('orders').where('uid', '==', u.uid).limit(100).get();
  const rows = s.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0)).slice(0, 5);
  if (!rows.length) return ctx.reply('Bạn chưa có đơn hàng nào.', USER_MENU);
  const lines = rows.map(o => `• <code>${esc(o.id)}</code> · ${esc(o.serviceName || 'Dịch vụ')} · ${vnd(o.totalPrice)} · ${esc(o.status || '—')}`);
  return ctx.reply(`<b>5 đơn gần nhất</b>\n${lines.join('\n')}`, { parse_mode: 'HTML', ...USER_MENU });
}
bot.command('donhang', showOrders);

async function unlink(ctx) {
  const u = await findUserByChat(ctx.chat.id);
  if (!u) return ctx.reply('Tài khoản chưa liên kết.', USER_MENU);
  await u.ref.set({ telegramChatId: DEL, telegramLinkedAt: DEL, discordUserId: DEL, discordLinkedAt: DEL, tgKeyHash: DEL }, { merge: true });
  return ctx.reply('✅ Đã gỡ hoàn toàn liên kết. Dùng mã mới trên web để liên kết lại.', USER_MENU);
}
bot.command('huyxacthuc', unlink);

function startLink(ctx) { ctx.session = { step: 'link' }; return ctx.reply('Gửi mã liên kết (<code>TDMS-XXXX-XXXX-XXXX</code>) lấy trên trang Tài khoản.\nGõ /huy để thoát.', { parse_mode: 'HTML' }); }
bot.command('xacthuc', startLink);

async function handleLinkKey(ctx, text) {
  const key = text.trim().toUpperCase();
  if (!KEY_RE.test(key)) return ctx.reply('Mã không đúng định dạng. Thử lại hoặc gõ /huy.');
  const s = await db.collection('users').where('tgKeyHash', '==', sha256(key)).limit(1).get();
  if (s.empty) return ctx.reply('Mã không đúng hoặc đã đổi. Lấy mã mới trên trang Tài khoản.');
  const uid = s.docs[0].id, chatId = String(ctx.chat.id);
  await mergeTgWallet(uid, chatId);
  const dup = await db.collection('users').where('telegramChatId', '==', chatId).get();
  for (const d of dup.docs) if (d.id !== uid) await d.ref.set({ telegramChatId: DEL, telegramLinkedAt: DEL }, { merge: true });
  await db.collection('users').doc(uid).set({ telegramChatId: chatId, telegramLinkedAt: FV.serverTimestamp(), username: ctx.from.username || null, usernameLower: (ctx.from.username || '').toLowerCase() || null }, { merge: true });
  ctx.session = {};
  return ctx.reply('✅ Đã liên kết tài khoản. Bạn sẽ nhận thông báo nạp tiền và đơn hàng tại đây.', USER_MENU);
}

// ============================== NẠP CHUYỂN KHOẢN ==============================
function startDeposit(ctx) { ctx.session = { step: 'dep_amount' }; return ctx.reply(`Nhập <b>số tiền</b> muốn nạp (tối thiểu ${vnd(MIN_DEPOSIT)}), ví dụ <code>50000</code>.\nGõ /huy để thoát.`, { parse_mode: 'HTML' }); }
bot.command('naptien', async ctx => (await botUser(ctx.from)) ? startDeposit(ctx) : ctx.reply('Bạn có thể nạp ngay, không cần liên kết.', USER_MENU));

async function handleDepositAmount(ctx, text) {
  const raw = text.replace(/[.,\s]/g, '');
  if (!/^\d+$/.test(raw) || Number(raw) < MIN_DEPOSIT) return ctx.reply(`Số tiền không hợp lệ. Nhập số nguyên từ ${vnd(MIN_DEPOSIT)} trở lên.`);
  const amount = Number(raw), chatId = ctx.chat.id;
  const u = await botUser(ctx.from);
  if (!u) { ctx.session = {}; return ctx.reply('Tài khoản chưa liên kết.'); }
  const content = depositContent(amount, chatId);
  const ref = db.collection('deposits').doc();
  await ref.set({ uid: u.uid, username: u.username || ctx.from.username || '', telegramChatId: String(chatId), type: 'bank', source: 'telegram-bot',
    faceValue: amount, creditedAmount: amount, transferContent: content, status: 'Chờ duyệt', createdAt: FV.serverTimestamp() });
  ctx.session = {};
  await ctx.reply(
    '<b>Thông tin chuyển khoản</b>\n' +
    `Ngân hàng: <b>${esc(BANK_NAME)}</b>\nSố tài khoản: <code>${esc(BANK_ACCOUNT)}</code>\nChủ tài khoản: <b>${esc(BANK_HOLDER)}</b>\n` +
    `Số tiền: <b>${vnd(amount)}</b>\nNội dung: <code>${esc(content)}</code>\nMã đơn: <code>${esc(ref.id)}</code>\n\n` +
    'Chuyển <b>đúng số tiền và đúng nội dung</b>. Khi admin xác nhận, số dư sẽ được cộng và bạn sẽ nhận thông báo.',
    { parse_mode: 'HTML', ...USER_MENU });
  await notifyAdmins(bot.telegram,
    '🔔 <b>Yêu cầu nạp tiền mới</b>\n' +
    `Mã đơn: <code>${esc(ref.id)}</code>\nUsername: @${esc(u.username || ctx.from.username || '—')}\nTelegram ID: <code>${chatId}</code>\n` +
    `Số tiền: <b>${vnd(amount)}</b>\nNội dung CK: <code>${esc(content)}</code>\nLúc: ${nowVn()}\n\n` +
    `Duyệt: <code>/duyet ${esc(ref.id)}</code>\nTừ chối: <code>/tuchoi ${esc(ref.id)} lý do</code>`);
}

// ============================== ĐẶT HÀNG THEO MENU ==============================
// Danh mục dịch vụ lấy từ backend /api/services (cùng nguồn với web)
let svcCache = { at: 0, list: [] };
// Danh sách dịch vụ lấy từ backend (cùng nguồn với web): /api/services
async function loadServices() {
  if (Date.now() - svcCache.at < 120000 && svcCache.list.length) return svcCache.list;
  if (!SHOP_API_URL) return [];
  try {
    const r = await fetch(`${SHOP_API_URL}/api/services`, { headers: { Accept: 'application/json' } });
    const data = await r.json();
    svcCache = { at: Date.now(), list: (data.services || []).filter(x => x.service != null) };
  } catch (e) {
    console.warn('Không tải được dịch vụ:', e.message);
  }
  return svcCache.list;
}
const uniq = arr => [...new Set(arr.filter(Boolean))].sort((a, b) => a.localeCompare(b, 'vi'));
const PAGE = 8;

async function showPlatforms(ctx) {
  const svcs = await loadServices();
  const platforms = uniq(svcs.map(s => s.platform));
  if (!platforms.length) return ctx.reply('Hiện chưa có dịch vụ. Thử lại sau.', USER_MENU);
  const rows = platforms.map((p, i) => [Markup.button.callback(`📱 ${p}`, `o:p:${i}`)]);
  rows.push([Markup.button.callback('⚡ Nhập nhanh mã dịch vụ', 'o:quick')]);
  rows.push([Markup.button.callback('❌ Hủy', 'o:cancel')]);
  ctx.session = { nav: { platforms } };
  return ctx.reply('<b>🛒 Chọn nền tảng</b>', { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
}

async function showCategories(ctx, platform) {
  const svcs = (await loadServices()).filter(s => s.platform === platform);
  const cats = uniq(svcs.map(s => s.category));
  ctx.session.nav = { platform, categories: cats };
  const rows = cats.map((c, i) => [Markup.button.callback(`🗂 ${c || 'Khác'}`, `o:c:${i}`)]);
  rows.push([Markup.button.callback('⬅️ Quay lại', 'o:back:p')]);
  return ctx.editMessageText(`<b>${esc(platform)}</b>\nChọn phân loại:`, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
}

async function showServers(ctx, platform, category) {
  const svcs = (await loadServices()).filter(s => s.platform === platform && (s.category || '') === (category || ''));
  const servers = uniq(svcs.map(s => s.server));
  ctx.session.nav = { ...ctx.session.nav, category, servers };
  if (servers.length <= 1) return showServiceList(ctx, platform, category, servers[0] || null, 0);
  const rows = servers.map((sv, i) => [Markup.button.callback(`🖥 ${sv}`, `o:s:${i}`)]);
  rows.push([Markup.button.callback('⬅️ Quay lại', 'o:back:c')]);
  return ctx.editMessageText(`<b>${esc(platform)} · ${esc(category || 'Khác')}</b>\nChọn server:`, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
}

async function showServiceList(ctx, platform, category, server, page) {
  const svcs = (await loadServices()).filter(s => s.platform === platform && (s.category || '') === (category || '') && (server == null || s.server === server));
  ctx.session.nav = { ...ctx.session.nav, server, page, list: svcs.map(s => s.id) };
  const slice = svcs.slice(page * PAGE, page * PAGE + PAGE);
  const rows = slice.map(s => [Markup.button.callback(`${s.name} · ${vnd(Number(s.rate) * 1000)}/1.000`, `o:v:${s.service}`)]);
  const nav = [];
  if (page > 0) nav.push(Markup.button.callback('« Trước', `o:pg:${page - 1}`));
  if ((page + 1) * PAGE < svcs.length) nav.push(Markup.button.callback('Sau »', `o:pg:${page + 1}`));
  if (nav.length) rows.push(nav);
  rows.push([Markup.button.callback('⬅️ Quay lại', 'o:back:c')]);
  const title = `<b>${esc(platform)} · ${esc(category || 'Khác')}${server ? ' · ' + esc(server) : ''}</b>\nChọn dịch vụ:`;
  if (!slice.length) return ctx.editMessageText(title + '\n(Không có dịch vụ)', { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
  return ctx.editMessageText(title, { parse_mode: 'HTML', ...Markup.inlineKeyboard(rows) });
}

bot.command('dathang', async ctx => (await botUser(ctx.from)) ? showPlatforms(ctx) : ctx.reply('Đã sẵn sàng đặt hàng.', USER_MENU));

bot.action(/^o:/, async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const u = await botUser(ctx.from);
  if (!u) return ctx.reply('Bạn có thể nạp ngay, không cần liên kết.', USER_MENU);
  const parts = ctx.callbackQuery.data.split(':');   // o:<kind>:<arg>
  const kind = parts[1], arg = parts[2];
  const nav = ctx.session?.nav || {};
  if (kind === 'cancel') { ctx.session = {}; return ctx.editMessageText('Đã hủy.'); }
  if (kind === 'quick') { ctx.session = { step: 'ord_quick' }; return ctx.reply('Nhập <b>mã dịch vụ</b> (ví dụ <code>123</code>). Gõ /huy để thoát.', { parse_mode: 'HTML' }); }
  if (kind === 'p') return showCategories(ctx, nav.platforms?.[Number(arg)]);
  if (kind === 'c') return showServers(ctx, nav.platform, nav.categories?.[Number(arg)]);
  if (kind === 's') return showServiceList(ctx, nav.platform, nav.category, nav.servers?.[Number(arg)], 0);
  if (kind === 'pg') return showServiceList(ctx, nav.platform, nav.category, nav.server, Number(arg));
  if (kind === 'back') {
    if (arg === 'p') return showPlatforms(ctx);
    if (arg === 'c') return showCategories(ctx, nav.platform);
  }
  if (kind === 'v') return pickService(ctx, arg);
  if (kind === 'ok' || kind === 'no') return confirmOrder(ctx, kind === 'ok');
});

async function pickService(ctx, serviceId) {
  const d = (await loadServices()).find(x => String(x.service) === String(serviceId));
  if (!d) return ctx.reply('Dịch vụ này không còn khả dụng.', USER_MENU);
  ctx.session = { step: 'ord_link', order: {
    serviceId: Number(d.service), serviceName: d.name || String(d.service),
    rate: Number(d.rate || 0), min: Number(d.min || 1), max: Number(d.max || 1000000),
  } };
  const o = ctx.session.order;
  return ctx.reply(`Dịch vụ: <b>${esc(o.serviceName)}</b>\nĐơn giá: ${vnd(o.rate)}/đơn vị\nSố lượng: ${o.min} - ${o.max}\nNhập <b>link</b> cần chạy:`, { parse_mode: 'HTML' });
}

async function handleQuickService(ctx, text) {
  const id = text.trim();
  const found = (await loadServices()).find(x => String(x.service) === id);
  if (!found) return ctx.reply('Không tìm thấy mã dịch vụ. Nhập lại hoặc gõ /huy.');
  return pickService(ctx, id);
}

async function handleOrderLink(ctx, text) {
  const link = text.trim();
  if (!/^https?:\/\//.test(link)) return ctx.reply('Link phải bắt đầu bằng https://. Nhập lại.');
  ctx.session.order.link = link;
  ctx.session.step = 'ord_qty';
  return ctx.reply(`Nhập <b>số lượng</b> (${ctx.session.order.min} - ${ctx.session.order.max}):`, { parse_mode: 'HTML' });
}

async function handleOrderQty(ctx, text) {
  const o = ctx.session.order, raw = text.trim();
  if (!/^\d+$/.test(raw) || Number(raw) < o.min || Number(raw) > o.max) return ctx.reply(`Số lượng không hợp lệ. Nhập số từ ${o.min} đến ${o.max}.`);
  o.quantity = Number(raw);
  o.totalPrice = Math.round(o.rate * o.quantity);
  ctx.session.step = 'ord_confirm';
  return ctx.reply(`<b>Xác nhận đơn</b>\nDịch vụ: ${esc(o.serviceName)}\nLink: ${esc(o.link)}\nSố lượng: ${o.quantity}\nThành tiền: <b>${vnd(o.totalPrice)}</b>`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('✅ Đặt đơn', 'o:ok:1'), Markup.button.callback('❌ Hủy', 'o:no:1')]]) });
}

// Gửi yêu cầu đặt đơn sang backend (/api/bot/orders): backend gửi nhà cung cấp và xử lý hoàn tiền
async function confirmOrder(ctx, yes) {
  const o = ctx.session?.order;
  if (!yes || !o) { ctx.session = {}; return ctx.editMessageText('Đã hủy đơn.'); }
  if (!SHOP_API_URL || !BOT_API_SECRET) return ctx.editMessageText('Chưa cấu hình SHOP_API_URL hoặc BOT_API_SECRET trên Railway.');
  ctx.session = {};
  try {
    const r = await fetch(`${SHOP_API_URL}/api/bot/orders`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-bot-secret': BOT_API_SECRET },
      body: JSON.stringify({ telegramId: String(ctx.chat.id), serviceId: o.serviceId, link: o.link, quantity: o.quantity }),
    });
    const data = await r.json().catch(() => ({}));
    if (!r.ok) return ctx.editMessageText(`❌ ${esc(data.error || 'Không tạo được đơn')}`, { parse_mode: 'HTML' });
    await ctx.editMessageText(`✅ Đã đặt đơn <code>${esc(data.orderId)}</code>\nThành tiền: ${vnd(data.totalPrice)}\nLúc: ${nowVn()}`, { parse_mode: 'HTML' });
  } catch (e) {
    await ctx.editMessageText('❌ Không kết nối được hệ thống đặt đơn, thử lại sau.');
  }
}

// ============================== REDEEM CODE ==============================
bot.command('redeem', async ctx => redeemCode(ctx, ctx.message.text.split(/\s+/)[1]));
async function redeemCode(ctx, rawCode) {
  const u = await botUser(ctx.from);
  if (!u) return ctx.reply('Bạn có thể nạp ngay, không cần liên kết.', USER_MENU);
  const code = String(rawCode || '').trim().toUpperCase();
  if (!code) { ctx.session = { step: 'redeem' }; return ctx.reply('Nhập <b>mã code</b> cần nhập:', { parse_mode: 'HTML' }); }
  const codeRef = db.collection('codes').doc(code);
  const usedRef = codeRef.collection('used').doc(u.uid);
  try {
    const amount = await db.runTransaction(async tx => {
      const [c, used, user] = await Promise.all([tx.get(codeRef), tx.get(usedRef), tx.get(u.ref)]);
      if (!c.exists) throw new Error('Mã không tồn tại');
      const d = c.data();
      if (!d.active) throw new Error('Mã đã bị xóa hoặc vô hiệu hóa');
      if ((d.usedCount || 0) >= d.maxUses) throw new Error('Mã đã hết lượt');
      if (used.exists) throw new Error('Bạn đã nhập mã này rồi (mỗi người chỉ nhập 1 lần)');
      const old = Number((user.data() || {}).balance || 0);
      const next = old + Number(d.amount);
      tx.update(codeRef, { usedCount: (d.usedCount || 0) + 1 });
      tx.set(usedRef, { uid: u.uid, usedAt: FV.serverTimestamp() });
      tx.update(u.ref, { balance: next, updatedAt: FV.serverTimestamp() });
      tx.set(db.collection('balance_logs').doc(), { uid: u.uid, amount: d.amount, type: 'credit', reason: `Code ${code} (bot)`,
        oldBalance: old, newBalance: next, adminAction: 'bot_redeem_code', createdAt: FV.serverTimestamp() });
      return { amount: Number(d.amount), next };
    });
    ctx.session = {};
    return ctx.reply(`🎁 Nhập code thành công! Đã cộng <b>${vnd(amount.amount)}</b>.\nSố dư mới: <b>${vnd(amount.next)}</b>`, { parse_mode: 'HTML', ...USER_MENU });
  } catch (e) {
    ctx.session = {};
    return ctx.reply(`❌ ${esc(e.message)}`, { parse_mode: 'HTML', ...USER_MENU });
  }
}

// ============================== ADMIN: CỘNG / TRỪ TIỀN, BAN, VIP ==============================
async function adjust(ctx, sign) {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const [, rawT, rawA] = ctx.message.text.trim().split(/\s+/);
  const t = parseTarget(rawT), amount = Number(rawA);
  if (!t || !Number.isInteger(amount) || amount <= 0) return ctx.reply(`Cú pháp: /${sign > 0 ? 'cong' : 'tru'} &lt;id|@user&gt; &lt;số_tiền&gt;`, { parse_mode: 'HTML' });
  const u = await findUserByTarget(t);
  if (!u) return ctx.reply('Không tìm thấy tài khoản (cần đã liên kết hoặc đã đăng ký web).');
  const delta = sign * amount;
  try {
    const out = await db.runTransaction(async tx => {
      const s = (await tx.get(u.ref)).data() || {};
      const old = Number(s.balance || 0), next = old + delta;
      if (next < 0) throw new Error(`Số dư không đủ để trừ (hiện ${vnd(old)})`);
      tx.update(u.ref, { balance: next, updatedAt: FV.serverTimestamp() });
      tx.set(db.collection('balance_logs').doc(), { uid: u.uid, amount: delta, type: sign > 0 ? 'credit' : 'debit',
        reason: `Admin ${sign > 0 ? 'cộng' : 'trừ'} tiền (bot)`, oldBalance: old, newBalance: next,
        adminAction: sign > 0 ? 'bot_add' : 'bot_take', createdAt: FV.serverTimestamp() });
      return { old, next };
    });
    await ctx.reply(`✅ ${sign > 0 ? 'Đã cộng' : 'Đã trừ'} ${vnd(amount)}. Số dư: ${vnd(out.old)} → ${vnd(out.next)}`);
    const chat = u.telegramChatId;
    if (chat) await bot.telegram.sendMessage(Number(chat), `${sign > 0 ? '➕' : '➖'} Số dư của bạn ${sign > 0 ? 'được cộng' : 'bị trừ'} <b>${vnd(amount)}</b>.\nSố dư mới: <b>${vnd(out.next)}</b>`, { parse_mode: 'HTML' }).catch(() => {});
  } catch (e) {
    await ctx.reply(`❌ ${esc(e.message)}`, { parse_mode: 'HTML' });
  }
}
bot.command('cong', ctx => adjust(ctx, 1));
bot.command('tru', ctx => adjust(ctx, -1));

async function setBan(ctx, banned) {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const t = parseTarget(ctx.message.text.split(/\s+/)[1]);
  if (!t) return ctx.reply(`Cú pháp: /${banned ? 'ban' : 'unban'} &lt;id|@user&gt;`, { parse_mode: 'HTML' });
  const key = t.id || '@' + t.username;
  if (banned) {
    if (t.id && OWNER_IDS.has(Number(t.id))) return ctx.reply('Không thể khóa chủ bot.');
    await db.collection('bot_banned').doc(key).set({ by: String(ctx.from.id), at: FV.serverTimestamp() });
  } else {
    await db.collection('bot_banned').doc(key).delete();
  }
  return ctx.reply(`${banned ? '🔒 Đã ban' : '🔓 Đã unban'} <code>${esc(key)}</code>. ${banned ? 'Người này không dùng được bot.' : ''}`, { parse_mode: 'HTML' });
}
bot.command('ban', ctx => setBan(ctx, true));
bot.command('unban', ctx => setBan(ctx, false));

async function setVip(ctx, on) {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const t = parseTarget(ctx.message.text.split(/\s+/)[1]);
  if (!t) return ctx.reply(`Cú pháp: /${on ? 'bachu' : 'xoabachu'} &lt;id|@user&gt;`, { parse_mode: 'HTML' });
  const key = t.id || '@' + t.username;
  if (on) await db.collection('bot_vip').doc(key).set({ by: String(ctx.from.id), at: FV.serverTimestamp() });
  else await db.collection('bot_vip').doc(key).delete();
  return ctx.reply(on ? `👑 Đã bạch từ <code>${esc(key)}</code>. Bot sẽ chào kính trọng.` : `Đã xóa bạch từ <code>${esc(key)}</code>.`, { parse_mode: 'HTML' });
}
bot.command('bachu', ctx => setVip(ctx, true));
bot.command('xoabachu', ctx => setVip(ctx, false));

// ============================== ADMIN: CODE & TỪ KHÓA ==============================
// /taocode <số_tiền> <số_lượt>  -> tạo mã ngẫu nhiên. 1 người chỉ nhập được 1 lần.
bot.command('taocode', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const [, rawA, rawU] = ctx.message.text.trim().split(/\s+/);
  const amount = Number(rawA), uses = Number(rawU || 1);
  if (!Number.isInteger(amount) || amount <= 0 || !Number.isInteger(uses) || uses <= 0) {
    return ctx.reply('Cú pháp: /taocode &lt;số_tiền&gt; &lt;số_lượt&gt;\nVí dụ: /taocode 10000 1', { parse_mode: 'HTML' });
  }
  const code = randCode();
  await db.collection('codes').doc(code).set({ code, amount, maxUses: uses, usedCount: 0, active: true, createdBy: String(ctx.from.id), createdAt: FV.serverTimestamp() });
  return ctx.reply(`🎟 Đã tạo code <code>${code}</code>\nSố tiền: ${vnd(amount)} · Số lượt: ${uses}\nMỗi người chỉ nhập được 1 lần.\nNgười dùng nhập: /redeem ${code}`, { parse_mode: 'HTML' });
});
bot.command('xoacode', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const code = (ctx.message.text.split(/\s+/)[1] || '').toUpperCase();
  if (!code) return ctx.reply('Cú pháp: /xoacode MÃ');
  const ref = db.collection('codes').doc(code);
  if (!(await ref.get()).exists) return ctx.reply('Không tìm thấy code.');
  await ref.update({ active: false, deletedAt: FV.serverTimestamp() });
  return ctx.reply(`🗑 Đã xóa code ${code}.`);
});

// /tukhoa <từ_khóa> <nội_dung>
bot.command('tukhoa', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const m = ctx.message.text.match(/^\/tukhoa\s+(\S+)\s+([\s\S]+)$/);
  if (!m) return ctx.reply('Cú pháp: /tukhoa &lt;từ_khóa&gt; &lt;nội_dung trả lời&gt;\nVí dụ: /tukhoa rin dzai nhất box', { parse_mode: 'HTML' });
  const kw = m[1].toLowerCase();
  await db.collection('bot_keywords').doc(kw).set({ keyword: kw, reply: m[2], by: String(ctx.from.id), at: FV.serverTimestamp() });
  return ctx.reply(`✅ Đã đặt từ khóa <b>${esc(kw)}</b> → trả lời tự động.`, { parse_mode: 'HTML' });
});
bot.command('xoatukhoa', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const kw = (ctx.message.text.split(/\s+/)[1] || '').toLowerCase();
  if (!kw) return ctx.reply('Cú pháp: /xoatukhoa &lt;từ_khóa&gt;', { parse_mode: 'HTML' });
  await db.collection('bot_keywords').doc(kw).delete();
  return ctx.reply(`🗑 Đã xóa từ khóa ${kw}.`);
});

// ============================== ADMIN: BROADCAST (📢 Thông báo) ==============================
// Gửi tới: nhóm bot đang ở trong, người dùng đã liên kết, hoặc cả hai.
bot.command('broadcast', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  ctx.session = { step: 'bc_target' };
  return ctx.reply('Gửi thông báo đến đâu?', Markup.inlineKeyboard([
    [Markup.button.callback('👥 Các nhóm', 'bc:group')],
    [Markup.button.callback('📣 Người dùng đã liên kết', 'bc:users')],
    [Markup.button.callback('🌐 Nhóm và người dùng', 'bc:all')],
    [Markup.button.callback('❌ Hủy', 'bc:cancel')],
  ]));
});
bot.action(/^bc:(group|users|all|cancel)$/, async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  if (!(await isAdmin(ctx.from.id))) return;
  if (ctx.match[1] === 'cancel') { ctx.session = {}; return ctx.editMessageText('Đã hủy.'); }
  ctx.session = { step: 'bc_text', target: ctx.match[1] };
  return ctx.editMessageText('Nhập <b>nội dung</b>. Bot sẽ tự thêm dòng <b>📢 Thông báo:</b> phía trên.\nGõ /huy để thoát.', { parse_mode: 'HTML' });
});
async function handleBroadcastText(ctx, text) {
  if (!text.trim()) return ctx.reply('Nội dung trống. Nhập lại.');
  ctx.session.text = `📢 <b>Thông báo:</b>\n${text}`;
  ctx.session.step = 'bc_confirm';
  return ctx.reply(`<b>Xem trước</b>\n\n${ctx.session.text}\n\nGửi tới: ${ctx.session.target === 'group' ? 'các nhóm' : ctx.session.target === 'users' ? 'người dùng' : 'nhóm và người dùng'}. Xác nhận?`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([[Markup.button.callback('🚀 Gửi ngay', 'bcc:yes'), Markup.button.callback('❌ Hủy', 'bcc:no')]]) });
}
bot.action('bcc:no', async ctx => { await ctx.answerCbQuery().catch(() => {}); ctx.session = {}; return ctx.editMessageText('Đã hủy gửi thông báo.'); });
bot.action('bcc:yes', async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  if (!(await isAdmin(ctx.from.id))) return;
  const { target, text } = ctx.session || {};
  ctx.session = {};
  if (!target || !text) return ctx.editMessageText('Phiên đã hết hạn. Bấm /broadcast để làm lại.');
  await ctx.editMessageText('Đang gửi... (danh sách lớn có thể mất vài phút)');
  let ok = 0, fail = 0;
  const send = async chatId => { try { await bot.telegram.sendMessage(chatId, text, { parse_mode: 'HTML' }); ok++; } catch (e) { fail++; } await sleep(50); };
  if (target === 'group' || target === 'all') {
    const groups = await db.collection('bot_groups').get();
    for (const g of groups.docs) await send(Number(g.id));
  }
  if (target === 'users' || target === 'all') {
    const users = await db.collection('users').where('telegramChatId', '>', '').get();
    const seen = new Set();
    for (const d of users.docs) {
      const chat = d.data().telegramChatId;
      if (!chat || seen.has(chat)) continue;
      seen.add(chat);
      await send(Number(chat));
    }
  }
  await ctx.reply(`✅ Hoàn tất. Thành công: ${ok}, lỗi: ${fail}.`);
});

// ============================== ADMIN: DUYỆT NẠP, QUẢN LÝ ADMIN, THỐNG KÊ ==============================
bot.command('duyet', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const parts = ctx.message.text.trim().split(/\s+/);
  if (parts.length < 2) return ctx.reply('Cú pháp: /duyet MÃ_ĐƠN [số_tiền]');
  const depId = parts[1], custom = parts[2] && /^\d+$/.test(parts[2]) ? Number(parts[2]) : null;
  const depRef = db.collection('deposits').doc(depId);
  try {
    const out = await db.runTransaction(async tx => {
      const snap = await tx.get(depRef);
      if (!snap.exists) throw new Error('Không tìm thấy đơn nạp');
      const d = snap.data();
      if (d.status === 'Thành công' || d.status === 'Đã duyệt') throw new Error('Đơn này đã duyệt trước đó');
      const amount = custom || Number(d.creditedAmount || d.faceValue || 0);
      if (amount <= 0) throw new Error('Số tiền không hợp lệ');
      const userRef = db.collection('users').doc(d.uid);
      const oldB = Number(((await tx.get(userRef)).data() || {}).balance || 0), newB = oldB + amount;
      tx.update(depRef, { status: 'Thành công', creditedAmount: amount, approvedAt: FV.serverTimestamp(), approvedBy: String(ctx.from.id) });
      tx.update(userRef, { balance: newB, updatedAt: FV.serverTimestamp() });
      tx.set(db.collection('balance_logs').doc(), { uid: d.uid, amount, type: 'credit', reason: `Nạp tiền ${depId} (bot)`,
        oldBalance: oldB, newBalance: newB, adminAction: 'bot_approve', depositId: depId, createdAt: FV.serverTimestamp() });
      return { d, amount, oldB, newB };
    });
    await ctx.reply(`✅ Đã duyệt <code>${esc(depId)}</code>: +${vnd(out.amount)}. Số dư: ${vnd(out.oldB)} → ${vnd(out.newB)}`, { parse_mode: 'HTML' });
    if (out.d.telegramChatId) await bot.telegram.sendMessage(Number(out.d.telegramChatId),
      `✅ <b>Nạp tiền thành công</b>\nMã đơn: <code>${esc(depId)}</code>\nĐã cộng: <b>${vnd(out.amount)}</b>\nSố dư mới: <b>${vnd(out.newB)}</b>\nLúc: ${nowVn()}`,
      { parse_mode: 'HTML' }).catch(() => {});
  } catch (e) { await ctx.reply(`❌ ${esc(e.message)}`, { parse_mode: 'HTML' }); }
});

bot.command('tuchoi', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const parts = ctx.message.text.trim().split(/\s+/);
  if (parts.length < 2) return ctx.reply('Cú pháp: /tuchoi MÃ_ĐƠN [lý do]');
  const depId = parts[1], reason = parts.slice(2).join(' ') || 'Không hợp lệ';
  const ref = db.collection('deposits').doc(depId);
  const snap = await ref.get();
  if (!snap.exists) return ctx.reply('Không tìm thấy đơn nạp.');
  const d = snap.data();
  if (d.status === 'Thành công' || d.status === 'Đã duyệt') return ctx.reply('Đơn đã duyệt, không thể từ chối.');
  await ref.update({ status: 'Từ chối', rejectReason: reason, rejectedAt: FV.serverTimestamp() });
  await ctx.reply(`🚫 Đã từ chối <code>${esc(depId)}</code>. Lý do: ${esc(reason)}`, { parse_mode: 'HTML' });
  if (d.telegramChatId) await bot.telegram.sendMessage(Number(d.telegramChatId), `🚫 Đơn nạp <code>${esc(depId)}</code> không được duyệt.\nLý do: ${esc(reason)}`, { parse_mode: 'HTML' }).catch(() => {});
});

bot.command('themadmin', async ctx => {
  if (!isOwner(ctx.from.id)) return ctx.reply('Chỉ chủ bot mới thêm admin.');
  const id = ctx.message.text.split(/\s+/)[1] || '';
  if (!/^\d+$/.test(id)) return ctx.reply('Cú pháp: /themadmin TELEGRAM_ID');
  await db.collection('bot_admins').doc(id).set({ addedBy: String(ctx.from.id), addedAt: FV.serverTimestamp() });
  return ctx.reply(`✅ Đã thêm admin <code>${id}</code>.`, { parse_mode: 'HTML' });
});
bot.command('xoaadmin', async ctx => {
  if (!isOwner(ctx.from.id)) return ctx.reply('Chỉ chủ bot mới xóa admin.');
  const id = Number(ctx.message.text.split(/\s+/)[1]);
  if (!Number.isInteger(id)) return ctx.reply('Cú pháp: /xoaadmin TELEGRAM_ID');
  if (OWNER_IDS.has(id)) return ctx.reply('Không thể xóa chủ bot.');
  await db.collection('bot_admins').doc(String(id)).delete();
  return ctx.reply(`🗑 Đã xóa admin <code>${id}</code>.`, { parse_mode: 'HTML' });
});
bot.command('dsadmin', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const extra = (await db.collection('bot_admins').get()).docs.map(d => `• <code>${esc(d.id)}</code>`).join('\n') || '—';
  return ctx.reply(`<b>Chủ bot</b>\n${[...OWNER_IDS].map(i => `• <code>${i}</code>`).join('\n')}\n\n<b>Admin</b>\n${extra}`, { parse_mode: 'HTML' });
});

bot.command('thongke', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const [users, pending, groups] = await Promise.all([
    db.collection('users').get(), db.collection('deposits').where('status', '==', 'Chờ duyệt').get(), db.collection('bot_groups').get()]);
  const linked = users.docs.filter(u => u.data().telegramChatId).length;
  return ctx.reply(`<b>📊 Thống kê</b>\nTổng tài khoản: ${users.size}\nĐã liên kết Telegram: ${linked}\nĐơn nạp chờ duyệt: ${pending.size}\nNhóm bot đang ở: ${groups.size}\nLúc: ${nowVn()}`, { parse_mode: 'HTML' });
});

// ============================== MENU NÚT (admin) & TỰ ĐỘNG TRẢ LỜI ==============================
bot.action('a:thongke', async ctx => { await ctx.answerCbQuery().catch(() => {}); ctx.message = { text: '/thongke', from: ctx.from, chat: ctx.chat }; return ctx.reply('Dùng /thongke để xem thống kê.'); });
bot.action('a:admin', async ctx => { await ctx.answerCbQuery().catch(() => {}); return ctx.reply(ADMIN_HELP, { parse_mode: 'HTML' }); });
bot.action(/^a:(broadcast|taocode|tukhoa|bachu|ban|duyet)$/, async ctx => {
  await ctx.answerCbQuery().catch(() => {});
  const hint = {
    broadcast: 'Gõ /broadcast để gửi 📢 Thông báo.',
    taocode: 'Gõ /taocode &lt;số_tiền&gt; &lt;số_lượt&gt;, ví dụ /taocode 10000 1.',
    tukhoa: 'Gõ /tukhoa &lt;từ_khóa&gt; &lt;nội_dung&gt;, ví dụ /tukhoa rin dzai nhất box.',
    bachu: 'Gõ /bachu &lt;id|@user&gt; để bạch từ, /xoabachu để gỡ.',
    ban: 'Gõ /ban &lt;id|@user&gt; để khóa, /unban để mở.',
    duyet: 'Gõ /duyet MÃ_ĐƠN [số_tiền] hoặc /tuchoi MÃ_ĐƠN lý do.',
  };
  return ctx.reply(hint[ctx.match[1]], { parse_mode: 'HTML' });
});

// Từ khóa: nếu tin nhắn chứa từ khóa đã đặt thì trả lời tự động (bỏ qua lệnh /)
async function keywordReply(ctx, text) {
  const lower = text.toLowerCase();
  const kws = await db.collection('bot_keywords').limit(200).get();
  for (const k of kws.docs) {
    const kw = k.data().keyword || k.id;
    const re = new RegExp(`(^|[^\\p{L}\\p{N}])${kw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}([^\\p{L}\\p{N}]|$)`, 'iu');
    if (re.test(lower)) return ctx.reply(k.data().reply, { reply_to_message_id: ctx.message.message_id });
  }
  return false;
}

// ============================== NHẬN TIN CÓ NỘI DUNG (theo bước đang chờ, hoặc từ khóa) ==============================
bot.on('text', async ctx => {
  const text = ctx.message.text;
  if (text.startsWith('/')) return;
  const step = ctx.session?.step;
  try {
    if (step === 'link') return await handleLinkKey(ctx, text);
    if (step === 'dep_amount') return await handleDepositAmount(ctx, text);
    if (step === 'ord_quick') return await handleQuickService(ctx, text);
    if (step === 'ord_link') return await handleOrderLink(ctx, text);
    if (step === 'ord_qty') return await handleOrderQty(ctx, text);
    if (step === 'redeem') return await redeemCode(ctx, text);
    if (step === 'bc_text') return await handleBroadcastText(ctx, text);
    if (await keywordReply(ctx, text)) return;
  } catch (e) {
    console.error('Lỗi bước', step, e);
    return ctx.reply('Có lỗi xảy ra, thử lại sau hoặc gõ /huy.');
  }
});

bot.catch((err, ctx) => console.error('Lỗi bot:', ctx?.updateType, err));

// ============================== KHỞI ĐỘNG ==============================
(async () => {
  for (const id of EXTRA_ADMIN_IDS) {
    const ref = db.collection('bot_admins').doc(String(id));
    if (!(await ref.get()).exists) await ref.set({ addedBy: 'env', addedAt: FV.serverTimestamp() });
  }
  // Đăng ký menu lệnh hiển thị trong ô "/" của Telegram
  await bot.telegram.setMyCommands([
    { command: 'menu', description: '📋 Mở menu' }, { command: 'dathang', description: '🛒 Đặt hàng' },
    { command: 'donhang', description: '🧾 Đơn hàng' }, { command: 'sodu', description: '💰 Số dư' },
    { command: 'naptien', description: '➕ Nạp tiền' }, { command: 'redeem', description: '🎁 Nhập code' },
    { command: 'xacthuc', description: '🔗 Liên kết' }, { command: 'lenh', description: '📖 Danh sách lệnh' },
  ]).catch(() => {});
  await bot.launch();
  console.log(`Bot đang chạy. Chủ bot: ${[...OWNER_IDS].join(', ')}`);
})().catch(err => { console.error('Không khởi động được:', err); process.exit(1); });

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
