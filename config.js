// ===================================================================
//  config.js — الإعدادات الوحيدة اللي بتتغير في المشروع
//  Supabase → Project Settings → API
//  ⚠️ المفتاح اللي هنا هو الـ publishable / anon key بس.
//     مفتاح service_role / secret عمره ما يتحط في أي ملف بيوصل للمتصفح.
// ===================================================================
//  مفيش أي مفاتيح تانية هنا.
//  مفاتيح الإشعارات (VAPID) بتتعمل لوحدها جوه Supabase Edge Function،
//  والمتصفح بياخد المفتاح العام بس من الداتابيز. مفيش حاجة تتحط هنا.
// ===================================================================

export const SUPABASE_URL = 'https://fsegylgpqpsmtbwnbstv.supabase.co';
export const SUPABASE_ANON_KEY = 'sb_publishable_YUNdrhLqItQ6qjTq_p29_g_b4dtalHH';
