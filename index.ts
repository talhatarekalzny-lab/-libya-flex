// LIBYA FLEX -> Darb Assabil shipping bridge (Supabase Edge Function "darb-shipping").
// The API key lives only in the DARB_API_KEY secret. Only signed-in admins can call this.
import { createClient } from "npm:@supabase/supabase-js@2";

const BASE = "https://v2.sabil.ly";
const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const reply = (o) => new Response(JSON.stringify(o), { headers: { ...CORS, "Content-Type": "application/json" } });
const fail = (error) => reply({ ok: false, error: String(error?.message ?? error) });

async function darb(method, path, body) {
  const key = Deno.env.get("DARB_API_KEY");
  if (!key) throw new Error("مفتاح DARB_API_KEY غير مضاف في Secrets");
  const res = await fetch(BASE + path, {
    method,
    headers: {
      Authorization: `apikey ${key}`,
      "X-API-VERSION": "1.0.0",
      "X-ACCOUNT-ID": Deno.env.get("DARB_ACCOUNT_ID") ?? "6a23772af89049601e51e614",
      ...(body === undefined ? {} : { "Content-Type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const out = await res.json().catch(() => ({}));
  if (!res.ok || out.status === false) throw new Error(out.messages?.[0]?.message ?? `خطأ من درب السبيل (HTTP ${res.status})`);
  return out.data;
}

function intlPhone(p) {
  let d = String(p ?? "").replace(/\D/g, "");
  if (d.startsWith("00")) d = d.slice(2);
  if (d.startsWith("218")) return d.length === 12 ? "+" + d : null;
  if (d.startsWith("0")) d = d.slice(1);
  return d.length === 9 ? "+218" + d : null;
}

async function buildPayload(sb, id, paymentBy) {
  const { data: o } = await sb.from("orders").select("*").eq("id", id).maybeSingle();
  if (!o) throw new Error("الطلب غير موجود");
  if (o.status === "cancelled") throw new Error("الطلب ملغي");
  const { data: items } = await sb.from("order_items").select("*").eq("order_id", id);
  const phone = intlPhone(o.customer_phone);
  if (!phone) throw new Error("رقم هاتف الزبون غير صالح: " + o.customer_phone);
  const notes = (items ?? []).map((i) =>
    `${i.product_name}${i.size ? " " + i.size : ""} x${i.quantity}` +
    (i.custom_name || i.custom_number ? ` (طباعة: ${i.custom_name ?? ""} ${i.custom_number ?? ""})` : "")).join(" | ");
  const to = { countryCode: "lby", city: o.city, address: o.delivery_address };
  if (o.delivery_area) to.area = o.delivery_area;
  // One line = the exact amount the customer pays on delivery (items + print + delivery - discount).
  const products = [{ title: `طلب LIBYA FLEX #${o.id}`, quantity: 1, amount: Number(o.total_amount), currency: "lyd", isChargeable: true }];
  return { order: o, phone, notes: notes.slice(0, 500), to, products, paymentBy };
}

async function pickService(requested) {
  const data = await darb("GET", "/api/local/service/rates/public/");
  const list = (data?.results ?? (Array.isArray(data) ? data : [])).map((p) => ({ id: p._id, name: p.name ?? p.title ?? p.label ?? p._id }));
  const want = requested || Deno.env.get("DARB_SERVICE_ID") || (list.length === 1 ? list[0].id : "");
  if (want && !list.some((p) => p.id === want)) throw new Error("باقة الخدمة غير موجودة");
  return { list, service: want };
}

export async function handler(req) {
  if (req.method === "OPTIONS") return new Response("ok", { headers: CORS });
  try {
    const sb = createClient(Deno.env.get("SUPABASE_URL"), Deno.env.get("SUPABASE_ANON_KEY"), {
      global: { headers: { Authorization: req.headers.get("Authorization") ?? "" } },
    });
    const admin = await sb.rpc("is_admin");
    if (admin.error || admin.data !== true) return fail("غير مصرح");
    const b = await req.json();
    const id = Number(b.order_id);
    if (!Number.isInteger(id)) return fail("رقم الطلب غير صالح");
    const paymentBy = ["sender", "receiver", "sales"].includes(b.paymentBy) ? b.paymentBy : "sales";

    if (b.action === "track") {
      const { data: o } = await sb.from("orders").select("darb_reference").eq("id", id).maybeSingle();
      if (!o?.darb_reference) return fail("الطلب لم يُرسل لدرب السبيل بعد");
      const t = await darb("GET", "/api/local/shipments/timeline/" + encodeURIComponent(o.darb_reference));
      return reply({ ok: true, reference: o.darb_reference, timeline: t });
    }

    if (b.action === "preview" || b.action === "send") {
      const p = await buildPayload(sb, id, paymentBy);
      if (p.order.darb_reference) return fail("أُرسل هذا الطلب من قبل. رقم الشحنة: " + p.order.darb_reference);
      const { list, service } = await pickService(b.service);
      const shipPayload = { service, paymentBy, to: p.to, products: p.products };

      if (b.action === "preview") {
        let price = null;
        if (service) price = await darb("POST", "/api/local/shipments/calculate/shipping/", shipPayload);
        return reply({ ok: true, packages: list, service, paymentBy, to: p.to, amount: p.products[0].amount, phone: p.phone, price });
      }

      if (!service) return fail("اختر باقة الخدمة أولاً");
      // lock so a double tap can never create two shipments
      const lock = await sb.from("orders").update({ darb_status: "sending" }).eq("id", id).is("darb_reference", null).is("darb_status", null).select("id");
      if (lock.error || !lock.data?.length) return fail("الطلب قيد الإرسال أو أُرسل من قبل");
      try {
        const contact = await darb("POST", "/api/contacts/", { name: p.order.customer_name, phone: p.phone });
        const ship = await darb("POST", "/api/local/shipments/", { ...shipPayload, contacts: [contact._id], notes: p.notes });
        await sb.from("orders").update({ darb_reference: String(ship.reference), darb_status: ship.status ?? "pending" }).eq("id", id);
        await sb.from("delivery_history").insert({ order_id: id, status: "confirmed", notes: "أُرسل لدرب السبيل — رقم الشحنة " + ship.reference });
        return reply({ ok: true, reference: ship.reference, status: ship.status });
      } catch (e) {
        await sb.from("orders").update({ darb_status: null }).eq("id", id).is("darb_reference", null);
        throw e;
      }
    }
    return fail("إجراء غير معروف");
  } catch (e) {
    return fail(e);
  }
}

Deno.serve(handler);
