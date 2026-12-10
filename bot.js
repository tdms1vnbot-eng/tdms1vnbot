// bot.js - Bot Telegram riêng cho khách TDMS1VN (Node.js + Telegraf + firebase-admin)
// Chức năng: liên kết, số dư, đơn hàng, nạp chuyển khoản, đặt hàng, duyệt nạp, quản lý admin,
// broadcast nhóm và người dùng, thống kê, khóa tài khoản.
// Cấu hình đọc từ biến môi trường (Railway Variables).

const { Telegraf, Markup, session } = require('telegraf');
const admin = require('firebase-admin');
const crypto = require('crypto');

// ============================== CẤU HÌNH ==============================
const env = process.env;
const BOT_TOKEN = (env.BOT_TOKEN || '').trim();
const TOKEN_RE = /^\d{6,}:[A-Za-z0-9_-]{25,}$/;
const KEY_RE = /^TDMS-[A-Z0-9]{4}-[A-Z0-9]{4}-[A-Z0-9]{4}$/;

// Tách ID từ chuỗi: dấu phẩy, dấu cách, chấm phẩy hoặc xuống dòng đều được
const parseIds = raw => new Set(
  (raw || '').split(/[,\s;]+/).filter(x => /^-?\d+$/.test(x)).map(Number)
);
const OWNER_IDS = parseIds(env.OWNER_IDS);
const EXTRA_ADMIN_IDS = parseIds(env.EXTRA_ADMIN_IDS);
const GROUP_CHAT_ID = (env.GROUP_CHAT_ID || '').trim();
const BANK_NAME = (env.BANK_NAME || 'MB Bank').trim();
const BANK_ACCOUNT = (env.BANK_ACCOUNT || '').trim();
const BANK_HOLDER = (env.BANK_HOLDER || '').trim();
const MIN_DEPOSIT = Number(env.MIN_DEPOSIT || 10000);

// ============================== FIREBASE ==============================
function initFirebase() {
  const raw = (env.FIREBASE_SERVICE_ACCOUNT_JSON || '').trim();
  if (!raw) throw new Error('Thiếu FIREBASE_SERVICE_ACCOUNT_JSON');
  let cred;
  try {
    cred = JSON.parse(raw);
  } catch (e) {
    // Trường hợp dán có xuống dòng thật trong private_key: đổi thành \n rồi thử lại
    try {
      cred = JSON.parse(raw.replace(/\r?\n/g, '\\n'));
    } catch (e2) {
      throw new Error('FIREBASE_SERVICE_ACCOUNT_JSON không phải JSON hợp lệ: ' + e2.message);
    }
  }
  admin.initializeApp({ credential: admin.credential.cert(cred) });
  return admin.firestore();
}

const db = initFirebase();
const FieldValue = admin.firestore.FieldValue;
const DELETE = FieldValue.delete();

// ============================== TIỆN ÍCH ==============================
const vnd = n => `${Math.round(Number(n) || 0).toLocaleString('vi-VN')}đ`;
const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const sha256 = s => crypto.createHash('sha256').update(s).digest('hex');
const nowVn = () => new Date().toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh', hour12: false });
const sleep = ms => new Promise(r => setTimeout(r, ms));

// Nội dung chuyển khoản: số tiền + ID Telegram. 10.000đ -> 10K8000720207
function depositContent(amount, chatId) {
  return amount % 1000 === 0 ? `${amount / 1000}K${chatId}` : `${amount}${chatId}`;
}

async function adminIdSet() {
  const snap = await db.collection('bot_admins').get();
  const set = new Set([...OWNER_IDS, ...EXTRA_ADMIN_IDS]);
  snap.docs.forEach(d => set.add(Number(d.id)));
  return set;
}
async function isAdmin(id) { return (await adminIdSet()).has(id); }
const isOwner = id => OWNER_IDS.has(id);

async function findUserByChat(chatId) {
  const snap = await db.collection('users').where('telegramChatId', '==', String(chatId)).limit(1).get();
  if (snap.empty) return null;
  return { uid: snap.docs[0].id, ...snap.docs[0].data() };
}

// Gửi riêng cho mọi admin (không gửi vào nhóm)
async function notifyAdmins(telegram, text, extra = {}) {
  const ids = await adminIdSet();
  for (const id of ids) {
    try { await telegram.sendMessage(id, text, { parse_mode: 'HTML', ...extra }); }
    catch (e) { console.warn('Không gửi được cho admin', id, e.description || e.message); }
  }
}

// ============================== BOT ==============================
if (!TOKEN_RE.test(BOT_TOKEN)) throw new Error('BOT_TOKEN thiếu hoặc sai định dạng');
if (OWNER_IDS.size === 0) throw new Error('Thiếu OWNER_IDS');

const bot = new Telegraf(BOT_TOKEN);
bot.use(session()); // trạng thái hội thoại lưu trong bộ nhớ (mất khi bot khởi động lại)

const MENU = Markup.inlineKeyboard([
  [Markup.button.callback('💰 Số dư', 'm:sodu'), Markup.button.callback('🧾 Đơn hàng', 'm:donhang')],
  [Markup.button.callback('➕ Nạp tiền', 'm:naptien'), Markup.button.callback('🛒 Đặt hàng', 'm:dathang')],
  [Markup.button.callback('🔗 Liên kết', 'm:xacthuc'), Markup.button.callback('❌ Gỡ liên kết', 'm:huyxacthuc')],
]);

// Chặn tài khoản bị khóa
async function checkBanned(ctx) {
  const u = await findUserByChat(ctx.chat.id);
  if (u && u.isBanned) { await ctx.reply('🔒 Tài khoản của bạn đang bị khóa. Liên hệ admin.'); return true; }
  return false;
}

// ----- Lệnh cơ bản -----
bot.start(ctx => ctx.reply(
  '<b>Chào mừng đến TDMS1VN</b>\nĐặt hàng, nạp tiền và theo dõi đơn ngay trên Telegram.\n\n' +
  'Lần đầu, bấm <b>Liên kết</b> và dán mã lấy trên trang Tài khoản của web.',
  { parse_mode: 'HTML', ...MENU }));

bot.command(['menu', 'help'], ctx => ctx.reply(
  '<b>Lệnh cho khách</b>\n/sodu · số dư\n/donhang · 5 đơn gần nhất\n/naptien · nạp chuyển khoản\n' +
  '/dathang · đặt đơn\n/xacthuc · liên kết tài khoản\n/huyxacthuc · gỡ liên kết\n/huy · hủy thao tác',
  { parse_mode: 'HTML', ...MENU }));

async function showBalance(ctx) {
  const u = await findUserByChat(ctx.chat.id);
  if (!u) return ctx.reply('Bạn chưa liên kết tài khoản. Bấm <b>Liên kết</b> để bắt đầu.', { parse_mode: 'HTML', ...MENU });
  return ctx.reply(`💰 Số dư hiện tại: <b>${vnd(u.balance)}</b>\nLúc: ${nowVn()}`, { parse_mode: 'HTML', ...MENU });
}
bot.command('sodu', showBalance);
bot.action('m:sodu', async ctx => { await ctx.answerCbQuery(); return showBalance(ctx); });

async function showOrders(ctx) {
  const u = await findUserByChat(ctx.chat.id);
  if (!u) return ctx.reply('Bạn chưa liên kết tài khoản.', MENU);
  const snap = await db.collection('orders').where('uid', '==', u.uid).limit(100).get();
  const rows = snap.docs.map(d => ({ id: d.id, ...d.data() }))
    .sort((a, b) => (b.createdAt?.toMillis?.() || 0) - (a.createdAt?.toMillis?.() || 0))
    .slice(0, 5);
  if (!rows.length) return ctx.reply('Bạn chưa có đơn hàng nào.', MENU);
  const lines = rows.map(o => `• <code>${esc(o.id)}</code> · ${esc(o.serviceName || 'Dịch vụ')} · ${vnd(o.totalPrice)} · ${esc(o.status || '—')}`);
  return ctx.reply(`<b>5 đơn gần nhất</b>\n${lines.join('\n')}`, { parse_mode: 'HTML', ...MENU });
}
bot.command('donhang', showOrders);
bot.action('m:donhang', async ctx => { await ctx.answerCbQuery(); return showOrders(ctx); });

async function unlinkAccount(ctx) {
  const u = await findUserByChat(ctx.chat.id);
  if (!u) return ctx.reply('Tài khoản chưa liên kết.', MENU);
  // Gỡ hẳn: xóa mọi liên kết và mã cũ
  await db.collection('users').doc(u.uid).set({
    telegramChatId: DELETE, telegramLinkedAt: DELETE,
    discordUserId: DELETE, discordLinkedAt: DELETE, tgKeyHash: DELETE,
  }, { merge: true });
  return ctx.reply('✅ Đã gỡ hoàn toàn liên kết. Dùng mã mới trên web để liên kết lại.', MENU);
}
bot.command('huyxacthuc', unlinkAccount);
bot.action('m:huyxacthuc', async ctx => { await ctx.answerCbQuery(); return unlinkAccount(ctx); });

// ----- Hủy thao tác -----
bot.command('huy', ctx => { ctx.session = {}; return ctx.reply('Đã hủy thao tác.', MENU); });

// ----- Liên kết -----
function startLink(ctx) {
  ctx.session = { step: 'link' };
  return ctx.reply('Gửi mã liên kết (dạng <code>TDMS-XXXX-XXXX-XXXX</code>) lấy trên trang Tài khoản.\nGõ /huy để thoát.', { parse_mode: 'HTML' });
}
bot.command('xacthuc', startLink);
bot.action('m:xacthuc', async ctx => { await ctx.answerCbQuery(); return startLink(ctx); });

async function handleLinkKey(ctx, text) {
  const key = text.trim().toUpperCase();
  if (!KEY_RE.test(key)) return ctx.reply('Mã không đúng định dạng. Thử lại hoặc gõ /huy.');
  const snap = await db.collection('users').where('tgKeyHash', '==', sha256(key)).limit(1).get();
  if (snap.empty) return ctx.reply('Mã không đúng hoặc đã đổi. Lấy mã mới trên trang Tài khoản.');
  const uid = snap.docs[0].id;
  const chatId = String(ctx.chat.id);
  // Một chat Telegram chỉ gắn với một tài khoản
  const dup = await db.collection('users').where('telegramChatId', '==', chatId).get();
  for (const d of dup.docs) {
    if (d.id !== uid) await db.collection('users').doc(d.id).set({ telegramChatId: DELETE, telegramLinkedAt: DELETE }, { merge: true });
  }
  await db.collection('users').doc(uid).set({ telegramChatId: chatId, telegramLinkedAt: FieldValue.serverTimestamp() }, { merge: true });
  ctx.session = {};
  return ctx.reply('✅ Đã liên kết tài khoản. Bạn sẽ nhận thông báo nạp tiền và đơn hàng tại đây.', MENU);
}

// ----- Nạp tiền chuyển khoản -----
function startDeposit(ctx) {
  ctx.session = { step: 'dep_amount' };
  return ctx.reply(`Nhập <b>số tiền</b> muốn nạp (tối thiểu ${vnd(MIN_DEPOSIT)}), ví dụ <code>50000</code>.\nGõ /huy để thoát.`, { parse_mode: 'HTML' });
}
bot.command('naptien', async ctx => {
  if (await checkBanned(ctx)) return;
  if (!(await findUserByChat(ctx.chat.id))) return ctx.reply('Bạn cần liên kết tài khoản trước. Bấm <b>Liên kết</b>.', { parse_mode: 'HTML', ...MENU });
  return startDeposit(ctx);
});
bot.action('m:naptien', async ctx => {
  await ctx.answerCbQuery();
  if (await checkBanned(ctx)) return;
  if (!(await findUserByChat(ctx.chat.id))) return ctx.reply('Bạn cần liên kết tài khoản trước.', MENU);
  return startDeposit(ctx);
});

async function handleDepositAmount(ctx, text) {
  const raw = text.replace(/[.,\s]/g, '');
  if (!/^\d+$/.test(raw) || Number(raw) < MIN_DEPOSIT) {
    return ctx.reply(`Số tiền không hợp lệ. Nhập số nguyên từ ${vnd(MIN_DEPOSIT)} trở lên.`);
  }
  const amount = Number(raw);
  const chatId = ctx.chat.id;
  const user = await findUserByChat(chatId);
  if (!user) { ctx.session = {}; return ctx.reply('Tài khoản chưa liên kết. Bấm <b>Liên kết</b> rồi thử lại.', { parse_mode: 'HTML' }); }

  const content = depositContent(amount, chatId);
  const ref = db.collection('deposits').doc();
  await ref.set({
    uid: user.uid, username: user.username || '', telegramChatId: String(chatId),
    type: 'bank', source: 'telegram-bot', faceValue: amount, creditedAmount: amount,
    transferContent: content, status: 'Chờ duyệt', createdAt: FieldValue.serverTimestamp(),
  });
  ctx.session = {};

  await ctx.reply(
    '<b>Thông tin chuyển khoản</b>\n' +
    `Ngân hàng: <b>${esc(BANK_NAME)}</b>\nSố tài khoản: <code>${esc(BANK_ACCOUNT)}</code>\n` +
    `Chủ tài khoản: <b>${esc(BANK_HOLDER)}</b>\nSố tiền: <b>${vnd(amount)}</b>\n` +
    `Nội dung: <code>${esc(content)}</code>\nMã đơn: <code>${esc(ref.id)}</code>\n\n` +
    'Chuyển <b>đúng số tiền và đúng nội dung</b>. Khi admin xác nhận, số dư sẽ được cộng và bạn sẽ nhận thông báo.',
    { parse_mode: 'HTML', ...MENU });

  await notifyAdmins(bot.telegram,
    '🔔 <b>Yêu cầu nạp tiền mới</b>\n' +
    `Mã đơn: <code>${esc(ref.id)}</code>\nUsername: @${esc(user.username || '—')}\n` +
    `Telegram ID: <code>${chatId}</code>\nSố tiền: <b>${vnd(amount)}</b>\n` +
    `Nội dung CK: <code>${esc(content)}</code>\nLúc: ${nowVn()}\n\n` +
    `Duyệt: <code>/duyet ${esc(ref.id)}</code>\nTừ chối: <code>/tuchoi ${esc(ref.id)} lý do</code>`);
}

// ----- Đặt hàng -----
function startOrder(ctx) {
  ctx.session = { step: 'ord_service', order: {} };
  return ctx.reply('Nhập <b>mã dịch vụ</b> (lấy trên trang Dịch vụ của web).\nGõ /huy để thoát.', { parse_mode: 'HTML' });
}
bot.command('dathang', async ctx => {
  if (await checkBanned(ctx)) return;
  if (!(await findUserByChat(ctx.chat.id))) return ctx.reply('Bạn cần liên kết tài khoản trước khi đặt hàng.', MENU);
  return startOrder(ctx);
});
bot.action('m:dathang', async ctx => {
  await ctx.answerCbQuery();
  if (await checkBanned(ctx)) return;
  if (!(await findUserByChat(ctx.chat.id))) return ctx.reply('Bạn cần liên kết tài khoản trước khi đặt hàng.', MENU);
  return startOrder(ctx);
});

async function handleOrderService(ctx, text) {
  const sid = text.trim();
  const svc = await db.collection('services').doc(sid).get();
  if (!svc.exists) return ctx.reply('Không tìm thấy dịch vụ. Nhập lại mã dịch vụ.');
  const s = svc.data();
  if (s.active === false) return ctx.reply('Dịch vụ này đang tạm ngừng. Chọn dịch vụ khác.');
  ctx.session.order = {
    serviceId: sid, serviceName: s.name || sid,
    pricePer1000: Number(s.pricePer1000 || 0),
    min: Number(s.min || 1), max: Number(s.max || 1000000),
  };
  ctx.session.step = 'ord_link';
  return ctx.reply(`Dịch vụ: <b>${esc(ctx.session.order.serviceName)}</b>\nSố lượng từ ${ctx.session.order.min} đến ${ctx.session.order.max}.\nNhập <b>link</b> cần chạy:`, { parse_mode: 'HTML' });
}

async function handleOrderLink(ctx, text) {
  const link = text.trim();
  if (!/^https?:\/\//.test(link)) return ctx.reply('Link phải bắt đầu bằng https://. Nhập lại.');
  ctx.session.order.link = link;
  ctx.session.step = 'ord_qty';
  const o = ctx.session.order;
  return ctx.reply(`Nhập <b>số lượng</b> (${o.min} - ${o.max}):`, { parse_mode: 'HTML' });
}

async function handleOrderQty(ctx, text) {
  const o = ctx.session.order;
  const raw = text.trim();
  if (!/^\d+$/.test(raw) || Number(raw) < o.min || Number(raw) > o.max) {
    return ctx.reply(`Số lượng không hợp lệ. Nhập số từ ${o.min} đến ${o.max}.`);
  }
  o.quantity = Number(raw);
  o.totalPrice = Math.round(o.pricePer1000 * o.quantity / 1000);
  if (o.totalPrice <= 0) { ctx.session = {}; return ctx.reply('Dịch vụ này chưa có giá trên bot. Liên hệ admin.'); }
  ctx.session.step = 'ord_confirm';
  return ctx.reply(
    `<b>Xác nhận đơn</b>\nDịch vụ: ${esc(o.serviceName)}\nLink: ${esc(o.link)}\n` +
    `Số lượng: ${o.quantity}\nThành tiền: <b>${vnd(o.totalPrice)}</b>`,
    { parse_mode: 'HTML', ...Markup.inlineKeyboard([
      [Markup.button.callback('✅ Đặt đơn', 'ord:yes'), Markup.button.callback('❌ Hủy', 'ord:no')],
    ]) });
}

bot.action('ord:no', async ctx => { await ctx.answerCbQuery(); ctx.session = {}; return ctx.editMessageText('Đã hủy đơn.'); });
bot.action('ord:yes', async ctx => {
  await ctx.answerCbQuery();
  const o = ctx.session?.order;
  if (!o || !o.totalPrice) return ctx.editMessageText('Phiên đặt đơn đã hết hạn. Bấm /dathang để làm lại.');
  ctx.session = {};
  const user = await findUserByChat(ctx.chat.id);
  if (!user) return ctx.editMessageText('Tài khoản chưa liên kết.');
  if (user.isBanned) return ctx.editMessageText('Tài khoản đang bị khóa.');

  const orderRef = db.collection('orders').doc();
  const userRef = db.collection('users').doc(user.uid);
  try {
    const result = await db.runTransaction(async tx => {
      const snap = await tx.get(userRef);
      const balance = Number((snap.data() || {}).balance || 0);
      if (balance < o.totalPrice) throw new Error(`Số dư không đủ (hiện ${vnd(balance)}, cần ${vnd(o.totalPrice)})`);
      const newBalance = balance - o.totalPrice;
      tx.update(userRef, { balance: newBalance, updatedAt: FieldValue.serverTimestamp() });
      tx.set(orderRef, {
        uid: user.uid, serviceId: o.serviceId, serviceName: o.serviceName, link: o.link,
        quantity: o.quantity, totalPrice: o.totalPrice, status: 'Chờ xử lý',
        source: 'telegram-bot', createdAt: FieldValue.serverTimestamp(),
      });
      tx.set(db.collection('balance_logs').doc(), {
        uid: user.uid, amount: -o.totalPrice, type: 'debit', reason: `Đơn ${orderRef.id} (bot)`,
        oldBalance: balance, newBalance, adminAction: 'bot_order', createdAt: FieldValue.serverTimestamp(),
      });
      return newBalance;
    });
    await ctx.editMessageText(
      `✅ Đã đặt đơn <code>${esc(orderRef.id)}</code>\nTrừ ${vnd(o.totalPrice)}, số dư còn ${vnd(result)}\nLúc: ${nowVn()}`,
      { parse_mode: 'HTML' });
    await notifyAdmins(bot.telegram,
      '🛒 <b>Đơn hàng mới từ bot</b>\n' +
      `Mã đơn: <code>${esc(orderRef.id)}</code>\nDịch vụ: ${esc(o.serviceName)} (<code>${esc(o.serviceId)}</code>)\n` +
      `Link: ${esc(o.link)}\nSố lượng: ${o.quantity}\nThành tiền: ${vnd(o.totalPrice)}\nLúc: ${nowVn()}`);
  } catch (e) {
    await ctx.editMessageText(`❌ ${esc(e.message)}`, { parse_mode: 'HTML' });
  }
});

// ----- Admin: duyệt / từ chối nạp -----
bot.command('duyet', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const parts = ctx.message.text.trim().split(/\s+/);
  if (parts.length < 2) return ctx.reply('Cú pháp: /duyet MÃ_ĐƠN [số_tiền]');
  const depId = parts[1];
  const custom = parts[2] && /^\d+$/.test(parts[2]) ? Number(parts[2]) : null;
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
      const user = (await tx.get(userRef)).data() || {};
      const oldB = Number(user.balance || 0);
      const newB = oldB + amount;
      tx.update(depRef, { status: 'Thành công', creditedAmount: amount, approvedAt: FieldValue.serverTimestamp(), approvedBy: String(ctx.from.id) });
      tx.update(userRef, { balance: newB, updatedAt: FieldValue.serverTimestamp() });
      tx.set(db.collection('balance_logs').doc(), {
        uid: d.uid, amount, type: 'credit', reason: `Nạp tiền ${depId} (bot)`,
        oldBalance: oldB, newBalance: newB, adminAction: 'bot_approve', depositId: depId,
        createdAt: FieldValue.serverTimestamp(),
      });
      return { d, amount, oldB, newB };
    });
    await ctx.reply(`✅ Đã duyệt <code>${esc(depId)}</code>: +${vnd(out.amount)}. Số dư: ${vnd(out.oldB)} → ${vnd(out.newB)}`, { parse_mode: 'HTML' });
    if (out.d.telegramChatId) {
      try {
        await bot.telegram.sendMessage(Number(out.d.telegramChatId),
          `✅ <b>Nạp tiền thành công</b>\nMã đơn: <code>${esc(depId)}</code>\nĐã cộng: <b>${vnd(out.amount)}</b>\n` +
          `Số dư mới: <b>${vnd(out.newB)}</b>\nLúc: ${nowVn()}`, { parse_mode: 'HTML' });
      } catch (e) { console.warn('Không báo được khách:', e.description || e.message); }
    }
  } catch (e) {
    await ctx.reply(`❌ ${esc(e.message)}`, { parse_mode: 'HTML' });
  }
});

bot.command('tuchoi', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const parts = ctx.message.text.trim().split(/\s+/);
  if (parts.length < 2) return ctx.reply('Cú pháp: /tuchoi MÃ_ĐƠN [lý do]');
  const depId = parts[1];
  const reason = parts.slice(2).join(' ') || 'Không hợp lệ';
  const ref = db.collection('deposits').doc(depId);
  const snap = await ref.get();
  if (!snap.exists) return ctx.reply('Không tìm thấy đơn nạp.');
  const d = snap.data();
  if (d.status === 'Thành công' || d.status === 'Đã duyệt') return ctx.reply('Đơn đã duyệt, không thể từ chối.');
  await ref.update({ status: 'Từ chối', rejectReason: reason, rejectedAt: FieldValue.serverTimestamp() });
  await ctx.reply(`🚫 Đã từ chối <code>${esc(depId)}</code>. Lý do: ${esc(reason)}`, { parse_mode: 'HTML' });
  if (d.telegramChatId) {
    try {
      await bot.telegram.sendMessage(Number(d.telegramChatId),
        `🚫 Đơn nạp <code>${esc(depId)}</code> không được duyệt.\nLý do: ${esc(reason)}`, { parse_mode: 'HTML' });
    } catch (e) { console.warn('Không báo được khách:', e.description || e.message); }
  }
});

// ----- Admin: quản lý admin (chỉ chủ bot) -----
bot.command('themadmin', async ctx => {
  if (!isOwner(ctx.from.id)) return ctx.reply('Chỉ chủ bot mới thêm admin.');
  const id = (ctx.message.text.split(/\s+/)[1] || '');
  if (!/^\d+$/.test(id)) return ctx.reply('Cú pháp: /themadmin TELEGRAM_ID (số)');
  await db.collection('bot_admins').doc(id).set({ addedBy: String(ctx.from.id), addedAt: FieldValue.serverTimestamp() });
  return ctx.reply(`✅ Đã thêm admin <code>${id}</code>.`, { parse_mode: 'HTML' });
});

bot.command('xoaadmin', async ctx => {
  if (!isOwner(ctx.from.id)) return ctx.reply('Chỉ chủ bot mới xóa admin.');
  const id = Number(ctx.message.text.split(/\s+/)[1]);
  if (!Number.isInteger(id)) return ctx.reply('Cú pháp: /xoaadmin TELEGRAM_ID (số)');
  if (OWNER_IDS.has(id)) return ctx.reply('Không thể xóa chủ bot (đặt trong OWNER_IDS).');
  await db.collection('bot_admins').doc(String(id)).delete();
  return ctx.reply(`🗑️ Đã xóa admin <code>${id}</code>.`, { parse_mode: 'HTML' });
});

bot.command('dsadmin', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const owners = [...OWNER_IDS].map(i => `• <code>${i}</code> (chủ bot)`).join('\n') || '—';
  const snap = await db.collection('bot_admins').get();
  const extra = snap.docs.map(d => `• <code>${esc(d.id)}</code>`).join('\n') || '—';
  return ctx.reply(`<b>Chủ bot</b>\n${owners}\n\n<b>Admin</b>\n${extra}`, { parse_mode: 'HTML' });
});

// ----- Admin: thống kê, khóa tài khoản -----
bot.command('thongke', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const [users, pending] = await Promise.all([
    db.collection('users').get(),
    db.collection('deposits').where('status', '==', 'Chờ duyệt').get(),
  ]);
  const linked = users.docs.filter(u => u.data().telegramChatId).length;
  return ctx.reply(`<b>Thống kê</b>\nTổng tài khoản: ${users.size}\nĐã liên kết Telegram: ${linked}\n` +
    `Đơn nạp chờ duyệt: ${pending.size}\nLúc: ${nowVn()}`, { parse_mode: 'HTML' });
});

async function setBan(ctx, banned) {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  const id = ctx.message.text.split(/\s+/)[1] || '';
  if (!/^\d+$/.test(id)) return ctx.reply(`Cú pháp: /${banned ? 'ban' : 'unban'} TELEGRAM_ID`);
  const u = await db.collection('users').where('telegramChatId', '==', id).limit(1).get();
  if (u.empty) return ctx.reply('Không tìm thấy tài khoản liên kết với ID này.');
  await db.collection('users').doc(u.docs[0].id).set({ isBanned: banned }, { merge: true });
  return ctx.reply(`${banned ? '🔒 Đã khóa' : '🔓 Đã mở khóa'} tài khoản <code>${u.docs[0].id}</code>.`, { parse_mode: 'HTML' });
}
bot.command('ban', ctx => setBan(ctx, true));
bot.command('unban', ctx => setBan(ctx, false));

// ----- Admin: broadcast (nhóm / người dùng), có xem trước và xác nhận -----
const BC_NAMES = { group: 'Nhóm', users: 'Tất cả người dùng đã liên kết', all: 'Nhóm và người dùng' };

bot.command('broadcast', async ctx => {
  if (!(await isAdmin(ctx.from.id))) return ctx.reply('Bạn không có quyền dùng lệnh này.');
  ctx.session = { step: 'bc_target' };
  return ctx.reply('Gửi thông báo đến đâu?', Markup.inlineKeyboard([
    [Markup.button.callback('👥 Nhóm', 'bc:group')],
    [Markup.button.callback('📣 Tất cả người dùng đã liên kết', 'bc:users')],
    [Markup.button.callback('🌐 Cả nhóm và người dùng', 'bc:all')],
    [Markup.button.callback('❌ Hủy', 'bc:cancel')],
  ]));
});

bot.action(/^bc:(group|users|all|cancel)$/, async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx.from.id))) return;
  if (ctx.match[1] === 'cancel') { ctx.session = {}; return ctx.editMessageText('Đã hủy.'); }
  ctx.session = { step: 'bc_text', target: ctx.match[1] };
  return ctx.editMessageText('Nhập <b>nội dung thông báo</b> (có thể dùng HTML: &lt;b&gt;, &lt;i&gt;).\nGõ /huy để thoát.', { parse_mode: 'HTML' });
});

async function handleBroadcastText(ctx, text) {
  if (!text.trim()) return ctx.reply('Nội dung trống. Nhập lại.');
  ctx.session.text = text;
  ctx.session.step = 'bc_confirm';
  return ctx.reply(`<b>Xem trước</b> (gửi tới: ${BC_NAMES[ctx.session.target]})\n\n${text}\n\nXác nhận gửi?`, {
    parse_mode: 'HTML',
    ...Markup.inlineKeyboard([[
      Markup.button.callback('🚀 Gửi ngay', 'bcc:yes'),
      Markup.button.callback('❌ Hủy', 'bcc:no'),
    ]]),
  });
}

bot.action('bcc:no', async ctx => { await ctx.answerCbQuery(); ctx.session = {}; return ctx.editMessageText('Đã hủy gửi thông báo.'); });
bot.action('bcc:yes', async ctx => {
  await ctx.answerCbQuery();
  if (!(await isAdmin(ctx.from.id))) return;
  const { target, text } = ctx.session || {};
  ctx.session = {};
  if (!target || !text) return ctx.editMessageText('Phiên đã hết hạn. Bấm /broadcast để làm lại.');

  await ctx.editMessageText('Đang gửi... (danh sách lớn có thể mất vài phút)');
  let ok = 0, fail = 0;
  const send = async chatId => {
    try { await bot.telegram.sendMessage(chatId, text, { parse_mode: 'HTML' }); ok++; }
    catch (e) { fail++; }
    await sleep(50); // tránh vượt giới hạn gửi của Telegram
  };

  if ((target === 'group' || target === 'all') && GROUP_CHAT_ID) await send(Number(GROUP_CHAT_ID));
  else if (target === 'group' || target === 'all') fail++;

  if (target === 'users' || target === 'all') {
    const snap = await db.collection('users').where('telegramChatId', '>', '').get();
    const seen = new Set();
    for (const d of snap.docs) {
      const chat = d.data().telegramChatId;
      if (!chat || seen.has(chat)) continue;
      seen.add(chat);
      await send(Number(chat));
    }
  }
  await ctx.reply(`✅ Hoàn tất. Thành công: ${ok}, lỗi: ${fail}.`);
});

// ----- Nhận tin nhắn có nội dung: xử lý theo bước đang chờ -----
bot.on('text', async ctx => {
  const step = ctx.session?.step;
  if (!step || ctx.message.text.startsWith('/')) return;
  const text = ctx.message.text;
  try {
    if (step === 'link') return await handleLinkKey(ctx, text);
    if (step === 'dep_amount') return await handleDepositAmount(ctx, text);
    if (step === 'ord_service') return await handleOrderService(ctx, text);
    if (step === 'ord_link') return await handleOrderLink(ctx, text);
    if (step === 'ord_qty') return await handleOrderQty(ctx, text);
    if (step === 'bc_text') return await handleBroadcastText(ctx, text);
  } catch (e) {
    console.error('Lỗi xử lý bước', step, e);
    return ctx.reply('Có lỗi xảy ra, thử lại sau hoặc gõ /huy.');
  }
});

bot.catch((err, ctx) => console.error('Lỗi bot:', ctx?.updateType, err));

// ============================== KHỞI ĐỘNG ==============================
(async () => {
  // Ghi admin phụ vào Firestore (nếu chưa có)
  for (const id of EXTRA_ADMIN_IDS) {
    const ref = db.collection('bot_admins').doc(String(id));
    if (!(await ref.get()).exists) await ref.set({ addedBy: 'env', addedAt: FieldValue.serverTimestamp() });
  }
  await bot.launch();
  console.log(`Bot đang chạy. Chủ bot: ${[...OWNER_IDS].join(', ')}`);
})().catch(err => { console.error('Không khởi động được:', err); process.exit(1); });

process.once('SIGINT', () => bot.stop('SIGINT'));
process.once('SIGTERM', () => bot.stop('SIGTERM'));
