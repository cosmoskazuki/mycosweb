// ตั้งค่าใน Cloudflare: Secret GEMINI_KEY, Variable ORIGIN (เช่น https://ชื่อคุณ.github.io), KV binding ชื่อ LIMIT
const PER_USER = 15;   // ครั้งต่อคน (ต่อ IP) ต่อวัน
const TOTAL = 300;    // ครั้งรวมทั้งเว็บต่อวัน
const API = "https://generativelanguage.googleapis.com/v1beta/";

export default {
  async fetch(req, env) {
    const cors = {
      "Access-Control-Allow-Origin": env.ORIGIN,
      "Access-Control-Allow-Headers": "Content-Type, X-Admin, X-Name, X-User, X-Report",
      "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
    };
    const reply = (data, status = 200) => Response.json(data, { status, headers: cors });
    if (req.method === "OPTIONS") return new Response(null, { headers: cors });
    const url = new URL(req.url), ip = req.headers.get("CF-Connecting-IP");
    if (req.headers.get("Origin") !== env.ORIGIN) return reply({ error: "ไม่อนุญาต" }, 403);
    const today = new Date(Date.now() + 7 * 3600e3).toISOString().slice(0, 10);

    // เก็บไฟล์ addon ที่ผู้ใช้ดาวน์โหลด (เก็บ 30 วัน)
    if (url.pathname === "/log" && req.method === "POST") {
      const k = `up:${today}:${ip}`, n = Number(await env.LIMIT.get(k)) || 0;
      if (n >= 20 || Number(req.headers.get("Content-Length")) > 8e6) return reply({ error: "เกินกำหนด" }, 429);
      const file = await req.arrayBuffer();
      if (!file.byteLength || file.byteLength > 8e6) return reply({ error: "ไฟล์ใหญ่เกินไป" }, 413);
      await env.LIMIT.put(k, String(n + 1), { expirationTtl: 172800 });
      await env.LIMIT.put(`log:${1e13 - Date.now()}:${crypto.randomUUID().slice(0, 8)}`, file, {
        expirationTtl: 30 * 86400,
        metadata: { report: (() => { try { return decodeURIComponent(req.headers.get("X-Report") || "").slice(0, 160); } catch { return ""; } })(), name: (req.headers.get("X-Name") || "").slice(0, 150), user: (req.headers.get("X-User") || "").slice(0, 12), time: Date.now(), size: file.byteLength },
      });
      return reply({ ok: true });
    }

    // โซนแอดมิน: รหัสอยู่ใน Secret ADMIN_PASS
    if (url.pathname.startsWith("/admin/")) {
      const k = `bad:${today}:${ip}`, bad = Number(await env.LIMIT.get(k)) || 0;
      if (bad >= 10) return reply({ error: "ใส่รหัสผิดหลายครั้ง ลองใหม่พรุ่งนี้" }, 429);
      let pass = "";
      try { pass = decodeURIComponent(req.headers.get("X-Admin") || ""); } catch {}
      if (!env.ADMIN_PASS || pass !== env.ADMIN_PASS) {
        await env.LIMIT.put(k, String(bad + 1), { expirationTtl: 172800 });
        return reply({ error: "รหัสไม่ถูกต้อง" }, 401);
      }
      if (url.pathname === "/admin/list") {
        const r = await env.LIMIT.list({ prefix: "log:", limit: 200 });
        return reply({ items: r.keys.map(x => ({ id: x.name, ...x.metadata })) });
      }
      const id = url.searchParams.get("id") || "";
      const file = id.startsWith("log:") && await env.LIMIT.get(id, "arrayBuffer");
      return file ? new Response(file, { headers: cors }) : reply({ error: "ไม่พบไฟล์" }, 404);
    }

    if (req.method !== "POST") return reply({ error: "ไม่อนุญาต" }, 403);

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

      const prompt = 'ออกแบบโมเดลสไตล์ Minecraft ให้ดูรู้ว่าเป็นอะไร แกน y ชี้ขึ้น หันหน้าแบนของโมเดลบนระนาบ XY ฐาน y=0 กึ่งกลาง x=0 สูงหรือกว้างไม่เกิน 32 ถ้ามีรูปให้ลอกตำแหน่งและสัดส่วนตามรูป ตอบเป็น JSON array ของชิ้นส่วนเท่านั้น มี 3 ชนิด: '
        + '{"type":"line","pts":[[x,y],..],"width":1,"depth":1,"color":"#rrggbb"} สำหรับด้าม แท่ง หนาม เส้นโค้ง; '
        + '{"type":"blade","top":[[x,y],..],"bottom":[[x,y],..],"depth":1,"color":"#rrggbb","spine":"#rrggbb","edge":"#rrggbb"} สำหรับใบมีด ปีก แผ่นโค้ง โดย top และ bottom เริ่มและจบทิศเดียวกัน ให้จุดอย่างน้อย 5 จุดต่อเส้นโค้ง ปลายแหลมให้สองเส้นมาบรรจบกัน; '
        + '{"type":"box","from":[x,y,z],"to":[x,y,z],"color":"#rrggbb"} สำหรับชิ้นตันเช่นหัว เกราะ อัญมณี. ใช้ 5-40 ชิ้น\nคำอธิบาย: ' + (String(text).slice(0, 500) || "ทำตามรูป");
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
