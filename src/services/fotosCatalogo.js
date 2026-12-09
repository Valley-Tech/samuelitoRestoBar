/**
 * Fotos del catálogo de Meta (v3.5 · igual que BlackStationBot v3.5.3).
 *
 * WhatsApp solo muestra (y el carrusel solo acepta) productos con FOTO VÁLIDA en el
 * Administrador de ventas de Meta. Un producto sin foto —o con la imagen genérica
 * .webp— no aparece en el catálogo y hace que Meta rechace el carrusel (#131009).
 *
 * La fuente es el CSV del catálogo de Meta: docs/catalogo-meta-samuelito.csv
 * (Administrador de ventas → Catálogo 899362489478649 → Productos → Exportar;
 * columnas id, image_link y price). Una foto es válida si:
 *   1. termina en .jpeg, .jpg o .png (Meta no muestra .webp);
 *   2. no es una imagen genérica (FOTO_GENERICA, por defecto la de Loggro 69d9062e681205cd21e4);
 *   3. la imagen existe en internet (el bot lo revisa con una petición HEAD; útil
 *      cuando pones el enlace <id>.jpeg antes de subir la foto a Loggro).
 * Se revisa al arrancar y cada 6 h; si no hay internet, se confía en 1 y 2.
 *
 * Cuando agregues fotos: actualiza el CSV en Meta, copia ese mismo CSV a
 * docs/catalogo-meta-samuelito.csv, haz commit y despliega.
 *
 * Sin ese CSV el filtro no se activa: se envían todos los productos (como antes).
 */
import { readFileSync, existsSync } from 'node:fs';
import axios from 'axios';
import config from '../config/env.js';

export const GENERICAS = (process.env.FOTO_GENERICA || '69d9062e681205cd21e4').split(',').map((g) => g.trim()).filter(Boolean);
const RUTA = process.env.CATALOGO_META_CSV || new URL('../../docs/catalogo-meta-samuelito.csv', import.meta.url);
const CADA_MS = 6 * 3600 * 1000;

/** ¿El enlace tiene formato de foto que Meta muestra? */
export const enlaceValido = (u) => /^https?:\/\/\S+\.(jpe?g|png)(\?\S*)?$/i.test(String(u ?? '').trim()) && !GENERICAS.some((g) => String(u).includes(g));

/** Lector de CSV con comillas; v3.10: detecta el separador (";" de Excel, "," de Meta o tabulador). */
export function leerCsv(texto) {
  const lineas = [];
  let campo = '', fila = [], comillas = false;
  const t = String(texto ?? '').replace(/^﻿/, '');
  const cab0 = t.split('\n')[0] ?? '';
  const sep = [';', '\t', ','].sort((a, b) => cab0.split(b).length - cab0.split(a).length)[0];
  for (let i = 0; i < t.length; i += 1) {
    const c = t[i];
    if (comillas) {
      if (c === '"' && t[i + 1] === '"') { campo += '"'; i += 1; } else if (c === '"') comillas = false; else campo += c;
    } else if (c === '"') comillas = true;
    else if (c === sep) { fila.push(campo); campo = ''; }
    else if (c === '\n') { fila.push(campo.replace(/\r$/, '')); lineas.push(fila); fila = []; campo = ''; }
    else campo += c;
  }
  if (campo || fila.length) { fila.push(campo.replace(/\r$/, '')); lineas.push(fila); }
  const utiles = lineas.filter((l) => l.some((x) => x.trim()));
  if (!utiles.length) return { cab: [], filas: [] };
  const cab = utiles[0].map((k) => k.trim());
  return { cab, filas: utiles.slice(1).map((l) => Object.fromEntries(cab.map((k, i) => [k, (l[i] ?? '').trim()]))) };
}

// id del producto → image_link y precio (del CSV de Meta)
let fotoPorId = new Map();
const precioPorId = new Map();

/** Precio del producto según el CSV de Meta ("15000.00 COP" → 15000) o, v3.10, el catálogo de Meta en línea; o null. */
export const precioCsv = (id) => precioPorId.get(String(id)) ?? meta.get(String(id))?.precio ?? null;
const leerPrecio = (v) => { const n = Number(String(v ?? '').replace(/[^\d.,]/g, '').replace(/,(?=\d{3}\b)/g, '').replace(',', '.')); return Number.isFinite(n) && n > 0 ? Math.round(n) : null; };
let cargado = false;
function cargar() {
  try {
    if (!existsSync(RUTA)) { console.warn('[fotos] no existe docs/catalogo-meta-samuelito.csv: no se puede saber qué productos tienen foto (se envían todos)'); return; }
    const { filas } = leerCsv(readFileSync(RUTA, 'utf8'));
    fotoPorId = new Map(filas.filter((f) => f.id).map((f) => [f.id, f.image_link]));
    for (const f of filas) { const p = leerPrecio(f.sale_price || f.price); if (f.id && p) precioPorId.set(f.id, p); }
    cargado = fotoPorId.size > 0;
    const con = [...fotoPorId.values()].filter(enlaceValido).length;
    console.log(`[fotos] catálogo de Meta: ${con} productos con foto · ${fotoPorId.size - con} sin foto válida (no salen en carrusel ni tarjeta)`);
  } catch (error) {
    console.warn('[fotos] no se pudo leer el CSV del catálogo:', error.message);
  }
}
cargar();

// Resultado de la revisión en internet: url → { ok, at }
const revisadas = new Map();

async function revisar(url) {
  const previa = revisadas.get(url);
  if (previa && Date.now() - previa.at < CADA_MS) return previa.ok;
  let ok = true; // sin internet o error raro: se confía en el formato del enlace
  try {
    const r = await axios.head(url, { timeout: 5000, validateStatus: () => true, maxRedirects: 3 });
    if (r.status === 404 || r.status === 403 || r.status === 410) ok = false;
    else if (r.status >= 200 && r.status < 300) ok = /^image\//i.test(String(r.headers['content-type'] ?? 'image/'));
  } catch { /* se mantiene ok = true */ }
  revisadas.set(url, { ok, at: Date.now() });
  return ok;
}

const activo = () => config.SOLO_CON_FOTO && cargado;

/**
 * ¿El producto tiene foto válida en el catálogo de Meta?
 * (Si el filtro está apagado con SOLO_CON_FOTO=false o no hay CSV, todos cuentan como con foto.)
 */
export function tieneFoto(id) {
  // v3.10: si el bot pudo leer el catálogo de Meta, manda lo que Meta dice (foto, disponible, aprobado).
  // Un producto que no está o no se ve en el catálogo es justo el que hace fallar el carrusel (#131009).
  if (metaCargado && config.SOLO_CON_FOTO) return meta.get(String(id))?.visible === true;
  if (!activo()) return true;
  const url = fotoPorId.get(String(id));
  if (!enlaceValido(url)) return false;
  return revisadas.get(url)?.ok !== false;
}

/** Revisa en internet (si hace falta) las fotos de estos productos antes de armar las tarjetas. */
export async function asegurarFotos(ids) {
  if (!activo() || !config.VERIFICAR_FOTOS) return;
  const urls = [...new Set(ids.map((id) => fotoPorId.get(String(id))).filter(enlaceValido))];
  await Promise.all(urls.map((u) => Promise.race([revisar(u), new Promise((r) => setTimeout(r, 3000))])));
}

// ---------------------------------------------------------------------------
//  v3.10 · Catálogo de Meta en línea (sin CSV): qué productos se ven de verdad en WhatsApp
// ---------------------------------------------------------------------------
//  Con API_TOKEN (y CATALOG_ID) el bot lee el catálogo con la Graph API cada 6 h:
//  GET /{CATALOG_ID}/products?fields=retailer_id,price,availability,review_status,visibility,image_url
//  Un producto "se ve" si está disponible, no fue rechazado, está publicado y tiene foto.
//  Si el token no tiene permiso sobre el catálogo (catalog_management), se avisa una vez y el bot
//  sigue como antes (CSV o todos los productos).
const meta = new Map(); // id → { visible, precio, nombre }
let metaCargado = false;
let avisoMeta = false;

/** "$15,000.00", "15.000 COP", "COP15000" → 15000. */
export function leerPrecioMeta(v) {
  let s = String(v ?? '').replace(/[^\d.,]/g, '');
  if (!s) return null;
  if (/[.,]\d{2}$/.test(s) && !/[.,]\d{3}$/.test(s)) s = s.slice(0, -3);
  const n = Number(s.replace(/[.,]/g, ''));
  return Number.isFinite(n) && n > 0 ? n : null;
}

export async function cargarCatalogoMeta() {
  if (!config.API_TOKEN || !config.CATALOG_ID) return false;
  const base = `${(config.BASE_URL || 'https://graph.facebook.com').replace(/\/$/, '')}/${config.API_VERSION || 'v23.0'}`;
  let url = `${base}/${config.CATALOG_ID}/products`;
  let params = { fields: 'retailer_id,name,price,sale_price,availability,review_status,visibility,image_url', limit: 250 };
  const nuevo = new Map();
  try {
    for (let pagina = 0; url && pagina < 20; pagina += 1) {
      const { data } = await axios.get(url, { params, headers: { Authorization: `Bearer ${config.API_TOKEN}` }, timeout: 20000 });
      for (const p of data?.data ?? []) {
        if (!p.retailer_id) continue;
        const visible = String(p.availability ?? 'in stock').toLowerCase() === 'in stock'
          && String(p.review_status ?? '').toLowerCase() !== 'rejected'
          && String(p.visibility ?? 'published').toLowerCase() !== 'staging'
          && Boolean(p.image_url);
        nuevo.set(String(p.retailer_id), { visible, precio: leerPrecioMeta(p.sale_price) ?? leerPrecioMeta(p.price), nombre: p.name });
      }
      url = data?.paging?.next ?? null;
      params = undefined; // el "next" ya trae todo
    }
    if (!nuevo.size) return false;
    meta.clear();
    for (const [k, v] of nuevo) meta.set(k, v);
    metaCargado = true;
    const ocultos = [...meta.entries()].filter(([, v]) => !v.visible).map(([, v]) => v.nombre);
    console.log(`[fotos] catálogo de Meta en línea: ${meta.size} productos · ${ocultos.length} no se ven en WhatsApp (sin foto, agotados, rechazados u ocultos)${ocultos.length ? `: ${ocultos.slice(0, 15).join(', ')}${ocultos.length > 15 ? '…' : ''}` : ''}`);
    return true;
  } catch (error) {
    if (!avisoMeta) {
      avisoMeta = true;
      console.warn('[fotos] no se pudo leer el catálogo de Meta en línea (¿el token tiene permiso catalog_management sobre el catálogo?):', error.response?.data?.error?.message ?? error.message);
    }
    return false;
  }
}

/** Revisión de todo el catálogo: al arrancar y cada 6 h (no bloquea al bot). */
export function iniciarRevisionFotos() {
  // v3.10: catálogo de Meta en línea (si hay API_TOKEN), al arrancar y cada 6 h.
  cargarCatalogoMeta().catch(() => {});
  setInterval(() => cargarCatalogoMeta().catch(() => {}), CADA_MS).unref();
  if (!activo() || !config.VERIFICAR_FOTOS) return;
  const correr = async () => {
    const urls = [...new Set([...fotoPorId.values()].filter(enlaceValido))];
    for (let i = 0; i < urls.length; i += 8) await Promise.all(urls.slice(i, i + 8).map(revisar));
    const malas = urls.filter((u) => revisadas.get(u)?.ok === false);
    console.log(`[fotos] revisión en línea: ${urls.length - malas.length} fotos existen${malas.length ? ` · ${malas.length} no se encontraron (esos productos no salen en el carrusel): ${malas.map((u) => u.split('/').pop()).join(', ')}` : ''}`);
  };
  correr().catch((e) => console.warn('[fotos] revisión en línea falló:', e.message));
  setInterval(() => correr().catch(() => {}), CADA_MS).unref();
}
