// إعدادات تطبيق «ألبوم الناس السامة» (نسخة PWA + Google Drive)
// 1. اقرأ ملف README_AR.md علشان تعرف إزاي تطلع OAuth Client ID مجاني من Google Cloud.
// 2. الصق الـ Client ID بين علامتي التنصيص تحت، وبعدين ارفع المشروع على استضافة HTTPS (زي GitHub Pages أو Netlify أو Vercel).
// ملاحظة: الـ Client ID مش سر (آمن إنه يكون هنا في الواجهة الأمامية)، أما بيانات كل مستخدم فبتتحفظ في Google Drive الخاص بيه هو فقط.
window.TA_CONFIG = {
  GOOGLE_CLIENT_ID: '712478081368-qq77kndj6cu6ss3ts59tp5bo42be5g4g.apps.googleusercontent.com',
  APP_NAME_AR: 'ألبوم الناس السامة',
  APP_NAME_EN: 'Toxic Album',
  DB_FILENAME: 'toxic-album-db.json',
  BACKUP_PREFIX: 'toxic-album-backup-',
  ATT_PREFIX: 'ta_att_',
  PRIVACY_URL: './privacy.html'
};
