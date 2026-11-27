# نسخ احتياطي تلقائي لبيانات Service Hub

النسخة الاحتياطية بتتعمل لوحدها يوم **1 و 15 من كل شهر** وتتحفظ في `backups/YYYY-MM-DD.json`.

> ⚠️ الملفات دي فيها إيميلات وباسوردات الحسابات. الريبو لازم يفضل **Private** دايماً.

## الإعداد (مرة واحدة)

1. **اعمل ريبو Private جديد:** <https://github.com/new>
   - الاسم مثلاً: `adobe-sheet-backups`
   - اختار **Private**
   - ما تضيفش README ولا أي ملف (سيبه فاضي)

2. **ارفع الملفات دي فيه:** `scripts/backup.mjs` و `.github/workflows/backup.yml` و `README.md`.

3. **حط بيانات الاتصال كـ Secrets:**
   الريبو ← **Settings** ← **Secrets and variables** ← **Actions** ← **New repository secret**
   - `SUPABASE_URL` = `https://rdjgwdopabslvkikjzpd.supabase.co`
   - `SUPABASE_KEY` = قيمة `VITE_SUPABASE_ANON_KEY` من ملف `.env` في المشروع

4. **جرّب أول نسخة يدوي:** **Actions** ← **Backup Service Hub data** ← **Run workflow**.
   بعد دقيقة هتلاقي ملف جديد في فولدر `backups`.

## ملاحظات

- تقدر تعمل نسخة في أي وقت من زرار **Run workflow**.
- لو النسخة فشلت، GitHub هيبعتلك إيميل.
- لو قاعدة البيانات رجّعت صفر سجلات، النسخة **مش** بتتحفظ، عشان ما تبقاش فاضية وغلط.

## استرجاع البيانات من نسخة

افتح ملف النسخة واطلب الاسترجاع. الملف فيه `custom_sheets_data`، ولكل شيت `sheet_id` و `records`.
