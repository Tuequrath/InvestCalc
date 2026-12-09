(function () {
  const data = window.INVEST_DATA;
  const marketAssets = [
    { key: "btc", title: "Биткоин", color: "#ee9c42", slider: "btc-slider", output: "btc-value", bar: "bar-btc" },
    { key: "gold", title: "Золото", color: "#c5a653", slider: "gold-slider", output: "gold-value", bar: "bar-gold" },
    { key: "sp500", title: "S&P 500", color: "#6d8ee6", slider: "sp500-slider", output: "sp500-value", bar: "bar-sp" }
  ];
  const fixedIncomeAssets = [
    { key: "bonds", title: "ОВДП UAH", color: "#52a8ae", slider: "bonds-slider", output: "bonds-value", bar: "bar-bonds", denomination: "uah", rate: 0.16 },
    { key: "usdBonds", title: "ОВДП USD", color: "#8774bd", slider: "usd-bonds-slider", output: "usd-bonds-value", bar: "bar-usd-bonds", denomination: "usd", rate: 0.03 },
    { key: "usdDeposit", title: "Банковский депозит USD", color: "#4f8fbd", slider: "usd-deposit-slider", output: "usd-deposit-value", bar: "bar-usd-deposit", denomination: "usd", rate: 0.015 },
    { key: "inzhurUah", title: "Інжур UAH", color: "#cf805d", slider: "inzhur-uah-slider", output: "inzhur-uah-value", bar: "bar-inzhur-uah", denomination: "uah", rate: 0.20 },
    { key: "inzhurUsd", title: "Інжур USD", color: "#a8728e", slider: "inzhur-usd-slider", output: "inzhur-usd-value", bar: "bar-inzhur-usd", denomination: "usd", rate: 0.10 }
  ];
  const assets = [...marketAssets, ...fixedIncomeAssets];
  const $ = (id) => document.getElementById(id);
  const amountInput = $("amount");
  const currencyInput = $("currency");
  const startInput = $("start-month");
  const endInput = $("end-date");
  const inflationInput = $("inflation-toggle");
  const periodicRebalanceInput = $("rebalance-periodic");
  const driftRebalanceInput = $("rebalance-drift");
  const chart = $("growth-chart");
  let allocation = [40, 25, 20, 15, 0, 0, 0, 0];
  let contributionMode = "monthly";
  let lastModel = null;
  let chartGeometry = null;
  let selectedChartIndex = null;
  let chartSelectionPinned = false;
  let lastTouchSelectionAt = 0;

  function parseSeries(rows) {
    return rows.map(([day, value]) => ({ day, value: Number(value) })).filter((row) => Number.isFinite(row.value));
  }

  function previousValue(rows, day) {
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (rows[mid].day <= day) low = mid + 1;
      else high = mid;
    }
    return low ? rows[low - 1] : null;
  }

  function nextValue(rows, day) {
    let low = 0;
    let high = rows.length;
    while (low < high) {
      const mid = (low + high) >> 1;
      if (rows[mid].day < day) low = mid + 1;
      else high = mid;
    }
    return rows[low] || null;
  }

  function monthOf(day) { return day.slice(0, 7); }
  function monthAfter(month) {
    const [year, m] = month.split("-").map(Number);
    return new Date(Date.UTC(year, m, 1)).toISOString().slice(0, 7);
  }
  function monthEnd(month) {
    const [year, m] = month.split("-").map(Number);
    return new Date(Date.UTC(year, m, 0)).toISOString().slice(0, 10);
  }
  function eachMonth(start, end) {
    const months = [];
    for (let month = start; month <= end; month = monthAfter(month)) months.push(month);
    return months;
  }
  function cpiOn(rows, month) {
    const row = previousValue(rows, month);
    return row ? row.value : null;
  }
  function missingCpiMonths(rows, start, end) {
    if (!rows.length) return [];
    const first = rows[0].day > start ? rows[0].day : start;
    const last = rows[rows.length - 1].day < end ? rows[rows.length - 1].day : end;
    const available = new Set(rows.map((row) => row.day));
    return first <= last ? eachMonth(first, last).filter((month) => !available.has(month)) : [];
  }
  function daysBetween(first, last) {
    return (Date.parse(last + "T00:00:00Z") - Date.parse(first + "T00:00:00Z")) / 86400000;
  }
  function fixedIncomeValueAt(lots, asset, day) {
    return lots.reduce((sum, lot) => {
      const years = Math.max(0, daysBetween(lot.day, day) / 365);
      return sum + lot.principal * Math.pow(1 + asset.rate, years);
    }, 0);
  }
  function portfolioExtremes(points) {
    let maxGrowth = null;
    let maxGrowthMonth = null;
    let maxDrawdown = 0;
    let drawdownPeakMonth = points[0]?.month || null;
    let drawdownTroughMonth = points[0]?.month || null;
    let performance = 1;
    let peak = 1;
    let peakMonth = points[0]?.month || null;

    points.forEach((point, index) => {
      if (point.invested > 0) {
        const growth = point.value / point.invested - 1;
        if (maxGrowth == null || growth > maxGrowth) {
          maxGrowth = growth;
          maxGrowthMonth = point.month;
        }
      }

      const previous = points[index - 1];
      const newContributions = previous ? point.invested - previous.invested : point.invested;
      const capitalAtStart = (previous?.value || 0) + newContributions;
      if (capitalAtStart > 0) performance *= point.value / capitalAtStart;
      if (performance > peak) {
        peak = performance;
        peakMonth = point.month;
      }
      const drawdown = peak ? performance / peak - 1 : 0;
      if (drawdown < maxDrawdown) {
        maxDrawdown = drawdown;
        drawdownPeakMonth = peakMonth;
        drawdownTroughMonth = point.month;
      }
    });

    return { maxGrowth, maxGrowthMonth, maxDrawdown, drawdownPeakMonth, drawdownTroughMonth };
  }
  function convertCurrency(value, from, to, uahPerUsd) {
    if (from === to) return value;
    return from === "uah" ? value / uahPerUsd : value * uahPerUsd;
  }

  function formatMoney(value, currency, digits) {
    if (!Number.isFinite(value)) return "—";
    const options = { maximumFractionDigits: digits == null ? 0 : digits, minimumFractionDigits: 0 };
    return new Intl.NumberFormat("ru-RU", options).format(value) + (currency === "uah" ? " ₴" : " $");
  }
  function formatDate(day, options) {
    return new Intl.DateTimeFormat("ru-RU", options || { day: "numeric", month: "long", year: "numeric" })
      .format(new Date(day + "T12:00:00"));
  }
  function formatAxis(value, currency) {
    const suffix = currency === "uah" ? " ₴" : " $";
    return new Intl.NumberFormat("ru-RU", { notation: "compact", maximumFractionDigits: 1 }).format(value) + suffix;
  }
  function paymentLabel(count) {
    if (contributionMode === "once") return count ? "один разовый взнос" : "взносов нет";
    const mod100 = count % 100;
    const mod10 = count % 10;
    const word = mod100 >= 11 && mod100 <= 14 ? "взносов" : mod10 === 1 ? "взнос" : mod10 >= 2 && mod10 <= 4 ? "взноса" : "взносов";
    return `${count} ежемесячных ${word}`;
  }

  function setSlider(index, next) {
    const otherTotal = allocation.reduce((sum, value, i) => sum + (i === index ? 0 : value), 0);
    allocation[index] = Math.min(next, 100 - otherTotal);
    syncSliders();
    render();
  }

  function syncSliders() {
    const investedPercent = allocation.reduce((sum, value) => sum + value, 0);
    assets.forEach((asset, i) => {
      const slider = $(asset.slider);
      slider.value = allocation[i];
      slider.style.setProperty("--range-progress", allocation[i] + "%");
      slider.style.setProperty("--range-color", asset.color);
      $(asset.output).value = allocation[i] + "%";
      $(asset.output).textContent = allocation[i] + "%";
      $(asset.bar).style.width = allocation[i] + "%";
    });
    $("bar-cash").style.width = Math.max(0, 100 - investedPercent) + "%";
    $("allocation-total").textContent = investedPercent + "% инвестировано";
  }

  function syncRebalanceControls() {
    const intervals = [3, 6, 9, 12];
    const thresholds = [1, 2, 3, 4, 5];
    const intervalInput = $("rebalance-interval");
    const thresholdInput = $("rebalance-threshold");
    intervalInput.disabled = !periodicRebalanceInput.checked;
    thresholdInput.disabled = !driftRebalanceInput.checked;
    intervalInput.style.setProperty("--range-progress", `${Number(intervalInput.value) / Number(intervalInput.max) * 100}%`);
    thresholdInput.style.setProperty("--range-progress", `${Number(thresholdInput.value) / Number(thresholdInput.max) * 100}%`);
    $("rebalance-interval-value").textContent = `${intervals[Number(intervalInput.value)]} мес.`;
    $("rebalance-threshold-value").textContent = `${thresholds[Number(thresholdInput.value)]} п.п.`;
  }

  function getModel() {
    const currency = currencyInput.value;
    const amount = Math.max(0, Number(amountInput.value) || 0);
    const rebalanceSettings = {
      periodic: periodicRebalanceInput.checked,
      interval: [3, 6, 9, 12][Number($("rebalance-interval").value)],
      byDrift: driftRebalanceInput.checked,
      threshold: [1, 2, 3, 4, 5][Number($("rebalance-threshold").value)] / 100
    };
    const endLimits = [...marketAssets.map((asset) => data.prices[asset.key].at(-1)[0]), data.fx.at(-1)[0]].sort();
    const latest = endLimits[0];
    const requestedEnd = endInput.value || latest;
    const end = requestedEnd > latest ? latest : requestedEnd;
    const endMonth = monthOf(end);
    const requestedStart = startInput.value || "2022-01";
    const startMonth = requestedStart > endMonth ? endMonth : requestedStart;
    const priceRows = Object.fromEntries(marketAssets.map((asset) => [asset.key, parseSeries(data.prices[asset.key])]));
    const fxRows = parseSeries(data.fx);
    const cpiRows = parseSeries(data.cpi[currency]);
    const startCpi = cpiOn(cpiRows, startMonth);
    const holdings = Object.fromEntries(marketAssets.map((asset) => [asset.key, 0]));
    const fixedLots = Object.fromEntries(fixedIncomeAssets.map((asset) => [asset.key, []]));
    const points = [];
    let cumulativeDeposits = 0;
    let cumulativeRealDeposits = 0;
    let cumulativeCash = 0;
    let payments = 0;

    eachMonth(startMonth, endMonth).forEach((month, monthIndex) => {
      let monthContribution = 0;
      let realMonthContribution = null;
      const fx = previousValue(fxRows, month + "-01") || nextValue(fxRows, month + "-01");
      const shouldInvest = contributionMode === "monthly" || month === startMonth;
      if (shouldInvest && amount > 0 && fx) {
        monthContribution = amount;
        const depositUsd = currency === "uah" ? amount / fx.value : amount;
        let unfilledMarketPercent = 0;
        marketAssets.forEach((asset, i) => {
          if (!allocation[i]) return;
          const price = nextValue(priceRows[asset.key], month + "-01");
          if (price && price.day <= end) holdings[asset.key] += depositUsd * allocation[i] / 100 / price.value;
          else unfilledMarketPercent += allocation[i];
        });
        fixedIncomeAssets.forEach((asset, i) => {
          const share = amount * allocation[marketAssets.length + i] / 100;
          const principal = convertCurrency(share, currency, asset.denomination, fx.value);
          if (principal) fixedLots[asset.key].push({ day: month + "-01", principal });
        });
        const allocatedPercent = allocation.reduce((sum, value) => sum + value, 0);
        cumulativeCash += amount * (100 - allocatedPercent + unfilledMarketPercent) / 100;
        cumulativeDeposits += amount;
        payments++;
        const depositCpi = cpiOn(cpiRows, month);
        if (startCpi && depositCpi) {
          realMonthContribution = amount * startCpi / depositCpi;
          cumulativeRealDeposits += realMonthContribution;
        }
      }

      const snapshotDay = month === endMonth ? end : monthEnd(month);
      const monthPrices = Object.fromEntries(marketAssets.map((asset) => [asset.key, previousValue(priceRows[asset.key], snapshotDay)]));
      const rate = previousValue(fxRows, snapshotDay) || nextValue(fxRows, snapshotDay);
      if (!rate || marketAssets.some((asset) => !monthPrices[asset.key])) return;
      const marketUsd = marketAssets.reduce((sum, asset) => sum + holdings[asset.key] * monthPrices[asset.key].value, 0);
      const nominalValues = Object.fromEntries(marketAssets.map((asset) => [asset.key,
        holdings[asset.key] * monthPrices[asset.key].value * (currency === "uah" ? rate.value : 1)]));
      fixedIncomeAssets.forEach((asset) => {
        const instrumentValue = fixedIncomeValueAt(fixedLots[asset.key], asset, snapshotDay);
        nominalValues[asset.key] = convertCurrency(instrumentValue, asset.denomination, currency, rate.value);
      });
      nominalValues.cash = cumulativeCash;
      const nominalPortfolio = marketUsd * (currency === "uah" ? rate.value : 1)
        + fixedIncomeAssets.reduce((sum, asset) => sum + nominalValues[asset.key], 0)
        + nominalValues.cash;
      if ((rebalanceSettings.periodic || rebalanceSettings.byDrift) && nominalPortfolio > 0) {
        const targetWeights = [...allocation, Math.max(0, 100 - allocation.reduce((sum, value) => sum + value, 0))];
        const currentValues = [...assets.map((asset) => nominalValues[asset.key]), nominalValues.cash];
        const periodicDue = rebalanceSettings.periodic
          && (monthIndex + 1) % rebalanceSettings.interval === 0;
        const driftDue = rebalanceSettings.byDrift && currentValues.some((value, index) =>
          Math.abs(value / nominalPortfolio - targetWeights[index] / 100) > rebalanceSettings.threshold);
        if (periodicDue || driftDue) {
          marketAssets.forEach((asset, index) => {
            const targetValue = nominalPortfolio * allocation[index] / 100;
            const targetUsd = currency === "uah" ? targetValue / rate.value : targetValue;
            holdings[asset.key] = targetUsd / monthPrices[asset.key].value;
          });
          fixedIncomeAssets.forEach((asset, index) => {
            const targetValue = nominalPortfolio * allocation[marketAssets.length + index] / 100;
            const principal = convertCurrency(targetValue, currency, asset.denomination, rate.value);
            fixedLots[asset.key] = principal ? [{ day: snapshotDay, principal }] : [];
          });
          cumulativeCash = nominalPortfolio * targetWeights.at(-1) / 100;
        }
      }
      const snapshotCpi = cpiOn(cpiRows, monthOf(snapshotDay));
      const realFactor = startCpi && snapshotCpi ? startCpi / snapshotCpi : null;
      points.push({
        month,
        day: snapshotDay,
        nominalValue: nominalPortfolio,
        nominalInvested: cumulativeDeposits,
        nominalContribution: monthContribution,
        realValue: realFactor == null ? null : nominalPortfolio * realFactor,
        realInvested: startCpi && snapshotCpi ? cumulativeRealDeposits : null,
        realContribution: realMonthContribution == null || !snapshotCpi ? null : realMonthContribution
      });
    });

    const prices = Object.fromEntries(marketAssets.map((asset) => [asset.key, previousValue(priceRows[asset.key], end)]));
    const finalRate = previousValue(fxRows, end) || nextValue(fxRows, end);
    const values = Object.fromEntries(marketAssets.map((asset) => [asset.key,
      prices[asset.key] ? holdings[asset.key] * prices[asset.key].value * (currency === "uah" && finalRate ? finalRate.value : 1) : 0]));
    fixedIncomeAssets.forEach((asset) => {
      const instrumentValue = fixedIncomeValueAt(fixedLots[asset.key], asset, end);
      values[asset.key] = finalRate
        ? convertCurrency(instrumentValue, asset.denomination, currency, finalRate.value)
        : instrumentValue;
    });
    values.cash = cumulativeCash;
    const portfolio = Object.values(values).reduce((sum, value) => sum + value, 0);
    const endCpi = cpiOn(cpiRows, endMonth);
    const realFactor = startCpi && endCpi ? startCpi / endCpi : null;
    const realPortfolio = realFactor == null ? null : portfolio * realFactor;
    const realInvested = startCpi && endCpi ? cumulativeRealDeposits : null;
    const inflationEnabled = inflationInput.checked;
    const displayValues = Object.fromEntries([...assets, { key: "cash" }].map((asset) => [asset.key,
      inflationEnabled && realFactor != null ? values[asset.key] * realFactor : values[asset.key]]));
    const displayPortfolio = inflationEnabled && realPortfolio != null ? realPortfolio : portfolio;
    const displayInvested = inflationEnabled && realInvested != null ? realInvested : cumulativeDeposits;
    const chartPoints = points.map((point) => ({
      ...point,
      value: inflationEnabled && point.realValue != null ? point.realValue : point.nominalValue,
      invested: inflationEnabled && point.realInvested != null ? point.realInvested : point.nominalInvested,
      contribution: inflationEnabled && point.realContribution != null ? point.realContribution : point.nominalContribution
    }));
    const extremes = portfolioExtremes(chartPoints);

    return { currency, amount, contributionMode, inflationEnabled, startMonth, end, endMonth, payments,
      invested: cumulativeDeposits, portfolio, realInvested, realPortfolio, displayInvested, displayPortfolio,
      displayValues, chartPoints, extremes, cpiRows, startCpi, endCpi };
  }

  function renderBreakdown(model) {
    $("breakdown-currency").textContent = model.currency === "uah" ? "UAH" : "USD";
    const cards = assets.map((asset, i) => ({ asset, index: i }))
      .filter(({ asset }) => model.displayValues[asset.key] > 0)
      .map(({ asset, index: i }) => {
      const value = model.displayValues[asset.key];
      const weight = model.displayPortfolio ? value / model.displayPortfolio * 100 : 0;
      return `<article class="asset-result" style="--asset-color:${asset.color}">
        <div class="asset-result-head"><b>${asset.title}</b><span>${allocation[i]}% взноса</span></div>
        <strong>${formatMoney(value, model.currency)}</strong>
        <small>${weight.toLocaleString("ru-RU", { maximumFractionDigits: 1 })}% портфеля</small>
      </article>`;
    });
    const cashValue = model.displayValues.cash;
    if (cashValue > 0) {
      const value = cashValue;
      const weight = model.displayPortfolio ? value / model.displayPortfolio * 100 : 0;
      cards.push(`<article class="asset-result" style="--asset-color:#d9e0e3">
        <div class="asset-result-head"><b>Кэш без доходности</b><span>${weight.toLocaleString("ru-RU", { maximumFractionDigits: 1 })}% портфеля</span></div>
        <strong>${formatMoney(value, model.currency)}</strong>
        <small>не распределено в целевые активы</small>
      </article>`);
    }
    $("asset-breakdown").innerHTML = cards.length ? cards.join("") : '<p class="empty-state">В портфеле пока нет активов.</p>';
  }

  function drawChart(points, currency, activeIndex = null) {
    const context = chart.getContext("2d");
    const rect = chart.getBoundingClientRect();
    const ratio = window.devicePixelRatio || 1;
    chart.width = Math.max(1, Math.round(rect.width * ratio));
    chart.height = Math.max(1, Math.round(rect.height * ratio));
    context.scale(ratio, ratio);
    const width = rect.width;
    const height = rect.height;
    context.clearRect(0, 0, width, height);
    if (!points.length) { chartGeometry = null; return; }

    const max = Math.max(1, ...points.flatMap((point) => [point.value, point.invested])) * 1.08;
    context.font = "9px Segoe UI, Arial, sans-serif";
    const yTicks = [max, max / 2, 0];
    const axisWidth = Math.max(...yTicks.map((value) => context.measureText(formatAxis(value, currency)).width));
    const pad = { top: 22, right: 7, bottom: 23, left: Math.max(60, Math.ceil(axisWidth + 14)) };
    const plotWidth = Math.max(1, width - pad.left - pad.right);
    const plotHeight = height - pad.top - pad.bottom;
    const x = (i) => pad.left + (points.length < 2 ? plotWidth / 2 : i * plotWidth / (points.length - 1));
    const y = (value) => pad.top + plotHeight - value / max * plotHeight;

    const yearGroups = [];
    points.forEach((point, index) => {
      const year = point.month.slice(0, 4);
      const group = yearGroups[yearGroups.length - 1];
      if (group && group.year === year) group.end = index;
      else yearGroups.push({ year, start: index, end: index });
    });
    yearGroups.forEach((group, i) => {
      const left = group.start === 0 ? pad.left : (x(group.start - 1) + x(group.start)) / 2;
      const right = group.end === points.length - 1 ? width - pad.right : (x(group.end) + x(group.end + 1)) / 2;
      context.fillStyle = i % 2 ? "#fbfcfc" : "#f6f9f8";
      context.fillRect(left, pad.top, right - left, plotHeight);
      context.fillStyle = "#8e9ba1";
      context.font = "600 9px Segoe UI, Arial, sans-serif";
      context.textAlign = "center";
      context.fillText(group.year, (left + right) / 2, 13);
      if (i) {
        context.beginPath(); context.moveTo(left, pad.top); context.lineTo(left, pad.top + plotHeight);
        context.strokeStyle = "#dce4e4"; context.lineWidth = 1; context.stroke();
      }
    });

    context.textAlign = "right";
    [max, max / 2, 0].forEach((value, index) => {
      const gy = pad.top + index * plotHeight / 2;
      context.beginPath(); context.moveTo(pad.left, gy); context.lineTo(width - pad.right, gy);
      context.strokeStyle = "#e6eceb"; context.lineWidth = 1; context.stroke();
      context.fillStyle = "#95a1a6";
      context.fillText(formatAxis(value, currency), pad.left - 6, gy + (index === 0 ? 3 : index === 2 ? -2 : 3));
    });

    const drawLine = (field, color, lineWidth) => {
      context.beginPath();
      points.forEach((point, i) => i ? context.lineTo(x(i), y(point[field])) : context.moveTo(x(i), y(point[field])));
      context.strokeStyle = color; context.lineWidth = lineWidth; context.lineJoin = "round"; context.lineCap = "round"; context.stroke();
    };
    context.beginPath();
    points.forEach((point, i) => i ? context.lineTo(x(i), y(point.value)) : context.moveTo(x(i), y(point.value)));
    context.lineTo(x(points.length - 1), pad.top + plotHeight);
    context.lineTo(x(0), pad.top + plotHeight);
    context.closePath();
    const gradient = context.createLinearGradient(0, pad.top, 0, pad.top + plotHeight);
    gradient.addColorStop(0, "rgba(41, 167, 124, .15)"); gradient.addColorStop(1, "rgba(41, 167, 124, 0)");
    context.fillStyle = gradient; context.fill();
    drawLine("invested", "#b7c3c9", 1.5);
    drawLine("value", "#29a77c", 2.2);

    if (activeIndex != null && points[activeIndex]) {
      const selectedPoint = points[activeIndex];
      const pointX = x(activeIndex);
      context.beginPath(); context.moveTo(pointX, pad.top); context.lineTo(pointX, pad.top + plotHeight);
      context.strokeStyle = "#75878e"; context.lineWidth = 1; context.setLineDash([3, 3]); context.stroke(); context.setLineDash([]);
      [[selectedPoint.invested, "#9eabb1"], [selectedPoint.value, "#29a77c"]].forEach(([value, color]) => {
        context.beginPath(); context.arc(pointX, y(value), 4, 0, Math.PI * 2);
        context.fillStyle = "#fff"; context.fill(); context.strokeStyle = color; context.lineWidth = 2; context.stroke();
      });
    }
    chartGeometry = { points, x, pad, plotWidth, width };
    return chartGeometry;
  }

  function chartIndexAt(clientX) {
    if (!chartGeometry || !chartGeometry.points.length) return null;
    const rect = chart.getBoundingClientRect();
    const localX = clientX - rect.left;
    const { pad, plotWidth, points } = chartGeometry;
    if (localX < pad.left || localX > pad.left + plotWidth) return null;
    const progress = plotWidth ? (localX - pad.left) / plotWidth : 0;
    return Math.max(0, Math.min(points.length - 1, Math.round(progress * (points.length - 1))));
  }

  function showChartPoint(index, pinned = false) {
    if (!lastModel || !lastModel.chartPoints[index]) return;
    selectedChartIndex = index;
    chartSelectionPinned = pinned;
    const point = lastModel.chartPoints[index];
    drawChart(lastModel.chartPoints, lastModel.currency, index);
    const tooltip = $("chart-tooltip");
    const portfolioReturn = point.invested ? point.value / point.invested - 1 : 0;
    $("chart-tooltip-date").textContent = formatDate(point.month + "-15", { month: "long", year: "numeric" });
    $("chart-tooltip-value").textContent = formatMoney(point.value, lastModel.currency);
    $("chart-tooltip-invested").textContent = formatMoney(point.invested, lastModel.currency);
    $("chart-tooltip-return").textContent = `${portfolioReturn >= 0 ? "+" : ""}${(portfolioReturn * 100).toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%`;
    const tipWidth = tooltip.offsetWidth || 190;
    const localX = chartGeometry.x(index);
    tooltip.style.left = `${Math.max(4, Math.min(chartGeometry.width - tipWidth - 4, localX - tipWidth / 2))}px`;
    tooltip.hidden = false;
    chart.setAttribute("aria-label", `График портфеля. ${formatDate(point.month + "-15", { month: "long", year: "numeric" })}: доходность ${(portfolioReturn * 100).toLocaleString("ru-RU", { maximumFractionDigits: 1 })} процентов`);
  }

  function clearChartPoint() {
    if (selectedChartIndex == null && !chartSelectionPinned) return;
    selectedChartIndex = null;
    chartSelectionPinned = false;
    $("chart-tooltip").hidden = true;
    chart.setAttribute("aria-label", "График стоимости портфеля и суммы взносов. Наведите курсор или выберите месяц стрелками");
    if (lastModel) drawChart(lastModel.chartPoints, lastModel.currency);
  }

  function render() {
    if (!data) return;
    const model = getModel();
    lastModel = model;
    const profit = model.displayPortfolio - model.displayInvested;
    const investmentReturn = model.displayInvested ? model.displayPortfolio / model.displayInvested - 1 : 0;
    const cpiChange = model.startCpi && model.endCpi ? (model.endCpi / model.startCpi - 1) * 100 : null;
    $("valuation-label").textContent = model.inflationEnabled ? "КАПИТАЛ В ЦЕНАХ МЕСЯЦА СТАРТА" : "НОМИНАЛЬНАЯ СТОИМОСТЬ ПОРТФЕЛЯ";
    $("portfolio-value").textContent = formatMoney(model.displayPortfolio, model.currency);
    $("invested-label").textContent = model.inflationEnabled ? "Взносы в ценах месяца старта" : "Всего пополнено";
    $("invested-value").textContent = formatMoney(model.displayInvested, model.currency);
    $("payment-count").textContent = paymentLabel(model.payments);
    $("nominal-profit").textContent = (profit > 0 ? "+" : "") + formatMoney(profit, model.currency);
    $("nominal-profit").style.color = profit < 0 ? "#ca674c" : "#33454f";
    $("return-label").textContent = "Накопленная инфляция";
    $("inflation-value").textContent = cpiChange == null ? "нет CPI" : `${cpiChange.toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%`;
    $("real-return").textContent = model.inflationEnabled ? "учтена в главном результате" : "для выбранной валюты за период";
    const growth = model.extremes.maxGrowth;
    $("max-growth").textContent = growth == null ? "—" : `${growth >= 0 ? "+" : ""}${(growth * 100).toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%`;
    $("max-growth-date").textContent = model.extremes.maxGrowthMonth
      ? `к взносам · ${formatDate(model.extremes.maxGrowthMonth + "-15", { month: "short", year: "numeric" })}`
      : "нет взносов";
    const drawdown = model.extremes.maxDrawdown;
    $("max-drawdown").textContent = `${(drawdown * 100).toLocaleString("ru-RU", { maximumFractionDigits: 1 })}%`;
    $("max-drawdown-date").textContent = model.extremes.drawdownPeakMonth
      ? `${formatDate(model.extremes.drawdownPeakMonth + "-15", { month: "short", year: "numeric" })} — ${formatDate(model.extremes.drawdownTroughMonth + "-15", { month: "short", year: "numeric" })}`
      : "нет данных";
    const pill = $("nominal-return");
    pill.textContent = `${investmentReturn >= 0 ? "+" : ""}${(investmentReturn * 100).toLocaleString("ru-RU", { maximumFractionDigits: 1 })}% к взносам`;
    pill.classList.toggle("negative", investmentReturn < 0);
    $("as-of-date").textContent = formatDate(model.end);
    $("period-label").textContent = `${formatDate(model.startMonth + "-01", { month: "short", year: "numeric" })} — ${formatDate(model.end, { month: "short", year: "numeric" })}`;
    $("portfolio-legend").textContent = model.inflationEnabled ? "Капитал в ценах старта" : "Стоимость портфеля";
    $("invested-legend").textContent = model.inflationEnabled ? "Взносы в ценах старта" : "Внесено";

    const cpiNotes = [];
    if (model.inflationEnabled) {
      const latestCpi = model.cpiRows.at(-1)?.day;
      if (latestCpi && model.endMonth > latestCpi) {
        cpiNotes.push(`Последний опубликованный CPI: ${latestCpi}. Для более поздних месяцев используется последнее доступное значение.`);
      }
      const gaps = missingCpiMonths(model.cpiRows, model.startMonth, model.endMonth);
      if (gaps.length) {
        cpiNotes.push(`Нет CPI за ${gaps.map((month) => formatDate(month + "-01", { month: "long", year: "numeric" })).join(", ")}; в расчёте используется последнее доступное значение.`);
      }
    }
    const note = $("cpi-gap-note");
    note.textContent = cpiNotes.join(" ");
    note.hidden = !cpiNotes.length;
    renderBreakdown(model);
    selectedChartIndex = null;
    chartSelectionPinned = false;
    $("chart-tooltip").hidden = true;
    drawChart(model.chartPoints, model.currency);
  }

  function renderSources() {
    const source = data.sources;
    const links = [
      ["Котировки BTC", source.btc, "https://github.com/binance/binance-spot-api-docs/blob/master/faqs/market_data_only.md"],
      ["Золото и S&P 500", source.gold + "; " + source.sp500, "https://finance.yahoo.com/"],
      ["USD/UAH и CPI Украины", source.fx + "; " + source.uaCpi, "https://bank.gov.ua/NBU_Exchange/exchange_site"],
      ["CPI США", `${source.usCpi}; данные по ${data.cpi.usd.at(-1)?.[0] || "—"}`, "https://fred.stlouisfed.org/series/CPIAUCNS"]
    ];
    $("sources-copy").innerHTML = links.map(([label, description, url]) =>
      `<a href="${url}" target="_blank" rel="noreferrer">${label}</a> — ${description}.`).join("<br>");
    $("sources-copy").innerHTML += '<br><a href="https://www.bls.gov/cpi/additional-resources/2025-federal-government-shutdown-impact-cpi-faq.htm" target="_blank" rel="noreferrer">BLS: пробел CPI за октябрь 2025</a> — индексы за этот месяц не публиковались для большинства рядов.';
    $("sources-copy").innerHTML += '<br>Модельные ставки до налогов: ОВДП UAH — 16%, ОВДП USD — 3%, банковский депозит USD — 1,5%. Для Інжур заложен минимальный модельный ориентир 20% годовых в UAH и 10% в USD с реинвестированием; постоянная ставка не воспроизводит фактические месячные выплаты. <a href="https://www.inzhur.reit/offer/inzhur-reit" target="_blank" rel="noreferrer">Официальный Inzhur REIT</a> указывает прогнозируемую доходность от 9,5% в USD; <a href="https://mof.gov.ua/uk/borgova-politika" target="_blank" rel="noreferrer">последние аукционы Минфина</a> и <a href="https://bigenergy.com.ua/depozyty/stavky/?c=USD" target="_blank" rel="noreferrer">ориентир UIRD для USD депозитов</a> служат ориентирами для остальных ставок.';
    $("gold-source-note").textContent = source.gold.includes("futures")
      ? "Для золота используется дневной ряд фьючерса GC=F."
      : "Для золота используется дневной спотовый ряд XAU/USD.";
    $("updated-at").textContent = `Данные загружены ${new Intl.DateTimeFormat("ru-RU", { dateStyle: "medium", timeStyle: "short" }).format(new Date(data.generatedAt))} · расчёт выполняется в браузере`;
  }

  function init() {
    if (!data || !data.prices || !data.fx || !data.cpi) {
      $("data-status").textContent = "Нет data.js — запустите download_data.py";
      $("data-range").textContent = "история не загружена";
      $("sources-copy").textContent = "Запустите python download_data.py, чтобы загрузить локальные исторические данные.";
      $("portfolio-value").textContent = "Нет данных";
      return;
    }
    const starts = [...marketAssets.map((asset) => data.prices[asset.key][0][0]), data.fx[0][0]];
    const ends = [...marketAssets.map((asset) => data.prices[asset.key].at(-1)[0]), data.fx.at(-1)[0]];
    const first = starts.sort().at(-1);
    const latest = ends.sort()[0];
    startInput.min = monthOf(first); startInput.max = monthOf(latest); startInput.value = monthOf(first);
    endInput.min = first; endInput.max = latest; endInput.value = latest;
    $("data-range").textContent = formatDate(first, { month: "long", year: "numeric" });
    $("data-status").textContent = `История обновлена · ${formatDate(latest, { day: "numeric", month: "short", year: "numeric" })}`;
    renderSources();
    assets.forEach((asset, index) => $(asset.slider).addEventListener("input", (event) => setSlider(index, Number(event.target.value))));
    syncRebalanceControls();
    [periodicRebalanceInput, driftRebalanceInput]
      .forEach((input) => input.addEventListener("change", () => {
        syncRebalanceControls();
        render();
      }));
    [$("rebalance-interval"), $("rebalance-threshold")].forEach((input) => input.addEventListener("input", () => {
      syncRebalanceControls();
      render();
    }));
    chart.addEventListener("pointermove", (event) => {
      if (chartSelectionPinned || event.pointerType === "touch") return;
      const index = chartIndexAt(event.clientX);
      if (index == null) return clearChartPoint();
      if (index === selectedChartIndex) return;
      showChartPoint(index);
    });
    chart.addEventListener("pointerleave", () => { if (!chartSelectionPinned) clearChartPoint(); });
    chart.addEventListener("pointerdown", (event) => {
      if (event.pointerType !== "touch") return;
      lastTouchSelectionAt = Date.now();
    });
    chart.addEventListener("click", (event) => {
      const index = chartIndexAt(event.clientX);
      if (index == null) return;
      if (event.pointerType === "touch" || Date.now() - lastTouchSelectionAt < 700) {
        if (chartSelectionPinned && index === selectedChartIndex) clearChartPoint();
        else showChartPoint(index, true);
        return;
      }
      if (chartSelectionPinned && index === selectedChartIndex) clearChartPoint();
      else showChartPoint(index, true);
    });
    chart.addEventListener("keydown", (event) => {
      if (event.key === "Escape") { clearChartPoint(); return; }
      if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
      event.preventDefault();
      const count = lastModel?.chartPoints.length || 0;
      if (!count) return;
      const direction = event.key === "ArrowRight" ? 1 : -1;
      const nextIndex = selectedChartIndex == null
        ? direction > 0 ? 0 : count - 1
        : Math.max(0, Math.min(count - 1, selectedChartIndex + direction));
      showChartPoint(nextIndex, true);
    });
    document.querySelectorAll(".mode-toggle button").forEach((button) => button.addEventListener("click", () => {
      contributionMode = button.dataset.mode;
      document.querySelectorAll(".mode-toggle button").forEach((option) => option.classList.toggle("active", option === button));
      $("amount-label").textContent = contributionMode === "once" ? "Сумма разового взноса" : "Ежемесячный взнос";
      render();
    }));
    [amountInput, currencyInput, startInput, endInput, inflationInput].forEach((input) => input.addEventListener("input", render));
    inflationInput.addEventListener("change", render);
    window.addEventListener("resize", () => {
      if (!lastModel) return;
      if (chartSelectionPinned && selectedChartIndex != null) showChartPoint(selectedChartIndex, true);
      else drawChart(lastModel.chartPoints, lastModel.currency);
    });
    syncSliders();
    render();
  }

  init();
})();
