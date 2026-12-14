"use strict";

/** Чистые функции расчётов: используются и страницей, и проверяются тестами в CI. */
window.BondCalc = {
  DAY_MS: 86400000,
  YEAR_DAYS: 365.25,

  parseISO: function (s) { return new Date(s + "T00:00:00Z"); },

  yearsToMaturity: function (matDate, now) {
    const n = now || new Date();
    return (this.parseISO(matDate) - n) / (this.YEAR_DAYS * this.DAY_MS);
  },

  couponPerYear: function (couponValue, periodDays) {
    if (!periodDays) return null;
    return couponValue * 365 / periodDays;
  },

  couponYieldPct: function (couponValue, periodDays, pricePct, faceValue) {
    const priceRub = pricePct / 100 * faceValue;
    if (!priceRub) return null;
    return this.couponPerYear(couponValue, periodDays) / priceRub * 100;
  },

  /** Доходность без реинвестирования: купонная + дисконт, размазанный по сроку. */
  simpleYieldPct: function (couponYieldPct, pricePct, years) {
    if (couponYieldPct === null) return null;
    if (!years || years <= 0) return couponYieldPct;
    return couponYieldPct + (100 - pricePct) / pricePct / years * 100;
  },

  couponCount: function (nextCouponISO, matDateISO, periodDays) {
    if (!nextCouponISO || !periodDays) return 0;
    let d = this.parseISO(nextCouponISO).getTime();
    const mat = this.parseISO(matDateISO).getTime();
    let n = 0;
    while (d <= mat) { n += 1; d += periodDays * this.DAY_MS; }
    return n;
  },

  calcPurchase: function (amount, pricePct, faceValue, accruedInt) {
    const perBond = pricePct / 100 * faceValue + accruedInt;
    if (perBond <= 0 || amount < perBond) {
      return { perBond: perBond, qty: 0, cost: 0, change: amount };
    }
    const qty = Math.floor(amount / perBond);
    return { perBond: perBond, qty: qty, cost: qty * perBond, change: amount - qty * perBond };
  },

  calcCoupons: function (qty, nCoupons, couponValue, taxPct) {
    const gross = nCoupons * couponValue * qty;
    const tax = gross * taxPct / 100;
    return { gross: gross, tax: tax, net: gross - tax };
  },

  /** Налог по режиму ИИС-3: положительный финансовый результат (валовые купоны +
   *  положительная переоценка) освобождается от НДФЛ в пределах 30 млн ₽ по всем
   *  договорам ИИС, прекращённым в одном налоговом периоде; минимальный срок
   *  владения счётом, открытым в 2024–2026 гг., — 5 лет. Сверх лимита — НДФЛ
   *  по общей ставке (в калькуляторе принято 15%). */
  calcIisTax: function (grossCoupons, positiveReval, limitRub, ratePct) {
    const finRes = grossCoupons + Math.max(0, positiveReval);
    const taxable = Math.max(0, finRes - limitRub);
    return { finRes: finRes, taxable: taxable, tax: taxable * ratePct / 100 };
  },

  netAnnualPct: function (proceeds, cost, days) {
    if (cost <= 0 || days <= 0 || proceeds <= 0) return null;
    return (Math.pow(proceeds / cost, this.YEAR_DAYS / days) - 1) * 100;
  },

  /** Чистая доходность (XIRR): покупка сегодня, купоны по графику (уже после
   *  налога), номинал при погашении. Возвращает % годовых или null.
   *  finalAdj — необязательная корректировка выплаты в дату погашения
   *  (например, налог ИИС-3, удерживаемый при закрытии счёта). */
  netYieldXirr: function (cost, netCoupon, nCoupons, firstCouponDays, periodDays, faceValue, daysTotal, finalAdj) {
    if (!(cost > 0) || !nCoupons || nCoupons < 1 || !periodDays || !(daysTotal > 0)) return null;
    const flows = [];
    for (let k = 0; k < nCoupons; k++) {
      flows.push([Math.min(firstCouponDays + k * periodDays, daysTotal), netCoupon]);
    }
    flows.push([daysTotal, faceValue + (finalAdj || 0)]);
    const pv = (r) => {
      let s = -cost;
      for (const f of flows) s += f[1] / Math.pow(1 + r, f[0] / 365.25);
      return s;
    };
    const HI = 5;
    if (pv(HI) >= 0) return null;
    let lo = 0;
    if (pv(lo) <= 0) {
      lo = null;
      for (const r0 of [-0.1, -0.25, -0.5, -0.75, -0.9]) {
        if (pv(r0) > 0) { lo = r0; break; }
      }
      if (lo === null) return null;
    }
    let hi = HI;
    for (let i = 0; i < 200; i++) {
      const mid = (lo + hi) / 2;
      if (pv(mid) > 0) lo = mid; else hi = mid;
    }
    return ((lo + hi) / 2) * 100;
  },

  /** Прогноз цены через daysHorizon дней: цена линейно сближается к номиналу
   *  к дате погашения (daysTotal — дней от сегодня до погашения). Если бумага
   *  погашается раньше горизонта — цена = номинал (переоценка засчитана вся). */
  priceInDays: function (priceRub, faceValue, daysTotal, daysHorizon) {
    if (!(daysTotal > 0)) return faceValue;
    const k = Math.min(Math.max(daysHorizon, 0), daysTotal) / daysTotal;
    return faceValue + (priceRub - faceValue) * (1 - k);
  },

  /** Реальный график купонов из bondization Мосбиржи: rows — строки секции
   *  coupons, coupondate на позиции 3, value на позиции 9. Берём будущие
   *  выплаты в окне daysHorizon от сегодня; возвращает [{days, amount}]. */
  couponScheduleFromBondization: function (rows, nowMs, daysHorizon) {
    const out = [];
    if (!Array.isArray(rows)) return out;
    for (const r of rows) {
      const d = r[3], v = r[9];
      if (!d || v === null || v === undefined) continue;
      const ms = this.parseISO(d).getTime();
      const days = Math.round((ms - nowMs) / this.DAY_MS);
      if (days > 0 && days <= daysHorizon) out.push({ days: days, amount: v });
    }
    out.sort((a, b) => a.days - b.days);
    return out;
  },

  /** Резервный график, если bondization недоступен: следующий купон и далее
   *  с шагом periodDays, суммы равны COUPONVALUE. */
  couponScheduleFallback: function (nextCouponISO, periodDays, couponValue, daysHorizon) {
    const out = [];
    if (!nextCouponISO || !periodDays || !couponValue) return out;
    let ms = this.parseISO(nextCouponISO).getTime();
    const now = Date.now();
    while (ms <= now + daysHorizon * this.DAY_MS) {
      const days = Math.round((ms - now) / this.DAY_MS);
      if (days > 0) out.push({ days: days, amount: couponValue });
      ms += periodDays * this.DAY_MS;
    }
    return out;
  },

  /** Наращивание выплат до конца горизонта по простой ставке ratePct:
   *  выплата × (1 + r × (horizon − дней до выплаты) / horizon). При ratePct=0 —
   *  просто сумма выплат ("проценты буллетом": процентный кусок в конце). */
  fvPayments: function (payments, ratePct, daysHorizon) {
    if (!(daysHorizon > 0)) return 0;
    let s = 0;
    for (const p of payments) {
      s += p.amount * (1 + ratePct / 100 * Math.max(daysHorizon - p.days, 0) / daysHorizon);
    }
    return s;
  }
};
