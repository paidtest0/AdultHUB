import { generateLoginId, generatePassword, hashPassword } from './crypto.js';

async function tgApi(token, method, payload) {
  const res = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(payload),
  });
  return res.json();
}

export async function sendTgMessage(token, chatId, text, replyMarkup = null) {
  const payload = {
    chat_id: chatId,
    text,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
  };
  if (replyMarkup) payload.reply_markup = replyMarkup;
  return tgApi(token, 'sendMessage', payload);
}

// Telegram से फोटो/छोटी वीडियो डाउनलोड करके Supabase Storage में अपलोड करना
async function transferTelegramFileToSupabase(botToken, fileId, folder, supabase, supabaseUrl) {
  const fileInfo = await tgApi(botToken, 'getFile', { file_id: fileId });
  if (!fileInfo.ok || !fileInfo.result?.file_path) {
    throw new Error('Telegram file too large (>20MB) or unavailable. Please send a direct URL.');
  }

  const tgFileUrl = `https://api.telegram.org/file/bot${botToken}/${fileInfo.result.file_path}`;
  const fileRes = await fetch(tgFileUrl);
  const buffer = await fileRes.arrayBuffer();

  const ext = fileInfo.result.file_path.split('.').pop() || 'bin';
  const fileName = `${folder}/${Date.now()}-${crypto.randomUUID().slice(0, 8)}.${ext}`;
  const contentType = fileRes.headers.get('content-type') || 'application/octet-stream';

  const { error } = await supabase.storage
    .from('media')
    .upload(fileName, buffer, { contentType, upsert: false });

  if (error) throw new Error('Storage upload failed: ' + error.message);

  return `${supabaseUrl}/storage/v1/object/public/media/${fileName}`;
}

// जब वेबसाइट पर नया पेमेंट आए तो Admin को Telegram पर अलर्ट भेजें
export async function notifyAdminNewPayment(env, payment) {
  const text =
    `💳 <b>New VIP Payment Request #${payment.id}</b>\n\n` +
    `👤 <b>Contact:</b> <code>${payment.customer_contact}</code>\n` +
    `📦 <b>Plan:</b> ${payment.plan_name} (₹${payment.amount})\n` +
    `🧾 <b>Ref / UTR:</b> <code>${payment.transaction_ref}</code>\n\n` +
    `Verify payment and click below to generate credentials:`;

  const keyboard = {
    inline_keyboard: [
      [
        { text: '✅ Approve & Gen ID', callback_data: `approve:${payment.id}` },
        { text: '❌ Reject', callback_data: `reject:${payment.id}` },
      ],
    ],
  };

  await sendTgMessage(env.TELEGRAM_BOT_TOKEN, env.ADMIN_TELEGRAM_ID, text, keyboard);
}

function getMainMenuKeyboard() {
  return {
    inline_keyboard: [
      [
        { text: '📤 Upload Video', callback_data: 'upload_start' },
        { text: '⏳ Pending Payments', callback_data: 'list_pending' },
      ],
      [
        { text: '🎬 Manage Videos', callback_data: 'list_videos' },
        { text: '👥 Manage VIP Users', callback_data: 'list_users' },
      ],
      [
        { text: '🔑 Instant 30d VIP ID', callback_data: 'gen_vip_30' },
        { text: '📊 Stats', callback_data: 'stats' },
      ],
    ],
  };
}

async function approvePaymentById(paymentId, supabase) {
  const { data: payment } = await supabase
    .from('payment_requests')
    .select('*')
    .eq('id', paymentId)
    .single();

  if (!payment || payment.status !== 'pending') {
    return { error: 'Payment request not found or already processed.' };
  }

  const days = payment.plan_name.toLowerCase().includes('year')
    ? 365
    : payment.plan_name.toLowerCase().includes('quarter')
    ? 90
    : 30;

  const loginId = generateLoginId();
  const plainPassword = generatePassword(10);
  const passwordHash = await hashPassword(plainPassword);
  const expiresAt = new Date(Date.now() + days * 86400000).toISOString();

  const { error: userErr } = await supabase.from('users').insert({
    login_id: loginId,
    password_hash: passwordHash,
    plan_name: payment.plan_name,
    expires_at: expiresAt,
  });

  if (userErr) return { error: userErr.message };

  await supabase
    .from('payment_requests')
    .update({ status: 'approved', generated_login_id: loginId })
    .eq('id', paymentId);

  return {
    loginId,
    plainPassword,
    expiresAt: expiresAt.slice(0, 10),
    contact: payment.customer_contact,
    plan: payment.plan_name,
  };
}

export async function handleTelegramUpdate(update, env, supabase) {
  const botToken = env.TELEGRAM_BOT_TOKEN;
  const adminId = String(env.ADMIN_TELEGRAM_ID);

  // --- 1. INLINE BUTTON CALLBACKS ---
  if (update.callback_query) {
    const cb = update.callback_query;
    const chatId = String(cb.message.chat.id);
    if (chatId !== adminId) return;

    await tgApi(botToken, 'answerCallbackQuery', { callback_query_id: cb.id });
    const data = cb.data || '';

    // Approve Payment
    if (data.startsWith('approve:')) {
      const id = Number(data.split(':')[1]);
      const res = await approvePaymentById(id, supabase);
      if (res.error) {
        return sendTgMessage(botToken, chatId, `⚠️ ${res.error}`);
      }
      return sendTgMessage(
        botToken,
        chatId,
        `✅ <b>Payment #${id} Approved!</b>\n\n` +
          `Send these details to <b>${res.contact}</b>:\n\n` +
          `🆔 <b>Login ID:</b> <code>${res.loginId}</code>\n` +
          `🔐 <b>Password:</b> <code>${res.plainPassword}</code>\n` +
          `📅 <b>Valid Till:</b> ${res.expiresAt} (${res.plan})`
      );
    }

    // Reject Payment
    if (data.startsWith('reject:')) {
      const id = Number(data.split(':')[1]);
      await supabase.from('payment_requests').update({ status: 'rejected' }).eq('id', id);
      return sendTgMessage(botToken, chatId, `❌ Payment Request #${id} marked as Rejected.`);
    }

    // Start Upload Wizard
    if (data === 'upload_start') {
      await supabase.from('bot_sessions').upsert({
        chat_id: chatId,
        step: 'await_title',
        draft: {},
        updated_at: new Date().toISOString(),
      });
      return sendTgMessage(
        botToken,
        chatId,
        `🎬 <b>Upload Wizard Started</b> (Send /cancel anytime to stop)\n\nStep 1/5: Send the <b>Video Title</b>:`
      );
    }

    // Wizard Step: Tier Selection
    if (data.startsWith('tier:')) {
      const tier = data.split(':')[1];
      const { data: sess } = await supabase.from('bot_sessions').select('*').eq('chat_id', chatId).single();
      if (!sess || sess.step !== 'await_tier') return;

      const draft = { ...sess.draft, access_tier: tier };
      await supabase.from('bot_sessions').update({ step: 'await_thumb', draft }).eq('chat_id', chatId);
      return sendTgMessage(
        botToken,
        chatId,
        `✅ Tier set to: <b>${tier.toUpperCase()}</b>\n\nStep 4/5: Send a <b>Thumbnail Photo</b> directly here OR paste an <b>Image URL</b>:`
      );
    }

    // List Pending Payments
    if (data === 'list_pending') {
      const { data: pending } = await supabase
        .from('payment_requests')
        .select('*')
        .eq('status', 'pending')
        .order('created_at', { ascending: false })
        .limit(10);

      if (!pending || pending.length === 0) {
        return sendTgMessage(botToken, chatId, `✨ No pending payment requests.`);
      }
      for (const p of pending) {
        await notifyAdminNewPayment(env, p);
      }
      return;
    }

    // List Videos
    if (data === 'list_videos') {
      const { data: vids } = await supabase
        .from('videos')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(8);

      if (!vids || vids.length === 0) {
        return sendTgMessage(botToken, chatId, `📭 No videos uploaded yet.`);
      }
      for (const v of vids) {
        const badge = v.access_tier === 'premium' ? '👑 VIP' : '🆓 FREE';
        await sendTgMessage(
          botToken,
          chatId,
          `#${v.id} | ${badge} | <b>${v.title}</b>\n📂 ${v.category} • 👁 ${v.views} views`,
          {
            inline_keyboard: [
              [
                { text: '🔄 Toggle Free/VIP', callback_data: `toggle_vid:${v.id}` },
                { text: '🗑 Delete', callback_data: `del_vid:${v.id}` },
              ],
            ],
          }
        );
      }
      return;
    }

    if (data.startsWith('toggle_vid:')) {
      const id = Number(data.split(':')[1]);
      const { data: vid } = await supabase.from('videos').select('access_tier, title').eq('id', id).single();
      if (!vid) return;
      const newTier = vid.access_tier === 'premium' ? 'free' : 'premium';
      await supabase.from('videos').update({ access_tier: newTier }).eq('id', id);
      return sendTgMessage(botToken, chatId, `🔄 <b>${vid.title}</b> is now <b>${newTier.toUpperCase()}</b>.`);
    }

    if (data.startsWith('del_vid:')) {
      const id = Number(data.split(':')[1]);
      await supabase.from('videos').delete().eq('id', id);
      return sendTgMessage(botToken, chatId, `🗑 Video #${id} deleted.`);
    }

    // List VIP Users
    if (data === 'list_users') {
      const { data: users } = await supabase
        .from('users')
        .select('*')
        .order('created_at', { ascending: false })
        .limit(8);

      if (!users || users.length === 0) {
        return sendTgMessage(botToken, chatId, `👥 No VIP users found.`);
      }
      for (const u of users) {
        const st = u.status === 'active' ? '🟢 Active' : '🔴 Blocked';
        await sendTgMessage(
          botToken,
          chatId,
          `<code>${u.login_id}</code> | ${st}\n📦 ${u.plan_name} | Exp: ${u.expires_at.slice(0, 10)}`,
          {
            inline_keyboard: [
              [
                { text: u.status === 'active' ? '🚫 Block' : '✅ Unblock', callback_data: `block_user:${u.id}` },
                { text: '➕ +30 Days', callback_data: `extend_user:${u.id}` },
              ],
            ],
          }
        );
      }
      return;
    }

    if (data.startsWith('block_user:')) {
      const id = Number(data.split(':')[1]);
      const { data: u } = await supabase.from('users').select('status, login_id').eq('id', id).single();
      if (!u) return;
      const newStatus = u.status === 'active' ? 'blocked' : 'active';
      await supabase
        .from('users')
        .update({ status: newStatus, active_session_token: null })
        .eq('id', id);
      return sendTgMessage(botToken, chatId, `👤 User <code>${u.login_id}</code> is now <b>${newStatus.toUpperCase()}</b>.`);
    }

    if (data.startsWith('extend_user:')) {
      const id = Number(data.split(':')[1]);
      const { data: u } = await supabase.from('users').select('expires_at, login_id').eq('id', id).single();
      if (!u) return;
      const base = Math.max(Date.now(), new Date(u.expires_at).getTime());
      const newExp = new Date(base + 30 * 86400000).toISOString();
      await supabase.from('users').update({ expires_at: newExp }).eq('id', id);
      return sendTgMessage(botToken, chatId, `📅 Extended <code>${u.login_id}</code> till <b>${newExp.slice(0, 10)}</b>.`);
    }

    // Instant VIP ID Generator
    if (data === 'gen_vip_30') {
      const loginId = generateLoginId();
      const plainPassword = generatePassword(10);
      const passwordHash = await hashPassword(plainPassword);
      const expiresAt = new Date(Date.now() + 30 * 86400000).toISOString();

      await supabase.from('users').insert({
        login_id: loginId,
        password_hash: passwordHash,
        plan_name: 'Admin-30d',
        expires_at: expiresAt,
      });

      return sendTgMessage(
        botToken,
        chatId,
        `🔑 <b>Instant VIP Created (30 Days):</b>\n\n` +
          `🆔 <b>Login ID:</b> <code>${loginId}</code>\n` +
          `🔐 <b>Password:</b> <code>${plainPassword}</code>`
      );
    }

    // Stats
    if (data === 'stats') {
      const [{ count: vidCount }, { count: userCount }, { count: pendCount }] = await Promise.all([
        supabase.from('videos').select('*', { count: 'exact', head: true }),
        supabase.from('users').select('*', { count: 'exact', head: true }).eq('status', 'active'),
        supabase.from('payment_requests').select('*', { count: 'exact', head: true }).eq('status', 'pending'),
      ]);

      return sendTgMessage(
        botToken,
        chatId,
        `📊 <b>Platform Statistics</b>\n\n` +
          `🎬 Total Videos: <b>${vidCount || 0}</b>\n` +
          `👑 Active VIP Users: <b>${userCount || 0}</b>\n` +
          `⏳ Pending Payments: <b>${pendCount || 0}</b>`
      );
    }
    return;
  }

  // --- 2. TEXT / MEDIA MESSAGES ---
  const msg = update.message;
  if (!msg) return;

  const chatId = String(msg.chat.id);
  if (chatId !== adminId) {
    return sendTgMessage(botToken, chatId, '⛔ Unauthorized. This is a private Admin Bot.');
  }

  const text = (msg.text || '').trim();

  // Commands
  if (text === '/start' || text === '/menu' || text === '/help') {
    await supabase.from('bot_sessions').delete().eq('chat_id', chatId);
    return sendTgMessage(
      botToken,
      chatId,
      `🎛 <b>NOX STREAM — Telegram Admin Panel</b>\n\n` +
        `Use buttons below or quick commands:\n` +
        `• <code>/upload</code> — Step-by-step Video Upload\n` +
        `• <code>/setpay your@upi | Crypto Note</code> — Update UPI/Payment info\n` +
        `• <code>/genuser 30</code> — Create custom VIP ID for X days`,
      getMainMenuKeyboard()
    );
  }

  if (text === '/cancel') {
    await supabase.from('bot_sessions').delete().eq('chat_id', chatId);
    return sendTgMessage(botToken, chatId, '🚫 Operation cancelled.', getMainMenuKeyboard());
  }

  if (text === '/upload') {
    await supabase.from('bot_sessions').upsert({
      chat_id: chatId,
      step: 'await_title',
      draft: {},
      updated_at: new Date().toISOString(),
    });
    return sendTgMessage(botToken, chatId, `🎬 <b>Upload Wizard Started</b>\n\nStep 1/5: Send the <b>Video Title</b>:`);
  }

  if (text.startsWith('/setpay ')) {
    const raw = text.replace('/setpay ', '').trim();
    const [upi, note] = raw.split('|').map((s) => s.trim());
    if (!upi) return sendTgMessage(botToken, chatId, 'Format: <code>/setpay upi@bank | Optional Note</code>');

    const { data: existing } = await supabase.from('site_settings').select('value').eq('key', 'payment_config').single();
    const updated = {
      ...(existing?.value || {}),
      upi_id: upi,
      note: note || existing?.value?.note || '',
    };
    await supabase.from('site_settings').upsert({ key: 'payment_config', value: updated });
    return sendTgMessage(botToken, chatId, `💳 Payment details updated live on website!\nUPI: <code>${upi}</code>`);
  }

  if (text.startsWith('/genuser')) {
    const days = parseInt(text.split(' ')[1] || '30', 10) || 30;
    const loginId = generateLoginId();
    const plainPassword = generatePassword(10);
    const passwordHash = await hashPassword(plainPassword);
    const expiresAt = new Date(Date.now() + days * 86400000).toISOString();

    await supabase.from('users').insert({
      login_id: loginId,
      password_hash: passwordHash,
      plan_name: `Admin-${days}d`,
      expires_at: expiresAt,
    });
    return sendTgMessage(
      botToken,
      chatId,
      `🔑 <b>VIP Generated (${days} Days)</b>\n🆔 <code>${loginId}</code>\n🔐 <code>${plainPassword}</code>`
    );
  }

  // --- 3. UPLOAD WIZARD STEPS ---
  const { data: sess } = await supabase.from('bot_sessions').select('*').eq('chat_id', chatId).single();
  if (!sess) {
    return sendTgMessage(botToken, chatId, 'Send /menu to open Admin controls.');
  }

  if (sess.step === 'await_title' && text) {
    const draft = { ...sess.draft, title: text };
    await supabase.from('bot_sessions').update({ step: 'await_category', draft }).eq('chat_id', chatId);
    return sendTgMessage(botToken, chatId, `Step 2/5: Send <b>Category</b> (e.g., Studio, Exclusive, Solo):`);
  }

  if (sess.step === 'await_category' && text) {
    const draft = { ...sess.draft, category: text };
    await supabase.from('bot_sessions').update({ step: 'await_tier', draft }).eq('chat_id', chatId);
    return sendTgMessage(botToken, chatId, `Step 3/5: Choose Access Tier:`, {
      inline_keyboard: [
        [
          { text: '🆓 Free Access', callback_data: 'tier:free' },
          { text: '👑 VIP Exclusive', callback_data: 'tier:premium' },
        ],
      ],
    });
  }

  if (sess.step === 'await_thumb') {
    try {
      let thumbUrl = '';
      if (msg.photo && msg.photo.length > 0) {
        const bestPhoto = msg.photo[msg.photo.length - 1];
        thumbUrl = await transferTelegramFileToSupabase(botToken, bestPhoto.file_id, 'thumbs', supabase, env.SUPABASE_URL);
      } else if (text.startsWith('http')) {
        thumbUrl = text;
      } else {
        return sendTgMessage(botToken, chatId, '⚠️ Please send an Image or valid https:// Thumbnail URL.');
      }

      const draft = { ...sess.draft, thumbnail_url: thumbUrl };
      await supabase.from('bot_sessions').update({ step: 'await_video', draft }).eq('chat_id', chatId);
      return sendTgMessage(
        botToken,
        chatId,
        `✅ Thumbnail saved!\n\nStep 5/5: Now send the <b>Video URL</b> (.mp4 / .m3u8 / embed link) OR upload a video (<20MB) directly:`
      );
    } catch (err) {
      return sendTgMessage(botToken, chatId, `❌ Error: ${err.message}`);
    }
  }

  if (sess.step === 'await_video') {
    try {
      let videoUrl = '';
      let duration = '10:00';

      if (msg.video) {
        videoUrl = await transferTelegramFileToSupabase(botToken, msg.video.file_id, 'videos', supabase, env.SUPABASE_URL);
        if (msg.video.duration) {
          const m = Math.floor(msg.video.duration / 60).toString().padStart(2, '0');
          const s = (msg.video.duration % 60).toString().padStart(2, '0');
          duration = `${m}:${s}`;
        }
      } else if (text.startsWith('http')) {
        videoUrl = text;
      } else {
        return sendTgMessage(botToken, chatId, '⚠️ Please send a Video file (<20MB) or valid https:// Video URL.');
      }

      const finalVideo = {
        title: sess.draft.title,
        category: sess.draft.category,
        access_tier: sess.draft.access_tier,
        thumbnail_url: sess.draft.thumbnail_url,
        video_url: videoUrl,
        duration,
      };

      const { data: inserted, error } = await supabase.from('videos').insert(finalVideo).select().single();
      await supabase.from('bot_sessions').delete().eq('chat_id', chatId);

      if (error) return sendTgMessage(botToken, chatId, `❌ DB Error: ${error.message}`);

      return sendTgMessage(
        botToken,
        chatId,
        `🎉 <b>Published Live on Website!</b>\n\n` +
          `🆔 ID: #${inserted.id}\n` +
          `🎬 Title: <b>${inserted.title}</b>\n` +
          `🏷 Tier: <b>${inserted.access_tier.toUpperCase()}</b>`,
        getMainMenuKeyboard()
      );
    } catch (err) {
      return sendTgMessage(botToken, chatId, `❌ Error: ${err.message}`);
    }
  }
}
