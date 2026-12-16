Rose Online - نظام إدارة الطلبات (SQL)
المشروع: روز أونلاين

تشغيل:
1) افتح المجلد: D:\project
2) شغّل: node server.js
3) افتح: http://localhost:3000

قاعدة البيانات:
- SQLite (ملف): D:\project\rose.db
- كل البيانات محفوظة داخل SQL: الإعدادات، التجار، المنتجات، المندوبات، الطلبات، الرسائل.

المميزات:
- إدارة التجار (مصدر البضاعة)
- إدارة المنتجات (تكلفة + سعر بيع)
- إدارة المندوبات
- إدارة الطلبات (واتساب / فيسبوك / صفحة / مندوبة)
- حساب تلقائي: سعر البيع = سعر التكلفة + 2 دينار (قابل للتعديل من الإعدادات)

ربط API:
- WhatsApp Cloud API (Meta): حفظ الإعدادات + Webhook + إرسال رسالة
  Webhook: /webhook/whatsapp
  Send API: POST /api/integrations/whatsapp/send  { "to": "9627...", "text": "..." }
- Facebook Messenger: حفظ الإعدادات + Webhook + إرسال رسالة
  Webhook: /webhook/facebook
  Send API: POST /api/integrations/facebook/send { "recipientId": "...", "text": "..." }

ملاحظة: استقبال Webhooks من Meta يتطلب رابط عام HTTPS (مثل ngrok) وإعدادات صحيحة في Meta Developers.
