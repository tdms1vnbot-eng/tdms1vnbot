// botApi.js - Backend nhận yêu cầu đặt đơn từ bot Telegram (route: POST /api/bot/orders).
// Bảo vệ bằng header x-bot-secret (biến BOT_API_SECRET trên Railway). Giá tính ở server, không tin giá từ bot.
const express = require('express');
const crypto = require('crypto');

const router = express.Router();
const SECRET = () => String(process.env.BOT_API_SECRET || '').trim();

function safeEqual(a, b) {
  const x = Buffer.from(String(a || '')), y = Buffer.from(String(b || ''));
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

router.post('/bot/orders', express.json(), async (req, res) => {
  const db = req.app.locals.db, adm = req.app.locals.admin;
  if (!SECRET() || !safeEqual(req.get('x-bot-secret'), SECRET())) return res.status(403).json({ error: 'Forbidden' });
  try {
    const telegramId = String(req.body?.telegramId || '');
    const serviceId = String(req.body?.serviceId || '').trim();
    const link = String(req.body?.link || '').trim();
    const quantity = Number(req.body?.quantity);
    if (!/^\d+$/.test(telegramId)) return res.status(400).json({ error: 'Thiếu telegramId' });
    if (!/^https?:\/\//.test(link)) return res.status(400).json({ error: 'Link không hợp lệ' });
    if (!Number.isInteger(quantity) || quantity <= 0) return res.status(400).json({ error: 'Số lượng không hợp lệ' });

    const userSnap = await db.collection('users').where('telegramChatId', '==', telegramId).limit(1).get();
    if (userSnap.empty) return res.status(400).json({ error: 'Tài khoản chưa liên kết' });
    const userRef = userSnap.docs[0].ref;
    const svc = await db.collection('services').doc(serviceId).get();
    if (!svc.exists || svc.data().active === false) return res.status(400).json({ error: 'Dịch vụ không tồn tại hoặc đang tạm ngừng' });
    const s = svc.data();
    if (quantity < Number(s.min || 1) || quantity > Number(s.max || 1000000)) {
      return res.status(400).json({ error: `Số lượng phải từ ${s.min} đến ${s.max}` });
    }
    const total = Math.round(Number(s.pricePer1000 || 0) * quantity / 1000);
    if (total <= 0) return res.status(400).json({ error: 'Dịch vụ chưa có giá' });

    const orderRef = db.collection('orders').doc();
    const out = await db.runTransaction(async tx => {
      const u = (await tx.get(userRef)).data() || {};
      if (u.isBanned) throw new Error('Tài khoản bị khóa');
      const balance = Number(u.balance || 0);
      if (balance < total) throw new Error(`Số dư không đủ (hiện ${balance}, cần ${total})`);
      const next = balance - total;
      tx.update(userRef, { balance: next, updatedAt: adm.firestore.FieldValue.serverTimestamp() });
      tx.set(orderRef, {
        uid: userRef.id, serviceId, serviceName: s.name || serviceId, link, quantity, totalPrice: total,
        status: 'Chờ xử lý', source: 'telegram-bot', createdAt: adm.firestore.FieldValue.serverTimestamp(),
      });
      tx.set(db.collection('balance_logs').doc(), {
        uid: userRef.id, amount: -total, type: 'debit', reason: `Đơn ${orderRef.id} (bot)`,
        oldBalance: balance, newBalance: next, adminAction: 'bot_order', createdAt: adm.firestore.FieldValue.serverTimestamp(),
      });
      return { balance: next };
    });
    return res.json({ ok: true, orderId: orderRef.id, totalPrice: total, balance: out.balance });
  } catch (e) {
    return res.status(400).json({ error: e.message || 'Không tạo được đơn' });
  }
});

module.exports = router;
