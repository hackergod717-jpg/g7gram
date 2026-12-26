# نشر G7gram v2 على Render — خطوات بالعربي

v2 فيها: دخول أولاً بدون أشخاص تجريبيين، مجموعات وقنوات، تخطيط تابلت بعمودين،
وتحكم بالبوت من Python (`python/g7gram_bot.py`).

أنت أنشأت حساب Render بنفسك ✓. لا تشارك كلمة سر Render أو GitHub أو أي رمز تحقق مع أي أحد، ولا مع Muse. أنت تسجّل الدخول وتنشر بنفسك، وأنا أجهّز لك الملفات والإعدادات.

## 1) إنشاء مستودع GitHub باسم g7gram

1. ادخل github.com بحسابك.
2. اضغط **+** أعلى الصفحة ← **New repository**.
3. اسم المستودع: `g7gram`
4. اختر **Private** (خاص) حتى لا يكون كودك عاماً.
5. لا تضف README من GitHub (عندنا واحد جاهز)، واضغط **Create repository**.

## 2) رفع المشروع إلى المستودع

الطريقة الأسهل بدون أوامر:

1. في صفحة المستودع الجديد اضغط **uploading an existing file**.
2. ارفع **كل ملفات مجلد المشروع** `telegram-like-app` كما هي، بحيث يكون في جذر المستودع:
   `index.html` و`logo.svg` و`logo.png` و`render.yaml` و`README.md` ومجلد `server/`.
   - مهم: لا ترفع مجلد `server/node_modules` ولا ملف `server/data/db.json` ولا أي ملف `.env` فيه أسرار.
3. اضغط **Commit changes**.

أو من حاسوبك إن عندك Git:

```bash
cd telegram-like-app
git init
git add .
git commit -m "G7gram v2"
git branch -M main
git remote add origin https://github.com/<اسم-حسابك>/g7gram.git
git push -u origin main
```

## 3) ربط Render بـ GitHub (إذا لم يكن مربوطاً)

حساب Render عندك غير مربوط بـ GitHub بعد. من داخل Render:
**New + ← Web Service ← Connect GitHub / Configure account**، ثم وافق على
ربط Render من صفحة GitHub الرسمية واختر مستودع `g7gram`
(أو Only select repositories واختره). لا تشارك كلمة السر أو أي رمز مع أحد.

## 4) إنشاء الخدمة المجانية في Render

1. ادخل dashboard.render.com بحسابك.
2. اضغط **New +** ← **Blueprint**، واربط حساب GitHub واختر مستودع `g7gram`.
   سيقرأ Render ملف `render.yaml` الجاهز عندنا تلقائياً.
3. أو يدوياً: **New +** ← **Web Service** ← اختر مستودع `g7gram`، ثم الإعدادات بالضبط:
   - **Name:** `g7gram`
   - **Runtime:** Node
   - **Plan:** Free
   - **Root Directory:** `server`
   - **Build Command:** `npm install`
   - **Start Command:** `npm start`
   - **Health Check Path:** `/health`

## 5) متغيرات البيئة (Environment Variables)

في صفحة الخدمة ← **Environment** أضف:

| المفتاح | القيمة |
|---|---|
| `NODE_VERSION` | `20` |
| `DATABASE_URL` | رابط Postgres الخارجي (انظر الخطوة 6)، أو اتركه فارغاً للتجربة الأولى فقط |

- لا تضف `PORT` بنفسك؛ Render يضعه تلقائياً والخادم يقرأه.
- مثال الشكل فقط (ليس سراً حقيقياً): `postgresql://USER:PASSWORD@HOST:5432/DBNAME?sslmode=require`
- لا تضع أي سر حقيقي داخل ملفات GitHub.

## 6) قاعدة بيانات دائمة (مهم جداً)

- بدون `DATABASE_URL` يحفظ الخادم في ملف محلي، ونظام ملفات Render المجاني **مؤقت**: البيانات تضيع عند نوم الخدمة أو إعادة النشر أو إعادة التشغيل.
- Postgres المجاني من Render نفسه **ينتهي بعد 30 يوماً**.
- الحل: أنشئ قاعدة Postgres مجانية خارجية بنفسك على **Neon** (neon.tech) أو **Supabase** (supabase.com)، انسخ رابط الاتصال (Connection string)، والصقه في Render كقيمة `DATABASE_URL`، ثم أعد النشر (Manual Deploy ← Deploy latest commit).
- الخادم مهيأ لذلك: عند وجود `DATABASE_URL` يحفظ في Postgres، وبدونه يرجع للملف المحلي للتجربة.

## 7) النشر والتحقق

1. اضغط **Create Web Service** / **Deploy**.
2. انتظر حتى تصبح الحالة **Live** (أول نشر يأخذ دقائق).
3. افتح رابط خدمتك مثل `https://g7gram.onrender.com` — يجب أن تظهر واجهة G7gram.
4. افتح `https://g7gram.onrender.com/health` — يجب أن يرجع `{"ok":true,"app":"G7gram",...}`.
5. سجّل حسابك بالبريد الإلكتروني + كلمة السر من الواجهة (شاشة الدخول تظهر أولاً، ولا توجد حسابات تجريبية)، وادعُ شخصاً ثانياً يسجّل من جهازه، ثم جرّبا محادثة ومجموعة وقناة.
6. ملاحظة: الخدمة المجانية تنام بعد 15 دقيقة بدون استخدام، وأول فتح بعدها يأخذ حوالي دقيقة.

## 8) أرسل الرابط إلى Muse

انسخ رابط `https://....onrender.com` النهائي وأرسله لي في المحادثة، حتى:

- أتحقق أن الخادم يرد على `/health`.
- أضبط `DEFAULT_SERVER_URL` أعلى `index.html` على رابطك وأعيد بناء APK، فلا تحتاج أنت ولا مستخدموك كتابة أي رابط خادم يدوياً (يبقى تجاوز يدوي في الإعدادات المتقدمة فقط).
- نختبر معاً: إنشاء حسابين، رسالة حقيقية، مجموعة وقناة، وإنشاء بوت وتشغيله من Python بالتوكن والـChat ID.
