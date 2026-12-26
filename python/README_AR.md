# التحكم ببوت G7gram من Python 🐍

بوتك في G7gram له **توكن** و **Bot ID** خاصان بنظام G7gram فقط
(ليس Telegram، ولا يعمل توكنه على Telegram والعكس).

## الخطوات

1. افتح تطبيق **G7gram** ← تبويب **البوتات** ← اصنع بوتاً (اسم مستخدم ينتهي بـ `bot`) وانسخ **التوكن**.
2. افتح ملف `g7gram_bot.py` وضع في الأعلى:
   ```python
   TOKEN = "G7GRAM-BOT-....-...."          # توكن بوتك
   SERVER_URL = "https://g7gram.onrender.com"  # رابط خادمك بعد النشر
   ```
   أو عيّن متغيري البيئة `G7GRAM_BOT_TOKEN` و `G7GRAM_SERVER_URL` بدل تعديل الملف.
3. شغّله (Python 3 فقط، بدون تثبيت أي مكتبة):
   ```bash
   python3 g7gram_bot.py
   ```
4. من التطبيق راسل بوتك: `/start` ثم `/help` ثم `/id` ثم `/echo مرحبا`.
   البرنامج يطبع **Chat ID** لكل مرسل ويرد عليه.

## استخدام المكتبة في كودك

```python
from g7gram_bot import G7Bot

bot = G7Bot(TOKEN, SERVER_URL)
print(bot.get_me())                       # id / chatId / username
bot.send_message(100000001, "هلا!")       # Chat ID مستخدم (من /id داخل التطبيق)
bot.send_message(-1000500000001, "هلا مجموعة!")  # Chat ID مجموعة (البوت عضو فيها)
updates = bot.get_updates(offset=0)       # رسائل واردة
for u in updates:
    msg = u["message"]
    print(u["update_id"], msg["chat"]["id"], msg["from"]["id"], msg["text"])
bot.run_polling()                         # حلقة استقبال ورد جاهزة
```

## Bot API (لأي لغة)

| الطلب | الوصف |
|---|---|
| `GET /bot<token>/getMe` | معلومات البوت |
| `POST /bot<token>/sendMessage` مع `{"chat_id": ..., "text": "..."}` | إرسال رسالة |
| `GET /bot<token>/getUpdates?offset=<update_id>` | الرسائل الواردة من هذا الرقم |

- `chat_id` للمستخدم = Chat ID الظاهر في حسابه أو من أمر `/id` عند مراسلة البوت.
- `chat_id` للمجموعة/القناة = الرقم السالب الظاهر في معلوماتها، ويجب أن يكون البوت **عضواً** فيها
  (أضفه من معلومات المجموعة ← إضافة عضو)، وفي القناة يجب أن يكون مالك القناة هو مالك البوت أو البوت مشرفاً.
- حافظ على التوكن سراً: من يملكه يتحكم ببوتك. إذا تسرّب، جدّده من تبويب البوتات في التطبيق فيُلغى القديم فوراً.
