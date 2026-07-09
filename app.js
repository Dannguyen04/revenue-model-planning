/* =============================================================================
 * Interactive Revenue Model Simulator — Phase 3 (Vanilla JS, ES6+)
 * =============================================================================
 * Kiến trúc phân lớp, mỗi lớp là một module độc lập:
 *
 *   [1] Config        Hằng số cấu hình
 *   [2] Schema        Trạng thái mặc định (mô phỏng payload của backend)
 *   [2b] Currency     Quy đổi thuần USD <-> đơn vị hiển thị
 *   [3] Engine        Calculation Engine — HÀM THUẦN, không biết DOM tồn tại
 *   [4] ChartAdapter  Chuẩn hoá output của Engine -> series cho Recharts/SVG
 *   [5] Format        Trình bày số liệu
 *   [6] Store         Multi-scenario state + pub/sub (Zustand-like)
 *   [7] Chart         Vẽ SVG thuần (không thư viện ngoài)
 *   [8] View          Render DOM từ kết quả tính toán
 *   [9] Controller    Gắn kết Store <-> View, lắng nghe input người dùng
 *
 * Đường nâng cấp sang React:
 *   - Engine + ChartAdapter là hàm thuần -> bọc trong `useMemo`, hoặc chạy
 *     nguyên xi trên Node.js (`require('./app.js')`) cho unit test / API.
 *   - Store (getState/setPath/subscribe) -> thay bằng useState / Zustand.
 *   - Chart -> thay bằng <AreaChart> của Recharts, ăn thẳng
 *     `ChartAdapter.toSeries(projection)` mà không cần đổi Engine.
 *   - Schema.createScenario() chính là hình dạng row trong PostgreSQL:
 *       scenarios(id, name, initial_cash, fixed_costs, payment_delay_days, ...)
 *       revenue_blocks(id, scenario_id, type, name, params JSONB)
 *       valuations(id, scenario_id, multiple, discount_rate, raise_amount)
 * ========================================================================== */

'use strict';

/* =============================================================================
 * [1] CONFIG
 * ========================================================================== */
const Config = Object.freeze({
  HORIZON_MONTHS: 60,          // 5 năm
  MONTHS_PER_QUARTER: 3,
  MONTHS_PER_YEAR: 12,
  START_YEAR: 2027,
  DAYS_PER_MONTH: 30,

  /** Thuế TNDN. Đổi ở đây là đổi toàn hệ thống. */
  TAX_RATE: 0.20,

  /** Số năm dùng để chiết khấu Terminal Value về hiện tại. */
  VALUATION_YEARS: 5,

  /**
   * Mọi con số tiền trong `state` và trong Engine đều tính theo BASE_CURRENCY.
   * VND chỉ là một lớp trình bày ở ranh giới nhập/xuất, không phải đơn vị lưu trữ
   * — nhờ vậy đổi tiền tệ không bao giờ làm sai lệch phép toán tài chính.
   */
  BASE_CURRENCY: 'USD',
  CURRENCIES: {
    USD: { code: 'USD', locale: 'en-US', symbol: '$', defaultRate: 1 },
    VND: { code: 'VND', locale: 'vi-VN', symbol: '₫', defaultRate: 25000 },
  },

  MONTH_LABELS: ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun',
                 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'],

  /** Thứ tự tab trên UI. `base` là mốc so sánh của hai kịch bản còn lại. */
  SCENARIOS: ['worst', 'base', 'best'],
  SCENARIO_LABELS: { worst: 'Yếu', base: 'Trung bình', best: 'Tốt' },

  LIMITS: {
    exchangeRate:     { min: 1, max: 1000000 },
    initialCash:      { min: 0, max: Infinity },
    fixedCosts:       { min: 0, max: Infinity },
    interestExpense:  { min: 0, max: Infinity },
    grossMargin:      { min: 0, max: 100 },
    paymentDelayDays: { min: 0, max: 90 },
    initialCustomers: { min: 0, max: Infinity },
    arpu:             { min: 0, max: Infinity },
    qoqChurnRate:     { min: 0, max: 100 },
    marketingBudget:  { min: 0, max: Infinity },
    cac:              { min: 0, max: Infinity },
    multiple:         { min: 0, max: 50 },
    discountRate:     { min: 0, max: 100 },
    raiseAmount:      { min: 0, max: Infinity },
  },
});

/* =============================================================================
 * [2] SCHEMA
 * ---------------------------------------------------------------------------
 * Quy ước đơn vị:
 *   - qoqChurnRate   : PHẦN TRĂM MỖI QUÝ (8 = 8%/quý), không phải mỗi tháng.
 *   - marketingBudget: tiền chi MỖI THÁNG (dòng tiền ra hằng tháng).
 *   - cac            : chi phí thu hút 1 khách hàng.
 *   - grossMargin    : PHẦN TRĂM biên lợi nhuận gộp (75 = 75%).
 *   - interestExpense: lãi vay phải trả MỖI THÁNG.
 *   - paymentDelayDays: 0/30/60/90 — độ trễ giữa ghi nhận doanh thu và thu tiền.
 *   - multiple       : bội số định giá áp lên doanh thu năm thứ 5.
 *   - discountRate   : PHẦN TRĂM tỷ suất chiết khấu mỗi năm.
 *
 * Growth Rate KHÔNG còn là input. Nó là chỉ số KẾT QUẢ, suy ra từ
 * (Marketing Budget / CAC) so với lượng khách rời bỏ.
 * ========================================================================== */
const Schema = {
  /** Ba bộ giả định Yếu / Trung bình / Tốt. */
  PRESETS: {
    worst: {
      global: { initialCash: 100000, fixedCosts: 11000, interestExpense: 700,
                grossMargin: 62, paymentDelayDays: 60 },
      params: { initialCustomers: 500, arpu: 30, qoqChurnRate: 15,
                marketingBudget: 4000, cac: 400 },
      valuation: { multiple: 3, discountRate: 35, raiseAmount: 500000 },
    },
    base: {
      global: { initialCash: 100000, fixedCosts: 9000, interestExpense: 400,
                grossMargin: 75, paymentDelayDays: 30 },
      params: { initialCustomers: 500, arpu: 40, qoqChurnRate: 8,
                marketingBudget: 6000, cac: 250 },
      valuation: { multiple: 5, discountRate: 30, raiseAmount: 500000 },
    },
    best: {
      global: { initialCash: 100000, fixedCosts: 8500, interestExpense: 250,
                grossMargin: 82, paymentDelayDays: 0 },
      params: { initialCustomers: 500, arpu: 50, qoqChurnRate: 4,
                marketingBudget: 9000, cac: 180 },
      valuation: { multiple: 8, discountRate: 25, raiseAmount: 500000 },
    },
  },

  createScenario(key = 'base') {
    const preset = Schema.PRESETS[key] ?? Schema.PRESETS.base;
    return {
      key,
      name: Config.SCENARIO_LABELS[key] ?? key,
      global: { ...preset.global, horizonMonths: Config.HORIZON_MONTHS },
      revenueBlocks: [
        {
          id: 'blk_subscription_1',
          type: 'subscription',
          name: 'Subscription',
          params: { ...preset.params },
        },
      ],
      valuation: { ...preset.valuation },
    };
  },

  /**
   * `ui` nằm ngoài `scenarios` một cách có chủ đích: tiền tệ là tuỳ chọn hiển
   * thị của người xem, không phải giả định tài chính của kịch bản. Khi lên
   * PostgreSQL, `ui` thuộc về user preferences chứ không thuộc bảng scenarios.
   */
  createUiState() {
    return {
      currency: Config.BASE_CURRENCY,
      exchangeRate: Config.CURRENCIES.VND.defaultRate,
    };
  },

  createDefaultState() {
    return {
      activeScenario: 'base',
      scenarios: Object.fromEntries(
        Config.SCENARIOS.map((key) => [key, Schema.createScenario(key)]),
      ),
      ui: Schema.createUiState(),
    };
  },
};

/* =============================================================================
 * [2b] CURRENCY — quy đổi thuần giữa đơn vị lưu trữ (USD) và đơn vị hiển thị
 * ========================================================================== */
const Currency = (() => {
  const configOf = (code) => Config.CURRENCIES[code] ?? Config.CURRENCIES[Config.BASE_CURRENCY];

  /** Bao nhiêu đơn vị hiển thị cho 1 đơn vị gốc. USD -> 1, VND -> tỉ giá. */
  const rateOf = (ui) => (ui.currency === Config.BASE_CURRENCY ? 1 : ui.exchangeRate);

  const toDisplay = (baseValue, ui) => baseValue * rateOf(ui);
  const toBase = (displayValue, ui) => displayValue / rateOf(ui);

  /** VND không có phần lẻ; USD giữ nguyên để không nuốt mất số cent. */
  const roundForInput = (value, ui) => (ui.currency === 'VND' ? Math.round(value) : value);

  return { configOf, rateOf, toDisplay, toBase, roundForInput };
})();

/* =============================================================================
 * [3] CALCULATION ENGINE — thuần, không side-effect, không chạm DOM
 * ========================================================================== */
const Engine = (() => {

  const toRate = (percent) => percent / 100;
  const quarterOf = (month) => Math.ceil(month / Config.MONTHS_PER_QUARTER);
  const isQuarterEnd = (month) => month % Config.MONTHS_PER_QUARTER === 0;
  const yearIndexOf = (month) => Math.floor((month - 1) / Config.MONTHS_PER_YEAR);
  const isYearEnd = (month) => month % Config.MONTHS_PER_YEAR === 0;

  /** 30 ngày = 1 tháng dòng tiền. 45 ngày làm tròn về 2 tháng (1.5 -> 2). */
  const delayToMonths = (days) => Math.round(days / Config.DAYS_PER_MONTH);

  /**
   * Dự phóng một revenue block kiểu subscription theo nhịp QUÝ.
   *
   * Cohort khách hàng đứng yên trong suốt một quý, chỉ được tính lại vào cuối
   * mỗi quý nên khách mới chỉ sinh doanh thu từ tháng đầu quý kế tiếp:
   *
   *   churned  = c * qoqChurn
   *   acquired = (marketingBudget * 3) / CAC      // ngân sách cả quý
   *   c_next   = max(0, c - churned + acquired)
   *
   * Doanh thu GHI NHẬN theo từng tháng: recognizedRevenue = c * ARPU.
   * Marketing được CHI mỗi tháng, kể cả khi khách hàng chưa nhập cohort.
   *
   * @returns {{rows: Array, endingCustomers: number, acquiredPerQuarter: number}}
   */
  function projectSubscriptionBlock(block, months) {
    const { initialCustomers, arpu, qoqChurnRate, marketingBudget, cac } = block.params;
    const churn = toRate(qoqChurnRate);

    // CAC = 0 nghĩa là "chưa khai báo", không phải "khách hàng miễn phí vô hạn".
    const acquiredPerQuarter = cac > 0
      ? (marketingBudget * Config.MONTHS_PER_QUARTER) / cac
      : 0;

    const rows = [];
    let customers = initialCustomers;

    for (let month = 1; month <= months; month += 1) {
      const quarterEnd = isQuarterEnd(month);

      // Ghi nhận doanh thu TRƯỚC khi cập nhật cohort, để biến động cuối quý
      // không hồi tố vào chính tháng đó.
      rows.push({
        month,
        customers,
        recognizedRevenue: customers * arpu,
        marketingSpend: marketingBudget,
      });

      if (quarterEnd) {
        customers = Math.max(0, customers - customers * churn + acquiredPerQuarter);
      }
    }

    return { rows, endingCustomers: customers, acquiredPerQuarter };
  }

  /** Bảng phân phối: type -> projector. Phase 4 chỉ cần thêm key mới vào đây. */
  const PROJECTORS = {
    subscription: projectSubscriptionBlock,
  };

  function projectBlock(block, months) {
    const projector = PROJECTORS[block.type];
    if (!projector) {
      throw new Error(`Engine: chưa hỗ trợ revenue block type "${block.type}"`);
    }
    return projector(block, months);
  }

  /**
   * P&L một tháng — thuần accrual, đúng theo chuỗi công thức nghiệp vụ:
   *
   *   Gross Profit       = Revenue - COGS
   *   EBIT               = Gross Profit - Total Expenses
   *   Profit Before Tax  = EBIT - Interest Expenses
   *   Net Profit         = PBT * (1 - taxRate)
   *
   * Lưu ý: thuế CHỈ đánh trên lợi nhuận dương. Tháng lỗ không sinh "thuế âm"
   * (hoàn thuế) — nếu nhân thẳng PBT âm với (1 - 0.2) thì mô hình sẽ tự bịa ra
   * một khoản trợ cấp không có thật và thổi phồng dòng tiền.
   */
  function computeIncomeStatement({ revenue, grossMargin, fixedCosts, marketingSpend, interestExpense }) {
    const cogs = revenue * (1 - toRate(grossMargin));
    const grossProfit = revenue - cogs;
    const totalExpenses = fixedCosts + marketingSpend;
    const ebit = grossProfit - totalExpenses;
    const profitBeforeTax = ebit - interestExpense;
    const tax = profitBeforeTax > 0 ? profitBeforeTax * Config.TAX_RATE : 0;
    const netProfit = profitBeforeTax - tax;

    return { cogs, grossProfit, totalExpenses, ebit, interestExpense, profitBeforeTax, tax, netProfit };
  }

  /**
   * Chạy toàn bộ dự phóng tài chính cho MỘT kịch bản, 60 tháng.
   *
   * Hai trục song song, cố ý không trộn lẫn:
   *   - P&L (accrual)   : dùng recognizedRevenue -> netProfit. Đây là báo cáo.
   *   - Cash (thực thu) : dùng cashIn = recognizedRevenue[m - delay]. Đây là runway.
   * Chỉ trục Cash mới được cộng vào tiền mặt.
   *
   * @param {object} scenario — hình dạng theo Schema.createScenario()
   */
  function runProjection(scenario) {
    const { initialCash, fixedCosts, interestExpense, grossMargin,
            paymentDelayDays, horizonMonths } = scenario.global;
    const delayMonths = delayToMonths(paymentDelayDays);

    const projections = scenario.revenueBlocks.map((b) => projectBlock(b, horizonMonths));

    // Pass 1 — cộng dồn mọi revenue block theo từng tháng (accrual basis).
    const recognized = [];
    const marketing = [];
    const customers = [];

    for (let i = 0; i < horizonMonths; i += 1) {
      recognized.push(projections.reduce((sum, p) => sum + p.rows[i].recognizedRevenue, 0));
      marketing.push(projections.reduce((sum, p) => sum + p.rows[i].marketingSpend, 0));
      customers.push(projections.reduce((sum, p) => sum + p.rows[i].customers, 0));
    }

    // Pass 2 — P&L + quy đổi sang cash basis rồi cộng dồn tiền mặt.
    const months = [];
    let cash = initialCash;
    let totalRecognized = 0;
    let totalCollected = 0;

    for (let i = 0; i < horizonMonths; i += 1) {
      const month = i + 1;
      const revenue = recognized[i];
      const marketingSpend = marketing[i];

      const pnl = computeIncomeStatement({
        revenue, grossMargin, fixedCosts, marketingSpend, interestExpense,
      });

      const sourceIndex = i - delayMonths;
      const cashIn = sourceIndex >= 0 ? recognized[sourceIndex] : 0;

      // Dòng tiền thực: tiền thu về, trừ mọi khoản đã CHI trong tháng.
      // COGS/lãi vay/chi phí được giả định trả ngay, chỉ doanh thu là bị trễ.
      const netCashFlow = cashIn - pnl.cogs - pnl.totalExpenses - interestExpense - pnl.tax;

      cash += netCashFlow;
      totalRecognized += revenue;
      totalCollected += cashIn;

      months.push({
        month,
        year: Config.START_YEAR + yearIndexOf(month),
        quarter: quarterOf(month),
        isQuarterEnd: isQuarterEnd(month),
        isYearEnd: isYearEnd(month),
        customers: customers[i],
        recognizedRevenue: revenue,
        cashIn,
        fixedCosts,
        marketingSpend,
        ...pnl,
        netCashFlow,
        endingCash: cash,
        isNegative: cash < 0,
      });
    }

    const years = aggregateYearly(months);

    return {
      months,
      years,
      quarters: summarizeQuarters(months, projections),
      runway: computeRunway(months),
      valuation: computeValuation(years, scenario.valuation),
      summary: {
        totalRecognizedRevenue: totalRecognized,
        totalCollected,
        accountsReceivable: totalRecognized - totalCollected,
        totalMarketingSpend: marketing.reduce((a, b) => a + b, 0),
        totalNetProfit: months.reduce((sum, m) => sum + m.netProfit, 0),
        endingCash: cash,
        endCustomers: months[months.length - 1].customers,
        endRevenue: months[months.length - 1].recognizedRevenue,
        delayMonths,
      },
    };
  }

  /**
   * Gộp mỗi 12 tháng thành 1 năm (2027..2031) để render bảng tổng hợp.
   *
   * Quy tắc gộp phụ thuộc bản chất chỉ tiêu:
   *   - Chỉ tiêu DÒNG (revenue, chi phí, lợi nhuận): CỘNG DỒN 12 tháng.
   *   - Chỉ tiêu SỐ DƯ (tiền mặt, khách hàng): lấy giá trị CUỐI kỳ.
   * Cộng dồn tiền mặt cuối kỳ sẽ cho ra một con số vô nghĩa.
   *
   * @param {Array} monthlyData — mảng tháng do runProjection sinh ra
   * @returns {Array<Object>} một object cho mỗi năm
   */
  function aggregateYearly(monthlyData) {
    const FLOW_KEYS = [
      'recognizedRevenue', 'cashIn', 'cogs', 'grossProfit', 'fixedCosts',
      'marketingSpend', 'totalExpenses', 'ebit', 'interestExpense',
      'profitBeforeTax', 'tax', 'netProfit', 'netCashFlow',
    ];

    const yearCount = Math.ceil(monthlyData.length / Config.MONTHS_PER_YEAR);

    return Array.from({ length: yearCount }, (_, y) => {
      const slice = monthlyData.slice(
        y * Config.MONTHS_PER_YEAR,
        (y + 1) * Config.MONTHS_PER_YEAR,
      );
      const last = slice[slice.length - 1];

      const flows = Object.fromEntries(
        FLOW_KEYS.map((key) => [key, slice.reduce((sum, m) => sum + m[key], 0)]),
      );

      return {
        year: Config.START_YEAR + y,
        yearIndex: y,
        monthCount: slice.length,
        ...flows,
        // Số dư: lấy cuối kỳ, không cộng dồn.
        endingCash: last.endingCash,
        endCustomers: last.customers,
        isNegative: last.endingCash < 0,
      };
    });
  }

  /**
   * Module định giá — chiết khấu dòng tiền về hiện tại.
   *
   *   Terminal Value = Revenue(năm 5) * Multiple
   *   PV             = Terminal Value / (1 + DiscountRate)^5
   *   Post-Money     = PV + Raised Capital
   *   Equity Offered = Raised Capital / Post-Money * 100%
   */
  function computeValuation(years, valuationParams) {
    const { multiple, discountRate, raiseAmount } = valuationParams;
    const yearsToDiscount = Config.VALUATION_YEARS;

    // Doanh thu năm cuối cùng của mô hình (năm thứ 5).
    const finalYear = years[years.length - 1];
    const revenueYear5 = finalYear ? finalYear.recognizedRevenue : 0;

    const terminalValue = revenueYear5 * multiple;
    const presentValue = terminalValue / ((1 + toRate(discountRate)) ** yearsToDiscount);
    const postMoney = presentValue + raiseAmount;

    // Gọi vốn khi định giá bằng 0 thì tỷ lệ pha loãng không xác định, không phải 100%.
    const equityOffered = postMoney > 0 ? (raiseAmount / postMoney) * 100 : 0;

    return {
      revenueYear5,
      terminalValue,
      presentValue,
      preMoney: presentValue,
      postMoney,
      raiseAmount,
      equityOffered,
      yearsToDiscount,
      isMeaningful: postMoney > 0 && revenueYear5 > 0,
    };
  }

  /**
   * Growth Rate giờ là ĐẦU RA, không phải đầu vào.
   * Vì `acquired` là con số tuyệt đối (budget/CAC) còn `churned` lại tỉ lệ với
   * quy mô cohort, tốc độ tăng trưởng suy giảm dần theo từng quý.
   */
  function summarizeQuarters(months, projections) {
    const perQuarter = Config.MONTHS_PER_QUARTER;
    const quarterCount = Math.ceil(months.length / perQuarter);
    const endingCustomers = projections.reduce((sum, p) => sum + p.endingCustomers, 0);

    return Array.from({ length: quarterCount }, (_, q) => {
      const startRow = months[q * perQuarter];
      const isLast = q === quarterCount - 1;
      const start = startRow.customers;
      const end = isLast ? endingCustomers : months[(q + 1) * perQuarter].customers;

      return {
        quarter: q + 1,
        year: startRow.year,
        startCustomers: start,
        endCustomers: end,
        impliedGrowthRate: start > 0 ? ((end - start) / start) * 100 : 0,
      };
    });
  }

  /**
   * Runway = số tháng trụ được trước khi tiền mặt âm.
   * @returns {{isSolvent:boolean, depletionMonth:number|null, monthsSurvived:number}}
   */
  function computeRunway(months) {
    const depleted = months.find((m) => m.isNegative);
    return {
      isSolvent: !depleted,
      depletionMonth: depleted ? depleted.month : null,
      monthsSurvived: depleted ? depleted.month - 1 : months.length,
    };
  }

  return {
    runProjection, projectBlock, aggregateYearly, computeValuation,
    computeIncomeStatement, computeRunway, summarizeQuarters,
    quarterOf, isQuarterEnd, yearIndexOf, isYearEnd, delayToMonths,
  };
})();

/* =============================================================================
 * [4] CHART ADAPTER — hàm thuần: output Engine -> series cho thư viện biểu đồ
 * ---------------------------------------------------------------------------
 * `toSeries()` trả về đúng Array of Objects mà Recharts <AreaChart> cần:
 *
 *   <AreaChart data={ChartAdapter.toSeries(projection)}>
 *     <Area type="monotone" dataKey="fixedCosts"     stackId="costs" />
 *     <Area type="monotone" dataKey="marketingSpend" stackId="costs" />
 *     <Line type="monotone" dataKey="cashIn" />
 *   </AreaChart>
 * ========================================================================== */
const ChartAdapter = (() => {

  const labelOf = (month) => {
    const label = Config.MONTH_LABELS[(month - 1) % Config.MONTHS_PER_YEAR];
    const year = Config.START_YEAR + Math.floor((month - 1) / Config.MONTHS_PER_YEAR);
    return `${label} '${String(year).slice(2)}`;
  };

  /** @returns {Array<Object>} một object phẳng cho mỗi tháng. */
  function toSeries(projection) {
    return projection.months.map((m) => ({
      month: labelOf(m.month),
      monthIndex: m.month,
      year: m.year,
      quarter: `Q${m.quarter}`,
      customers: Math.round(m.customers),
      revenue: m.recognizedRevenue,
      cashIn: m.cashIn,
      cogs: m.cogs,
      grossProfit: m.grossProfit,
      fixedCosts: m.fixedCosts,
      marketingSpend: m.marketingSpend,
      costs: m.totalExpenses,
      ebit: m.ebit,
      netProfit: m.netProfit,
      netCash: m.netCashFlow,
      endingCash: m.endingCash,
    }));
  }

  /** Series theo NĂM — dùng cho bar chart tổng hợp 2027..2031. */
  function toYearlySeries(projection) {
    return projection.years.map((y) => ({
      year: String(y.year),
      revenue: y.recognizedRevenue,
      grossProfit: y.grossProfit,
      ebit: y.ebit,
      netProfit: y.netProfit,
      endingCash: y.endingCash,
      endCustomers: Math.round(y.endCustomers),
    }));
  }

  /** Series gộp 2 kịch bản, kèm cột delta — dùng cho biểu đồ so sánh. */
  function toComparisonSeries(baseProjection, compareProjection) {
    const base = toSeries(baseProjection);
    const compare = toSeries(compareProjection);

    return base.map((row, i) => ({
      month: row.month,
      monthIndex: row.monthIndex,
      baseEndingCash: row.endingCash,
      compareEndingCash: compare[i].endingCash,
      deltaEndingCash: compare[i].endingCash - row.endingCash,
      baseRevenue: row.revenue,
      compareRevenue: compare[i].revenue,
      deltaRevenue: compare[i].revenue - row.revenue,
    }));
  }

  return { toSeries, toYearlySeries, toComparisonSeries };
})();

/* =============================================================================
 * [5] FORMAT — chỉ lo việc trình bày
 * ========================================================================== */
const Format = (() => {
  let ui = Schema.createUiState();
  let formatters = build(ui);

  /**
   * Locale quyết định dấu ngăn cách: en-US dùng dấu phẩy ($1,234,567),
   * vi-VN dùng dấu chấm (1.234.567 ₫). Ta không tự chèn dấu bằng tay —
   * Intl làm đúng theo chuẩn của từng ngôn ngữ.
   */
  function build(uiState) {
    const { code, locale } = Currency.configOf(uiState.currency);
    return {
      currency: new Intl.NumberFormat(locale, {
        style: 'currency', currency: code, maximumFractionDigits: 0,
      }),
      compact: new Intl.NumberFormat(locale, {
        style: 'currency', currency: code, notation: 'compact', maximumFractionDigits: 1,
      }),
      integer: new Intl.NumberFormat(locale, { maximumFractionDigits: 0 }),
    };
  }

  /** Controller gọi trước mỗi lần render. Mọi hàm dưới đây nhận giá trị GỐC (USD). */
  function configure(uiState) {
    ui = uiState;
    formatters = build(uiState);
  }

  const money = (baseValue) => formatters.currency.format(Currency.toDisplay(baseValue, ui));

  return {
    configure,
    money,
    moneyCompact: (baseValue) => formatters.compact.format(Currency.toDisplay(baseValue, ui)),
    count: (value) => formatters.integer.format(Math.round(value)),
    percent: (value) => `${Number(value.toFixed(1))}%`,
    signedPercent: (value) => `${value >= 0 ? '+' : ''}${Number(value.toFixed(1))}%`,
    signedMoney: (baseValue) => (baseValue >= 0 ? `+${money(baseValue)}` : money(baseValue)),
    multiple: (value) => `${Number(value.toFixed(1))}x`,
  };
})();

/* =============================================================================
 * [6] STORE — multi-scenario (Zustand-like), nguồn sự thật duy nhất + pub/sub
 * ---------------------------------------------------------------------------
 * state = {
 *   activeScenario: 'base',
 *   scenarios: { worst: {...}, base: {...}, best: {...} },
 *   ui: { currency, exchangeRate }
 * }
 *
 * `getPath`/`setPath` nhận path TƯƠNG ĐỐI so với kịch bản đang active
 * ("global.fixedCosts"), nên mọi `data-bind` trong HTML không cần biết kịch bản
 * nào đang được chỉnh — đổi tab là toàn bộ form tự trỏ sang state khác và
 * Engine chạy lại toàn mô hình.
 * ========================================================================== */
const Store = (() => {
  let state = Schema.createDefaultState();
  const listeners = new Set();

  const clone = (value) => (typeof structuredClone === 'function'
    ? structuredClone(value)
    : JSON.parse(JSON.stringify(value)));

  const getState = () => state;
  const getScenario = (key) => state.scenarios[key];
  const getActiveScenario = () => state.scenarios[state.activeScenario];
  const getActiveKey = () => state.activeScenario;
  const getUi = () => state.ui;

  /** Tuỳ chọn hiển thị — tách khỏi state tài chính của kịch bản. */
  function setUi(key, value) {
    if (!(key in state.ui) || state.ui[key] === value) return false;
    state.ui[key] = value;
    notify();
    return true;
  }

  /** Đọc giá trị theo path tương đối, vd "valuation.multiple". */
  function getPath(path) {
    return path.split('.').reduce((node, key) => node?.[key], getActiveScenario());
  }

  function setPath(path, value) {
    const keys = path.split('.');
    const lastKey = keys.pop();
    const parent = keys.reduce((node, key) => node[key], getActiveScenario());
    if (parent[lastKey] === value) return false;
    parent[lastKey] = value;
    notify();
    return true;
  }

  function setActiveScenario(key) {
    if (!Config.SCENARIOS.includes(key) || key === state.activeScenario) return;
    state.activeScenario = key;
    notify();
  }

  /** Ghim kịch bản đang chỉnh làm mốc so sánh mới cho hai kịch bản còn lại. */
  function pinAsBase() {
    const snapshot = clone(getActiveScenario());
    state.scenarios.base = { ...snapshot, key: 'base', name: Config.SCENARIO_LABELS.base };
    state.activeScenario = 'base';
    notify();
  }

  /** Trả riêng kịch bản đang chỉnh về preset gốc của nó. */
  function resetActiveScenario() {
    const key = state.activeScenario;
    state.scenarios[key] = Schema.createScenario(key);
    notify();
  }

  function reset() {
    state = Schema.createDefaultState();
    notify();
  }

  /** Kịch bản `key` có khác Base không (bỏ qua metadata). */
  function divergesFromBase(key) {
    const strip = ({ global, revenueBlocks, valuation }) => JSON.stringify({ global, revenueBlocks, valuation });
    return strip(state.scenarios[key]) !== strip(state.scenarios.base);
  }

  const subscribe = (fn) => { listeners.add(fn); return () => listeners.delete(fn); };
  const notify = () => listeners.forEach((fn) => fn(state));

  return {
    getState, getScenario, getActiveScenario, getActiveKey, getUi, setUi,
    getPath, setPath, setActiveScenario,
    pinAsBase, resetActiveScenario, reset, divergesFromBase, subscribe,
  };
})();

/* =============================================================================
 * [7] CHART — SVG thuần, zero dependency
 * ---------------------------------------------------------------------------
 * Đây là chỗ Recharts sẽ thay thế. Nó cố tình chỉ tiêu thụ output của
 * ChartAdapter — cùng thứ dữ liệu mà Recharts sẽ nhận.
 * ========================================================================== */
const Chart = (() => {
  const NS = 'http://www.w3.org/2000/svg';
  const VIEW = { w: 720, h: 240 };
  const PAD = { top: 16, right: 16, bottom: 26, left: 62 };
  const INNER = {
    w: VIEW.w - PAD.left - PAD.right,
    h: VIEW.h - PAD.top - PAD.bottom,
  };

  const node = (name, attrs = {}) => {
    const element = document.createElementNS(NS, name);
    Object.entries(attrs).forEach(([k, v]) => element.setAttribute(k, v));
    return element;
  };

  const xAt = (index, count) => PAD.left + (count === 1 ? 0 : (index * INNER.w) / (count - 1));

  const makeYScale = (min, max) => {
    const span = max - min || 1;
    return (value) => PAD.top + INNER.h * (1 - (value - min) / span);
  };

  const linePath = (points) =>
    points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x},${p.y}`).join(' ');

  /** Vùng tô giữa hai đường (top/bottom) — dùng cho stacked area. */
  const areaPath = (points) => {
    const top = points.map((p, i) => `${i === 0 ? 'M' : 'L'}${p.x},${p.yTop}`).join(' ');
    const bottom = [...points].reverse().map((p) => `L${p.x},${p.yBottom}`).join(' ');
    return `${top} ${bottom} Z`;
  };

  /** Với 60 điểm, chỉ ghi nhãn mỗi 6 tháng để chữ không chồng nhau. */
  const labelStride = (count) => Math.max(1, Math.ceil(count / 10));

  function drawFrame(svg, yScale, min, max, series, options = {}) {
    const ticks = 4;
    for (let i = 0; i <= ticks; i += 1) {
      const value = min + ((max - min) * i) / ticks;
      const y = yScale(value);

      svg.appendChild(node('line', {
        class: 'chart__gridline', x1: PAD.left, x2: PAD.left + INNER.w, y1: y, y2: y,
      }));

      const label = node('text', {
        class: 'chart__tick', x: PAD.left - 10, y: y + 4, 'text-anchor': 'end',
      });
      label.textContent = Format.moneyCompact(value);
      svg.appendChild(label);
    }

    // Đường 0 được vẽ đậm hơn — mốc phá sản.
    if (options.zeroLine && min < 0 && max > 0) {
      svg.appendChild(node('line', {
        class: 'chart__zeroline', x1: PAD.left, x2: PAD.left + INNER.w,
        y1: yScale(0), y2: yScale(0),
      }));
    }

    const stride = labelStride(series.length);
    series.forEach((point, i) => {
      if (i % stride !== 0) return;
      const label = node('text', {
        class: 'chart__tick', x: xAt(i, series.length),
        y: VIEW.h - 8, 'text-anchor': 'middle',
      });
      label.textContent = point.month;
      svg.appendChild(label);
    });
  }

  const createSvg = () => node('svg', {
    class: 'chart__svg', viewBox: `0 0 ${VIEW.w} ${VIEW.h}`,
    preserveAspectRatio: 'none', role: 'img',
  });

  /** Vạch mờ ngăn cách các năm tài chính. */
  function drawYearDividers(svg, series) {
    series.forEach((point, i) => {
      if (i === 0 || point.monthIndex % Config.MONTHS_PER_YEAR !== 1) return;
      const x = xAt(i, series.length);
      svg.appendChild(node('line', {
        class: 'chart__yearline', x1: x, x2: x, y1: PAD.top, y2: PAD.top + INNER.h,
      }));
    });
  }

  /**
   * Biểu đồ 1 — Dòng chảy: chi phí xếp chồng (fixed + marketing),
   * đè lên là tiền thực thu và doanh thu ghi nhận.
   */
  function renderFlows(container, series) {
    const max = Math.max(...series.map((d) => Math.max(d.costs, d.revenue, d.cashIn))) * 1.1 || 1;
    const yScale = makeYScale(0, max);
    const svg = createSvg();

    drawFrame(svg, yScale, 0, max, series);
    drawYearDividers(svg, series);

    const fixedPoints = series.map((d, i) => ({
      x: xAt(i, series.length), yTop: yScale(d.fixedCosts), yBottom: yScale(0),
    }));
    const marketingPoints = series.map((d, i) => ({
      x: xAt(i, series.length),
      yTop: yScale(d.fixedCosts + d.marketingSpend),
      yBottom: yScale(d.fixedCosts),
    }));

    svg.appendChild(node('path', { class: 'chart__area chart__area--fixed', d: areaPath(fixedPoints) }));
    svg.appendChild(node('path', { class: 'chart__area chart__area--marketing', d: areaPath(marketingPoints) }));

    const toPoints = (key) => series.map((d, i) => ({ x: xAt(i, series.length), y: yScale(d[key]) }));
    svg.appendChild(node('path', { class: 'chart__line chart__line--revenue', d: linePath(toPoints('revenue')) }));
    svg.appendChild(node('path', { class: 'chart__line chart__line--cashin', d: linePath(toPoints('cashIn')) }));

    container.replaceChildren(svg);
  }

  /**
   * Biểu đồ 2 — Tiền mặt tích luỹ. Kịch bản Base vẽ nét đứt làm bóng mờ
   * để thấy ngay khoảng cách khi đổi sang kịch bản Yếu / Tốt.
   */
  function renderCash(container, series, ghostSeries = null) {
    const values = series.map((d) => d.endingCash);
    if (ghostSeries) values.push(...ghostSeries.map((d) => d.endingCash));

    const rawMin = Math.min(0, ...values);
    const rawMax = Math.max(0, ...values);
    const padding = (rawMax - rawMin) * 0.1 || 1;
    const min = rawMin - padding;
    const max = rawMax + padding;

    const yScale = makeYScale(min, max);
    const svg = createSvg();

    drawFrame(svg, yScale, min, max, series, { zeroLine: true });
    drawYearDividers(svg, series);

    const points = series.map((d, i) => ({
      x: xAt(i, series.length),
      yTop: yScale(d.endingCash),
      yBottom: yScale(Math.max(min, 0)),
    }));
    svg.appendChild(node('path', { class: 'chart__area chart__area--cash', d: areaPath(points) }));

    if (ghostSeries) {
      const ghost = ghostSeries.map((d, i) => ({ x: xAt(i, ghostSeries.length), y: yScale(d.endingCash) }));
      svg.appendChild(node('path', { class: 'chart__line chart__line--ghost', d: linePath(ghost) }));
    }

    const line = series.map((d, i) => ({ x: xAt(i, series.length), y: yScale(d.endingCash) }));
    svg.appendChild(node('path', { class: 'chart__line chart__line--cash', d: linePath(line) }));

    // Chấm đỏ tại tháng cạn vốn đầu tiên.
    const depletion = series.findIndex((d) => d.endingCash < 0);
    if (depletion !== -1) {
      svg.appendChild(node('circle', {
        class: 'chart__marker', r: 4,
        cx: xAt(depletion, series.length), cy: yScale(series[depletion].endingCash),
      }));
    }

    container.replaceChildren(svg);
  }

  return { renderFlows, renderCash };
})();

/* =============================================================================
 * [8] VIEW — "kết quả tính toán -> DOM". Không chứa logic tài chính.
 * ========================================================================== */
const View = (() => {
  const SELECTORS = {
    rows: '[data-output="projectionRows"]',
    alert: '[data-output="runwayAlert"]',
    yearHead: '[data-output="yearHead"]',
    yearRows: '[data-output="yearRows"]',
    endCustomers: '[data-output="endCustomers"]',
    endMrr: '[data-output="endMrr"]',
    collected: '[data-output="collected"]',
    receivable: '[data-output="receivable"]',
    runway: '[data-output="runway"]',
    runwayCard: '[data-output="runwayCard"]',
    deltaHead: '[data-output="deltaHead"]',
    chartFlows: '[data-output="chartFlows"]',
    chartCash: '[data-output="chartCash"]',
    compareBanner: '[data-output="compareBanner"]',
    delayNote: '[data-output="delayNote"]',
    rateField: '[data-output="rateField"]',
    rateNote: '[data-output="rateNote"]',
    valRevenue: '[data-output="valRevenue"]',
    valTerminal: '[data-output="valTerminal"]',
    valPresent: '[data-output="valPresent"]',
    valPostMoney: '[data-output="valPostMoney"]',
    valEquity: '[data-output="valEquity"]',
    valNote: '[data-output="valNote"]',
  };

  /**
   * Bảng tổng hợp theo năm được render dạng CHUYỂN VỊ: mỗi chỉ tiêu là một
   * hàng, mỗi năm là một cột — đúng cách đọc báo cáo tài chính.
   */
  const YEARLY_ROWS = [
    { label: 'Doanh thu', key: 'recognizedRevenue' },
    { label: 'Giá vốn (COGS)', key: 'cogs', outflow: true },
    { label: 'Gross Profit', key: 'grossProfit', strong: true },
    { label: 'Tổng chi phí hoạt động', key: 'totalExpenses', outflow: true },
    { label: 'EBIT', key: 'ebit', strong: true, signed: true },
    { label: 'Lãi vay', key: 'interestExpense', outflow: true },
    { label: 'Lợi nhuận trước thuế', key: 'profitBeforeTax', signed: true },
    { label: `Thuế TNDN (${Config.TAX_RATE * 100}%)`, key: 'tax', outflow: true },
    { label: 'Lợi nhuận ròng', key: 'netProfit', strong: true, signed: true },
    { label: 'Tiền thực thu', key: 'cashIn', divider: true },
    { label: 'Tiền mặt cuối năm', key: 'endingCash', strong: true, signed: true },
    { label: 'Khách hàng cuối năm', key: 'endCustomers', count: true },
  ];

  const el = {};
  function mount() {
    Object.entries(SELECTORS).forEach(([key, selector]) => {
      el[key] = document.querySelector(selector);
    });

    // Ghi nhớ min/max/step gốc (tính bằng USD) để còn quy đổi khi đổi tiền tệ.
    document.querySelectorAll('[data-money]').forEach((input) => {
      input.dataset.baseMin = input.min;
      input.dataset.baseMax = input.max;
      input.dataset.baseStep = input.step;
    });
  }

  /** Đồng bộ mọi control (range + number + select) trỏ tới cùng path state. */
  function syncInputs(ui, exclude = null) {
    document.querySelectorAll('[data-bind]').forEach((input) => {
      if (input === exclude) return; // tránh nhảy con trỏ trong ô đang gõ

      const base = Store.getPath(input.dataset.bind);
      const value = 'money' in input.dataset
        ? Currency.roundForInput(Currency.toDisplay(base, ui), ui)
        : base;

      if (input.value !== String(value)) input.value = value;
    });

    document.querySelectorAll('[data-bind-ui]').forEach((input) => {
      if (input === exclude) return;
      const value = Store.getUi()[input.dataset.bindUi];
      if (input.value !== String(value)) input.value = value;
    });
  }

  /**
   * Đổi tiền tệ chỉ chạm tới lớp trình bày: ký hiệu tiền, và thang đo của
   * slider. Giá trị trong state không hề bị viết lại.
   */
  function applyCurrency(ui) {
    const { symbol } = Currency.configOf(ui.currency);
    const rate = Currency.rateOf(ui);

    document.querySelectorAll('[data-currency-symbol]').forEach((node) => {
      node.textContent = symbol;
    });

    document.querySelectorAll('[data-money]').forEach((input) => {
      const { baseMin, baseMax, baseStep } = input.dataset;
      if (baseMin !== '') input.min = Number(baseMin) * rate;
      if (baseMax !== '') input.max = Number(baseMax) * rate;
      if (baseStep !== '') input.step = Number(baseStep) * rate;
    });

    // Ô tỉ giá chỉ có nghĩa khi đang xem bằng ngoại tệ.
    el.rateField.hidden = ui.currency === Config.BASE_CURRENCY;
  }

  function syncTabs(activeKey) {
    document.querySelectorAll('[data-scenario]').forEach((tab) => {
      const isActive = tab.dataset.scenario === activeKey;
      tab.classList.toggle('tab--active', isActive);
      tab.setAttribute('aria-selected', String(isActive));
    });
  }

  function cell(text, className, tag = 'td') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
  }

  /* ---- Bảng tổng hợp theo năm (2027..2031) ---- */

  function renderYearlyHead(years) {
    const fragment = document.createDocumentFragment();
    fragment.appendChild(cell('Chỉ tiêu', 'table__cell table__cell--th', 'th'));
    years.forEach((y) => {
      fragment.appendChild(cell(String(y.year), 'table__cell table__cell--th table__cell--num', 'th'));
    });
    el.yearHead.replaceChildren(fragment);
  }

  function renderYearlyBody(years) {
    const fragment = document.createDocumentFragment();

    YEARLY_ROWS.forEach((spec) => {
      const tr = document.createElement('tr');
      tr.className = 'table__row';
      if (spec.divider) tr.classList.add('table__row--divider');

      tr.appendChild(cell(
        spec.label,
        `table__cell table__cell--metric${spec.strong ? ' table__cell--strong' : ''}`,
      ));

      years.forEach((y) => {
        const value = y[spec.key];
        let text;
        if (spec.count) text = Format.count(value);
        else if (spec.outflow) text = value === 0 ? Format.money(0) : `-${Format.money(value)}`;
        else if (spec.signed) text = Format.signedMoney(value);
        else text = Format.money(value);

        const isBad = !spec.count && !spec.outflow && value < 0;
        tr.appendChild(cell(
          text,
          'table__cell table__cell--num'
            + (spec.strong ? ' table__cell--strong' : '')
            + (spec.outflow ? ' table__cell--muted' : '')
            + (isBad ? ' table__cell--negative' : ''),
        ));
      });

      fragment.appendChild(tr);
    });

    el.yearRows.replaceChildren(fragment);
  }

  /* ---- Bảng dòng tiền theo tháng (60 dòng) ---- */

  function renderTable(projection, baseProjection, isComparing) {
    const fragment = document.createDocumentFragment();

    projection.months.forEach((row, i) => {
      const tr = document.createElement('tr');
      tr.className = 'table__row';
      if (row.isNegative) tr.classList.add('table__row--negative');
      if (row.isQuarterEnd) tr.classList.add('table__row--quarter-end');
      if (row.isYearEnd) tr.classList.add('table__row--year-end');

      tr.append(
        cell(`T${row.month}`, 'table__cell table__cell--month'),
        cell(String(row.year), 'table__cell table__cell--quarter'),
        cell(Format.count(row.customers), 'table__cell table__cell--num'),
        cell(Format.money(row.recognizedRevenue), 'table__cell table__cell--num table__cell--muted'),
        cell(Format.money(row.cashIn), 'table__cell table__cell--num'),
        cell(`-${Format.money(row.totalExpenses + row.cogs)}`, 'table__cell table__cell--num table__cell--muted'),
        cell(
          Format.money(row.ebit),
          `table__cell table__cell--num${row.ebit < 0 ? ' table__cell--negative' : ''}`,
        ),
        cell(
          Format.money(row.netProfit),
          `table__cell table__cell--num${row.netProfit < 0 ? ' table__cell--negative' : ''}`,
        ),
        cell(
          Format.money(row.endingCash),
          `table__cell table__cell--num${row.isNegative ? ' table__cell--negative' : ''}`,
        ),
      );

      // Cột Delta: chênh lệch tiền mặt cuối kỳ so với kịch bản Base.
      const delta = row.endingCash - baseProjection.months[i].endingCash;
      const deltaClass = delta > 0 ? ' table__cell--gain' : (delta < 0 ? ' table__cell--loss' : '');
      tr.appendChild(cell(
        isComparing ? Format.signedMoney(delta) : '—',
        `table__cell table__cell--num table__cell--delta${isComparing ? deltaClass : ''}`,
      ));

      if (row.isNegative && projection.runway.depletionMonth === row.month) {
        tr.classList.add('table__row--depletion');
      }
      fragment.appendChild(tr);
    });

    el.rows.replaceChildren(fragment);
  }

  /* ---- Module định giá ---- */

  function renderValuation(valuation) {
    el.valRevenue.textContent = Format.money(valuation.revenueYear5);
    el.valTerminal.textContent = Format.money(valuation.terminalValue);
    el.valPresent.textContent = Format.money(valuation.presentValue);
    el.valPostMoney.textContent = Format.money(valuation.postMoney);
    el.valEquity.textContent = valuation.isMeaningful
      ? Format.percent(valuation.equityOffered)
      : '—';

    el.valNote.textContent = valuation.isMeaningful
      ? `Nhà đầu tư bỏ ${Format.money(valuation.raiseAmount)} để đổi lấy `
        + `${Format.percent(valuation.equityOffered)} cổ phần. `
        + `Pre-money = ${Format.money(valuation.preMoney)}.`
      : 'Chưa đủ dữ liệu định giá — doanh thu năm 5 hoặc bội số đang bằng 0.';
  }

  /* ---- Thẻ thống kê, cảnh báo, ghi chú ---- */

  function renderStats(projection) {
    const { summary, runway } = projection;

    el.endCustomers.textContent = Format.count(summary.endCustomers);
    el.endMrr.textContent = Format.money(summary.endRevenue);
    el.collected.textContent = Format.money(summary.totalCollected);
    el.receivable.textContent = Format.money(summary.accountsReceivable);

    el.runway.textContent = runway.isSolvent
      ? `> ${Config.HORIZON_MONTHS} tháng`
      : `${runway.monthsSurvived} tháng`;

    el.runwayCard.classList.toggle('stat--danger', !runway.isSolvent);
    el.runwayCard.classList.toggle('stat--success', runway.isSolvent);
  }

  function renderAlert(runway) {
    el.alert.hidden = false;
    el.alert.classList.toggle('alert--danger', !runway.isSolvent);
    el.alert.classList.toggle('alert--success', runway.isSolvent);
    el.alert.textContent = runway.isSolvent
      ? `✓ Dòng tiền dương trong suốt ${Config.HORIZON_MONTHS} tháng dự phóng.`
      : `⚠ Cạn vốn tại Tháng ${runway.depletionMonth}. Doanh nghiệp trụ được ${runway.monthsSurvived} tháng.`;
  }

  function renderDelayNote(summary) {
    el.delayNote.textContent = summary.delayMonths === 0
      ? 'Thu tiền ngay trong tháng ghi nhận doanh thu.'
      : `Doanh thu tháng N về tài khoản ở tháng N+${summary.delayMonths}, `
        + `để lại ${Format.money(summary.accountsReceivable)} khoản phải thu chưa thu được.`;
  }

  const rateFormatter = new Intl.NumberFormat('vi-VN');

  function renderRateNote(ui) {
    if (ui.currency === Config.BASE_CURRENCY) return;
    el.rateNote.textContent = `1 USD = ${rateFormatter.format(ui.exchangeRate)} ₫ `
      + '— mọi con số bên dưới đã quy đổi, state vẫn lưu theo USD.';
  }

  function renderCompareBanner(activeKey, diverges) {
    el.compareBanner.hidden = activeKey === 'base';
    if (activeKey === 'base') return;

    const label = Config.SCENARIO_LABELS[activeKey];
    el.compareBanner.textContent = diverges
      ? `Đang xem kịch bản "${label}" — cột Δ đo chênh lệch tiền mặt so với Trung bình.`
      : `Kịch bản "${label}" hiện đang giống hệt Trung bình.`;
  }

  function renderCharts(projection, baseProjection, isComparing) {
    const series = ChartAdapter.toSeries(projection);
    Chart.renderFlows(el.chartFlows, series);
    Chart.renderCash(
      el.chartCash,
      series,
      isComparing ? ChartAdapter.toSeries(baseProjection) : null,
    );
  }

  function render({ projection, baseProjection, isComparing, diverges, activeKey, ui, activeInput }) {
    Format.configure(ui);
    applyCurrency(ui);
    syncInputs(ui, activeInput);
    syncTabs(activeKey);
    renderRateNote(ui);
    el.deltaHead.textContent = isComparing ? 'Δ vs TB' : 'Δ';

    renderYearlyHead(projection.years);
    renderYearlyBody(projection.years);
    renderTable(projection, baseProjection, isComparing);
    renderValuation(projection.valuation);
    renderStats(projection);
    renderAlert(projection.runway);
    renderDelayNote(projection.summary);
    renderCompareBanner(activeKey, diverges);
    renderCharts(projection, baseProjection, isComparing);
  }

  return { mount, render };
})();

/* =============================================================================
 * [9] CONTROLLER — dây nối duy nhất giữa input, Store, Engine và View
 * ========================================================================== */
const Controller = (() => {
  let activeInput = null;

  const clamp = (value, field) => {
    const limits = Config.LIMITS[field] ?? { min: -Infinity, max: Infinity };
    return Math.min(Math.max(value, limits.min), limits.max);
  };

  /**
   * Ép giá trị người dùng nhập về số hợp lệ, và với ô tiền thì quy đổi từ
   * đơn vị đang hiển thị (có thể là VND) về đơn vị gốc USD trước khi ghi state.
   * @returns {number|undefined} undefined nghĩa là "giữ nguyên giá trị cũ"
   */
  function sanitizeBinding(input) {
    const path = input.dataset.bind;
    const parsed = Number.parseFloat(input.value);
    if (Number.isNaN(parsed)) return undefined; // ô đang trống giữa lúc gõ

    const base = 'money' in input.dataset
      ? Currency.toBase(parsed, Store.getUi())
      : parsed;

    return clamp(base, path.split('.').pop());
  }

  function handleInput(event) {
    const uiInput = event.target.closest('[data-bind-ui]');
    if (uiInput) {
      activeInput = uiInput;
      const key = uiInput.dataset.bindUi;
      const raw = uiInput.value;
      // `currency` là chuỗi ('USD'/'VND'); `exchangeRate` là số.
      Store.setUi(key, key === 'currency' ? raw : clamp(Number.parseFloat(raw) || 1, key));
      return;
    }

    const input = event.target.closest('[data-bind]');
    if (!input) return;

    activeInput = input;
    const value = sanitizeBinding(input);
    if (value !== undefined) Store.setPath(input.dataset.bind, value);
  }

  /** Khi rời ô nhập, ghi lại giá trị đã được clamp để UI không "nói dối". */
  function handleBlur(event) {
    const input = event.target.closest('[data-bind], [data-bind-ui]');
    if (!input) return;
    activeInput = null;

    if ('bindUi' in input.dataset) {
      input.value = Store.getUi()[input.dataset.bindUi];
      return;
    }

    const ui = Store.getUi();
    const base = Store.getPath(input.dataset.bind);
    input.value = 'money' in input.dataset
      ? Currency.roundForInput(Currency.toDisplay(base, ui), ui)
      : base;
  }

  function handleClick(event) {
    const tab = event.target.closest('[data-scenario]');
    if (tab) {
      activeInput = null;
      Store.setActiveScenario(tab.dataset.scenario);
      return;
    }

    const action = event.target.closest('[data-action]')?.dataset.action;
    if (!action) return;
    activeInput = null;

    if (action === 'pin-base') Store.pinAsBase();
    if (action === 'reset-scenario') Store.resetActiveScenario();
    if (action === 'reset') Store.reset();
  }

  /** Vòng lặp phản ứng: state đổi -> Engine tính lại -> View vẽ lại. */
  function onStateChange() {
    const activeKey = Store.getActiveKey();
    const diverges = activeKey !== 'base' && Store.divergesFromBase(activeKey);

    View.render({
      projection: Engine.runProjection(Store.getActiveScenario()),
      baseProjection: Engine.runProjection(Store.getScenario('base')),
      // Cột Δ chỉ có nghĩa khi đang đứng ngoài Base — nếu không nó là
      // Base trừ chính nó, tức toàn số 0 vô nghĩa.
      isComparing: activeKey !== 'base',
      diverges,
      activeKey,
      ui: Store.getUi(),
      activeInput,
    });
  }

  function init() {
    View.mount();
    document.addEventListener('input', handleInput);
    document.addEventListener('change', handleInput); // <select>
    document.addEventListener('blur', handleBlur, true); // blur không bubble
    document.addEventListener('click', handleClick);

    Store.subscribe(onStateChange);
    onStateChange(); // render lần đầu
  }

  return { init };
})();

/* Bootstrap chỉ chạy trong trình duyệt. */
if (typeof document !== 'undefined') {
  Controller.init();
}

/* Cầu nối cho Node: unit-test Engine / Store / dựng API mà không cần DOM. */
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { Engine, ChartAdapter, Store, Schema, Config, Currency, Format };
}
