// ตั้งค่าใน Cloudflare: Secret GEMINI_KEY, Variable ORIGIN (เช่น https://ชื่อคุณ.github.io), KV binding ชื่อ LIMIT
const PER_USER = 15;   // ครั้งต่อคน (ต่อ IP) ต่อวัน
const TOTAL = 300;    // ครั้งรวมทั้งเว็บต่อวัน
const API = "https://generativelanguage.googleapis.com/v1beta/";

export default {
  async fetch(req, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.ORIGIN,
      "Access-Control-Allow-Headers": "Content-Type",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
    };
    const reply = (data, status = 200) => Response.json(data, { status, headers: cors });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    if (req.method !== "POST" || req.headers.get("Origin") !== env.ORIGIN) return reply({ error: "ไม่อนุญาต" }, 403);

    try {
      const raw = await req.text();
      if (raw.length > 3_000_000) return reply({ error: "รูปใหญ่เกินไป" }, 413);
      const { text = "", image = "" } = JSON.parse(raw);
      if (!text && !image) return reply({ error: "ไม่มีคำอธิบายหรือรูป" }, 400);

      // วันใหม่ตอนเที่ยงคืนเวลาไทย
      const day = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);
      const userKey = `${day}:${req.headers.get("CF-Connecting-IP")}`;
      const allKey = `${day}:all`;
      const used = Number(await env.LIMIT.get(userKey)) || 0;
      const all = Number(await env.LIMIT.get(allKey)) || 0;
      if (used >= PER_USER) return reply({ error: "หมดสิทธิ์วันนี้แล้ว พรุ่งนี้ลองใหม่" }, 429);
      if (all >= TOTAL) return reply({ error: "โควตาของเว็บวันนี้เต็มแล้ว" }, 429);
      await env.LIMIT.put(userKey, String(used + 1), { expirationTtl: 172800 });
      await env.LIMIT.put(allKey, String(all + 1), { expirationTtl: 172800 });

      const refund = () => Promise.all([
        env.LIMIT.put(userKey, String(used), { expirationTtl: 172800 }),
        env.LIMIT.put(allKey, String(all), { expirationTtl: 172800 }),
      ]);

      const headers = { "x-goog-api-key": env.GEMINI_KEY, "Content-Type": "application/json" };
      const list = await (await fetch(API + "models?pageSize=200", { headers })).json();
      const ver = n => parseFloat((n.match(/gemini-([\d.]+)/) || [0, 0])[1]);
      const names = (list.models || []).map(m => m.name);
      const pick = re => names.filter(n => re.test(n)).sort((x, y) => ver(y) - ver(x));
      // รุ่น Flash ก่อน ถ้าคนใช้เยอะค่อยไป Flash-Lite
      const models = [...pick(/gemini-[\d.]+-flash$/).slice(0, 2), ...pick(/gemini-[\d.]+-flash-lite$/).slice(0, 2)];
      if (!models.length) { await refund(); return reply({ error: "key ใช้ไม่ได้ หรือไม่พบรุ่น Flash" }, 502); }

      const prompt = 'สร้างโมเดลสไตล์ Minecraft จากกล่องสี่เหลี่ยม ไม่เกิน 40 ชิ้น แกน y ชี้ขึ้น ฐานอยู่ y=0 กึ่งกลาง x=0 z=0 ขนาดรวมไม่เกิน 32 หน่วย ตอบเป็น JSON array เท่านั้น: [{"name":"..","from":[x,y,z],"to":[x,y,z],"color":"#rrggbb"}]\nคำอธิบาย: ' + (String(text).slice(0, 500) || "ทำตามรูป");
      const parts = [{ text: prompt }];
      if (image) parts.push({ inline_data: { mime_type: "image/png", data: image } });
      const body = JSON.stringify({ contents: [{ parts }], generationConfig: { responseMimeType: "application/json" } });
      let j, ok = false;
      for (const model of models) {
        const res = await fetch(API + model + ":generateContent", { method: "POST", headers, body });
        j = await res.json();
        if ((ok = res.ok) || ![404, 429, 500, 503].includes(res.status)) break;
      }
      if (!ok) { await refund(); return reply({ error: "AI ไม่ว่าง ลองใหม่อีกที (ไม่หักสิทธิ์): " + (j.error?.message || "") }, 502); }
      const blocks = JSON.parse(j.candidates[0].content.parts.map(p => p.text || "").join(""));
      return reply({ blocks, left: PER_USER - used - 1 });
    } catch (e) {
      return reply({ error: "เกิดข้อผิดพลาด ลองใหม่" }, 500);
    }
  },
};
