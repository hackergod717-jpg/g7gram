#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
التحكم ببوت G7gram من Python — مكتبة قياسية فقط، بدون تثبيت أي شيء.

الخطوات:
  1) افتح تطبيق G7gram ← البوتات ← اصنع بوتاً وانسخ التوكن.
  2) ضع التوكن ورابط خادمك تحت (TOKEN و SERVER_URL).
  3) شغّل:  python3 g7gram_bot.py
  4) راسل بوتك من التطبيق: /start و /help و /id و /echo نص
     وسيطبع البرنامج Chat ID لكل رسالة ويرد عليها.

هذا بوت نظام G7gram فقط، ليس Telegram ولا يستخدم توكناته أو خوادمه.
"""
import base64
import json
import mimetypes
import os
import time
import urllib.error
import urllib.parse
import urllib.request

# ===== عدّل هنا =====
TOKEN = os.environ.get("G7GRAM_BOT_TOKEN", "ضع-توكن-بوتك-هنا")
SERVER_URL = os.environ.get("G7GRAM_SERVER_URL", "https://g7gram-production.up.railway.app")
# =====================


class G7Bot:
    """عميل بسيط لـ Bot API الخاص بـ G7gram."""

    def __init__(self, token, server_url):
        self.token = token.strip()
        self.server_url = server_url.rstrip("/")

    def _call(self, method, params=None, post=True):
        url = f"{self.server_url}/bot{self.token}/{method}"
        data = None
        headers = {"Content-Type": "application/json"}
        if post:
            data = json.dumps(params or {}).encode("utf-8")
        elif params:
            url += "?" + urllib.parse.urlencode(params)
        req = urllib.request.Request(url, data=data, headers=headers,
                                     method="POST" if post else "GET")
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                result = json.loads(resp.read().decode("utf-8"))
        except urllib.error.HTTPError as e:
            result = json.loads(e.read().decode("utf-8") or "{}")
            raise RuntimeError(f"{method} failed: {result.get('error', e.code)}")
        if not result.get("ok"):
            raise RuntimeError(f"{method} failed: {result.get('error')}")
        return result["result"]

    def get_me(self):
        """معلومات البوت: id, chatId, name, username."""
        return self._call("getMe", post=False)

    def send_message(self, chat_id, text):
        """إرسال رسالة إلى Chat ID مستخدم، أو مجموعة/قناة (رقم سالب،
        بشرط أن يكون البوت عضواً فيها)."""
        return self._call("sendMessage", {"chat_id": chat_id, "text": text})

    def send_document(self, chat_id, file_path, caption=""):
        """إرسال ملف (حتى 10MB) إلى Chat ID مستخدم أو مجموعة/قناة."""
        with open(file_path, "rb") as fh:
            data = fh.read()
        if len(data) > 10 * 1024 * 1024:
            raise ValueError("الملف أكبر من 10MB")
        return self._call("sendDocument", {
            "chat_id": chat_id, "caption": caption,
            "file_name": os.path.basename(file_path),
            "mime": mimetypes.guess_type(file_path)[0] or "application/octet-stream",
            "dataBase64": base64.b64encode(data).decode("ascii"),
        })

    def send_photo(self, chat_id, file_path, caption=""):
        """إرسال صورة — نفس send_document، وتظهر كمعاينة داخل التطبيق."""
        return self.send_document(chat_id, file_path, caption)

    def get_updates(self, offset=0):
        """رسائل واردة للبوت. كل تحديث: update_id و message وفيها
        message.chat.id و message.from.id و message.text."""
        return self._call("getUpdates", {"offset": offset}, post=False)

    def handle(self, message):
        """منطق الرد الافتراضي — عدّله كما تريد."""
        text = (message.get("text") or "").strip()
        chat_id = message["chat"]["id"]
        sender_id = message["from"]["id"]
        doc = message.get("document")
        if doc:
            print(f"ملف من Chat ID={sender_id}: {doc.get('file_name')} ({doc.get('file_size')} bytes)")
            self.send_message(chat_id, f"وصلني الملف «{doc.get('file_name')}» 📎")
            if not text:
                return
        print(f"رسالة من Chat ID={sender_id} في محادثة {chat_id}: {text}")
        if text.startswith("/start"):
            self.send_message(chat_id, "أهلاً! أنا بوتك على G7gram 🐍 اكتب /help")
        elif text.startswith("/help"):
            self.send_message(chat_id, "الأوامر:\n/start — بدء\n/help — مساعدة\n/id — عرض Chat ID\n/echo نص — تكرار النص")
        elif text.startswith("/id"):
            self.send_message(chat_id, f"Chat ID مالك: {sender_id}\nChat ID المحادثة: {chat_id}")
        elif text.startswith("/echo "):
            self.send_message(chat_id, text[6:])
        else:
            self.send_message(chat_id, f"وصلتني رسالتك من Python: {text}")

    def run_polling(self, interval=2):
        me = self.get_me()
        print(f"البوت يعمل: @{me['username']} (Bot ID: {me['chatId']}) على {self.server_url}")
        print("راسل بوتك من تطبيق G7gram… (Ctrl+C للإيقاف)")
        offset = 0
        # تخطَّ الرسائل القديمة عند أول تشغيل
        existing = self.get_updates(0)
        if existing:
            offset = existing[-1]["update_id"] + 1
        while True:
            try:
                for update in self.get_updates(offset):
                    offset = update["update_id"] + 1
                    self.handle(update["message"])
            except KeyboardInterrupt:
                print("\nتوقف البوت.")
                return
            except Exception as e:
                print("خطأ:", e)
            time.sleep(interval)


if __name__ == "__main__":
    if "ضع-" in TOKEN:
        raise SystemExit("ضع توكن بوتك أولاً في TOKEN أعلى الملف، أو عيّن G7GRAM_BOT_TOKEN")
    G7Bot(TOKEN, SERVER_URL).run_polling()
