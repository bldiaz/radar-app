/* Análisis al momento: relee una acción con el precio de AHORA, sin esperar a la siguiente actualización del motor.
   Solo cálculo (sin pantalla ni red), para poder probarlo aparte: node --test herramientas/prueba_analisis.js

   Los niveles de compra (tramos e invalidación) y la señal NO se recalculan aquí: son los del motor. Este módulo mira
   dónde está el precio actual respecto a ellos. Así la ficha nunca enseña dos planes distintos para la misma acción. */
"use strict";

const Analisis = (() => {
  const DIA = 86400000;
  const media = (v) => v.reduce((a, b) => a + b, 0) / v.length;

  /** Añade el precio actual al gráfico diario: actualiza la vela de hoy o crea una nueva.
      q = {c, h, l, o, pc, dia: "AAAA-MM-DD"} (día en Nueva York). Devuelve una copia; el original no cambia. */
  function conPrecioActual(g, q) {
    const r = { t: [...g.t], o: [...g.o], h: [...g.h], l: [...g.l], c: [...g.c] };
    const n = r.t.length, ult = r.t[n - 1];
    if (!q || !(q.c > 0) || !q.dia || q.dia < ult) return { g: r, usado: false };
    const cierrePrevio = q.dia > ult ? r.c[n - 1] : r.c[n - 2];
    // Un salto enorme respecto al último cierre suele ser un desdoblamiento (split) sin ajustar, no un movimiento real
    const ref = q.pc > 0 ? q.pc : q.c;
    if (cierrePrevio > 0 && Math.abs(ref / cierrePrevio - 1) > 0.25) return { g: r, usado: false, raro: true };
    const o = q.o > 0 ? q.o : q.dia > ult ? q.c : r.o[n - 1];
    const h = Math.max(q.c, o, q.h > 0 ? q.h : q.c), l = Math.min(q.c, o, q.l > 0 ? q.l : q.c);
    if (q.dia > ult) { r.t.push(q.dia); r.o.push(o); r.h.push(h); r.l.push(l); r.c.push(q.c); }
    else { const i = n - 1; r.o[i] = o; r.h[i] = Math.max(h, r.h[i]); r.l[i] = Math.min(l, r.l[i]); r.c[i] = q.c; }
    return { g: r, usado: true };
  }

  /** ATR de Wilder, la misma medida de volatilidad que usa el motor. */
  function atr(g, n = 14) {
    let a = null;
    for (let i = 1; i < g.c.length; i++) {
      const tr = Math.max(g.h[i] - g.l[i], Math.abs(g.h[i] - g.c[i - 1]), Math.abs(g.l[i] - g.c[i - 1]));
      a = a == null ? tr : a + (tr - a) / n;
    }
    return a;
  }

  /** Mínimos y máximos locales del último año (misma regla que motor/indicadores.py: k sesiones a cada lado). */
  function pivotes(g, k = 5, ventana = 250) {
    const ini = Math.max(0, g.c.length - ventana), minimos = [], maximos = [];
    for (let i = ini + k; i < g.c.length - k; i++) {
      const lo = g.l.slice(i - k, i + k + 1), hi = g.h.slice(i - k, i + k + 1);
      if (g.l[i] === Math.min(...lo)) minimos.push({ t: g.t[i], v: g.l[i] });
      if (g.h[i] === Math.max(...hi)) maximos.push({ t: g.t[i], v: g.h[i] });
    }
    return { minimos, maximos };
  }

  /** Agrupa los pivotes que están a menos de medio ATR del primero del grupo. */
  function agrupar(pivs, a) {
    const grupos = [];
    for (const p of [...pivs].sort((x, y) => x.v - y.v)) {
      const g = grupos[grupos.length - 1];
      if (g && p.v - g[0].v <= 0.5 * a) g.push(p); else grupos.push([p]);
    }
    return grupos.map((g) => ({ v: media(g.map((x) => x.v)), toques: g.length, ultimo: g.map((x) => x.t).sort().pop() }));
  }

  function niveles(g, a) {
    const c = g.c[g.c.length - 1], { minimos, maximos } = pivotes(g);
    return {
      soportes: agrupar(minimos, a).filter((x) => x.v < c).sort((x, y) => y.v - x.v).slice(0, 2),
      resistencias: agrupar(maximos, a).filter((x) => x.v > c).sort((x, y) => x.v - y.v).slice(0, 2),
      minimos, maximos,
    };
  }

  /** ¿Cada máximo y cada mínimo es más alto o más bajo que el anterior? */
  function estructura({ minimos, maximos }) {
    if (minimos.length < 2 || maximos.length < 2) return "sin datos";
    const sube = (l) => l[l.length - 1].v > l[l.length - 2].v;
    const M = sube(maximos), m = sube(minimos);
    return M && m ? "creciente" : !M && !m ? "decreciente" : "mixta";
  }

  /** Último cierre de cada semana. La semana en curso se descarta: aún no tiene cierre. */
  function semanas(g, hoy) {
    const lunes = (t) => { const d = new Date(t + "T00:00:00Z"); return new Date(d - ((d.getUTCDay() + 6) % 7) * DIA).toISOString().slice(0, 10); };
    const m = new Map();
    g.t.forEach((t, i) => m.set(lunes(t), g.c[i]));
    const actual = lunes(hoy), finde = [0, 6].includes(new Date(hoy + "T00:00:00Z").getUTCDay());
    return [...m].filter(([s]) => s < actual || (s === actual && finde)).map(([, c]) => c);
  }

  /** Tendencia de fondo: precio frente a su media de 30 semanas y hacia dónde va esa media (Weinstein, como el motor). */
  function semanal(g, hoy) {
    const w = semanas(g, hoy);
    if (w.length < 34) return null;
    const m = (fin) => media(w.slice(fin - 30, fin));
    const ahora = m(w.length), antes = m(w.length - 4), pend = (ahora / antes - 1) * 100, sobre = w[w.length - 1] > ahora;
    const estado = sobre && pend > 0.5 ? "alcista" : !sobre && pend < -0.5 ? "bajista" : "sin definir";
    return { estado, media30: ahora, pend, sobre };
  }

  /** Rentabilidad de la acción y del S&P 500 entre las mismas dos fechas. */
  function frenteAlMercado(g, ref, sesiones) {
    if (!ref || !ref.t || !ref.t.length) return null;
    const R = new Map(ref.t.map((t, i) => [t, ref.c[i]]));
    const com = g.t.map((t, i) => [t, g.c[i], R.get(t)]).filter((x) => x[2] > 0);
    if (com.length <= sesiones) return null;
    const a = com[com.length - 1 - sesiones], b = com[com.length - 1];
    const acc = (b[1] / a[1] - 1) * 100, sp = (b[2] / a[2] - 1) * 100;
    return { sesiones, desde: a[0], hasta: b[0], accion: acc, sp500: sp, dif: acc - sp };
  }

  /** ¿Qué toca antes, el techo o el suelo? Recorridos simulados con los movimientos del último año de la propia acción,
      en bloques de 5 días y sin tendencia (igual que motor/simulacion.py). Mide cuánto se mueve, no hacia dónde irá. */
  function carrera(g, abajo, arriba, { n = 3000, dias = 60, semilla = 19 } = {}) {
    const c = g.c[g.c.length - 1];
    let r = [];
    for (let i = Math.max(1, g.c.length - 250); i < g.c.length; i++) r.push(Math.log(g.c[i] / g.c[i - 1]));
    if (r.length < 120 || !(abajo < c) || !(arriba > c)) return null;
    const mu = media(r); r = r.map((x) => x - mu);
    let s = semilla >>> 0;
    const azar = () => { s = (s + 0x6D2B79F5) >>> 0; let z = Math.imul(s ^ (s >>> 15), 1 | s); z = (z + Math.imul(z ^ (z >>> 7), 61 | z)) ^ z; return ((z ^ (z >>> 14)) >>> 0) / 4294967296; };
    const la = Math.log(abajo / c), lb = Math.log(arriba / c);
    let ar = 0, ab = 0;
    for (let k = 0; k < n; k++) {
      let x = 0, fin = false;
      for (let d = 0; d < dias && !fin; d += 5) {
        const i0 = Math.floor(azar() * (r.length - 4));
        for (let j = 0; j < 5; j++) {
          x += r[i0 + j];
          if (x <= la) { ab++; fin = true; break; }
          if (x >= lb) { ar++; fin = true; break; }
        }
      }
    }
    const p = (v) => Math.round((v / n) * 100);
    return { dias, arriba: p(ar), abajo: p(ab), ninguno: Math.max(0, 100 - p(ar) - p(ab)) };
  }

  /** Dónde está el precio respecto a los tramos y la invalidación del plan del motor. */
  function situacion(pl, c) {
    const tr = (pl && pl.tramos) || [];
    if (!tr.length) return { tipo: "sin_plan" };
    if (pl.invalidacion && c < pl.invalidacion) return { tipo: "invalidado" };
    const dentro = tr.find((t) => c >= t.inf && c <= t.sup);
    if (dentro) return { tipo: "en_tramo", tramo: dentro };
    const sig = tr.find((t) => t.sup < c);
    if (!sig) return { tipo: "bajo_tramos" };
    return { tipo: sig === tr[0] ? "por_encima" : "entre_tramos", tramo: sig, falta: (sig.sup / c - 1) * 100 };
  }

  const COMPRA = ["COMPRAR", "ACUMULAR", "AMPLIAR", "GIRO", "TRAMOS"];
  const CUIDADO = ["VENDER", "REDUCIR", "EJECUTAR", "REVISAR", "RECORTAR", "PROTEGER"];

  /** Lectura en una frase. Nunca más optimista que el motor: «zona de compra» exige que también lo diga «Tu plan de hoy». */
  function lectura(f, prio, sit, diasRes, c) {
    const cod = f.accion.codigo, pl = f.plan || {}, res = diasRes != null && diasRes >= 0 && diasRes <= 7;
    if (f.en_cartera) {
      if (prio && prio.nivel <= 1) return { color: prio.nivel === 0 ? "rojo" : "ambar", titulo: prio.verbo, clave: "aviso_cartera" };
      if (CUIDADO.includes(cod)) return { color: f.accion.color, titulo: f.accion.titulo, clave: "aviso_cartera" };
      const aviso = (f.semaforo || {}).nivel_rojo;
      if (aviso && c < aviso) return { color: "ambar", titulo: "Mantener, con un aviso", clave: "bajo_aviso" };
      if (sit.tipo === "en_tramo" && prio && prio.nivel === 2 && COMPRA.includes(cod) && !res) return { color: "verde", titulo: "Mantener, y en zona para ampliar", clave: "ampliar" };
      return { color: "azul", titulo: "Mantener", clave: "mantener" };
    }
    if (sit.tipo === "invalidado") return { color: "rojo", titulo: "No comprar: plan invalidado", clave: "invalidado" };
    if (sit.tipo === "sin_plan") return { color: "gris", titulo: "Sin zona de compra clara", clave: "sin_plan" };
    if (sit.tipo === "en_tramo") {
      const motorOk = COMPRA.includes(cod) || (pl.tipo === "esperar_retroceso" && ["VIGILAR", "NEUTRAL"].includes(cod));
      const prioOk = !prio || prio.nivel === 2 || prio.nivel === 3;
      if (!motorOk || !prioOk) return { color: "ambar", titulo: "A buen precio, pero no convence", clave: "zona_sin_apoyo" };
      if (res) return { color: "ambar", titulo: "En zona, pero espera a los resultados", clave: "zona_resultados" };
      return { color: "verde", titulo: "En zona de compra", clave: "zona" };
    }
    if (sit.tipo === "bajo_tramos") return { color: "ambar", titulo: "Esperar: ha caído bajo sus zonas", clave: "bajo_tramos" };
    return { color: "azul", titulo: "Esperar", clave: "esperar" };
  }

  return { conPrecioActual, atr, pivotes, niveles, estructura, semanas, semanal, frenteAlMercado, carrera, situacion, lectura };
})();

if (typeof module !== "undefined") module.exports = Analisis;
