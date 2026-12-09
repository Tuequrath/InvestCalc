"""Download source data for the local investment calculator."""

from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from urllib.parse import urlencode
from urllib.request import Request, urlopen
import csv
import io
import json
import time
from pathlib import Path


START = date(2022, 1, 1)
TODAY = date.today()
OUT = Path(__file__).with_name("data.js")
HEADERS = {"User-Agent": "Mozilla/5.0 (compatible; InvestCalc/1.0)"}


def get_bytes(url):
    request = Request(url, headers=HEADERS)
    with urlopen(request, timeout=30) as response:
        return response.read()


def get_json(url):
    return json.loads(get_bytes(url).decode("utf-8"))


def yahoo_daily(symbol):
    start_ts = int(datetime.combine(START, datetime.min.time(), timezone.utc).timestamp())
    end_ts = int(datetime.combine(TODAY + timedelta(days=1), datetime.min.time(), timezone.utc).timestamp())
    query = urlencode({"period1": start_ts, "period2": end_ts, "interval": "1d", "events": "history"})
    url = f"https://query1.finance.yahoo.com/v8/finance/chart/{symbol}?{query}"
    result = get_json(url)["chart"]
    if result.get("error") or not result.get("result"):
        raise RuntimeError(f"Yahoo Finance did not return data for {symbol}: {result.get('error')}")
    chart = result["result"][0]
    timestamps = chart.get("timestamp", [])
    closes = chart["indicators"]["quote"][0].get("close", [])
    return [[datetime.fromtimestamp(ts, timezone.utc).date().isoformat(), close]
            for ts, close in zip(timestamps, closes) if close is not None]


def binance_btc_daily():
    rows = []
    start_ms = int(datetime.combine(START, datetime.min.time(), timezone.utc).timestamp() * 1000)
    end_ms = int(datetime.combine(TODAY + timedelta(days=1), datetime.min.time(), timezone.utc).timestamp() * 1000)
    while start_ms < end_ms:
        query = urlencode({"symbol": "BTCUSDT", "interval": "1d", "startTime": start_ms, "endTime": end_ms - 1, "limit": 1000})
        batch = get_json(f"https://data-api.binance.vision/api/v3/klines?{query}")
        if not batch:
            break
        rows.extend([[datetime.fromtimestamp(item[0] / 1000, timezone.utc).date().isoformat(), float(item[4])]
                     for item in batch])
        next_start = batch[-1][0] + 86_400_000
        if next_start <= start_ms:
            break
        start_ms = next_start
        time.sleep(0.15)
    return rows


def nbu_fx_daily():
    params = urlencode({
        "start": START.strftime("%Y%m%d"),
        "end": TODAY.strftime("%Y%m%d"),
        "valcode": "usd",
        "sort": "exchangedate",
        "order": "asc",
        "json": "",
    })
    rows = get_json(f"https://bank.gov.ua/NBU_Exchange/exchange_site?{params}")
    return [[datetime.strptime(row["exchangedate"], "%d.%m.%Y").date().isoformat(), float(row["rate"])]
            for row in rows]


def parse_ua_cpi(rows):
    monthly = {}
    for row in rows:
        name = (row.get("txt") or "").lower()
        if row.get("mcrd081") != "Total" or row.get("tzep") != "PCPM_" or "базов" in name:
            continue
        raw_date = row["dt"]
        try:
            dt = datetime.strptime(raw_date, "%d.%m.%Y").date()
        except ValueError:
            dt = datetime.strptime(raw_date, "%Y%m%d").date()
        if dt >= START and row.get("value") is not None:
            monthly[dt.strftime("%Y-%m")] = float(row["value"])
    return monthly


def ua_cpi_monthly():
    params = urlencode({"start": "20220101", "end": TODAY.strftime("%Y%m%d"), "period": "m", "json": ""})
    rows = get_json(f"https://bank.gov.ua/NBUStatService/v1/statdirectory/inflation?{params}")
    monthly = parse_ua_cpi(rows)
    if not monthly:
        months = []
        cursor = date(START.year, START.month, 1)
        while cursor <= TODAY:
            months.append(cursor)
            cursor = date(cursor.year + (cursor.month == 12), cursor.month % 12 + 1, 1)

        def fetch_month(month):
            query = urlencode({"period": "m", "date": month.strftime("%Y%m"), "json": ""})
            url = f"https://bank.gov.ua/NBUStatService/v1/statdirectory/inflation?{query}"
            return get_json(url)

        with ThreadPoolExecutor(max_workers=4) as pool:
            for batch in pool.map(fetch_month, months):
                monthly.update(parse_ua_cpi(batch))
    if not monthly:
        raise RuntimeError("NBU monthly CPI records were not found (expected total CPI, PCPM_)")
    index = 1.0
    result = []
    for month, pct in sorted(monthly.items()):
        index *= 1 + pct / 100
        result.append([month, round(index, 8)])
    return result


def us_cpi_monthly():
    url = "https://fred.stlouisfed.org/graph/fredgraph.csv?id=CPIAUCNS&cosd=2022-01-01"
    text = get_bytes(url).decode("utf-8-sig")
    rows = []
    for row in csv.DictReader(io.StringIO(text)):
        value = row.get("CPIAUCNS")
        if value and value != ".":
            rows.append([row["observation_date"][:7], float(value)])
    return rows


def fetch_all():
    btc = binance_btc_daily()
    fx = nbu_fx_daily()
    ua_cpi = ua_cpi_monthly()
    us_cpi = us_cpi_monthly()

    try:
        gold = yahoo_daily("XAUUSD=X")
        gold_label = "XAU/USD spot"
    except Exception:
        gold = yahoo_daily("GC=F")
        gold_label = "Gold futures (GC=F)"
    sp500 = yahoo_daily("%5EGSPC")

    data = {
        "generatedAt": datetime.now(timezone.utc).isoformat(timespec="seconds"),
        "sources": {
            "btc": "Binance BTC/USDT daily close (USDT treated as USD)",
            "gold": f"Yahoo Finance, {gold_label}",
            "sp500": "Yahoo Finance, S&P 500 price index (^GSPC; dividends excluded)",
            "fx": "National Bank of Ukraine official USD/UAH rate",
            "uaCpi": "National Bank of Ukraine / State Statistics Service, monthly CPI",
            "usCpi": "U.S. Bureau of Labor Statistics via FRED CPIAUCNS, monthly unadjusted CPI",
        },
        "prices": {"btc": btc, "gold": gold, "sp500": sp500},
        "fx": fx,
        "cpi": {"uah": ua_cpi, "usd": us_cpi},
    }
    for name, rows in [("BTC", btc), ("gold", gold), ("S&P 500", sp500), ("USD/UAH", fx),
                       ("Ukraine CPI", ua_cpi), ("US CPI", us_cpi)]:
        if not rows:
            raise RuntimeError(f"No data received for {name}")
    OUT.write_text("window.INVEST_DATA = " + json.dumps(data, ensure_ascii=False, separators=(",", ":")) + ";\n",
                   encoding="utf-8")
    print(f"Saved {OUT.name}: {len(btc)} BTC, {len(gold)} gold, {len(sp500)} S&P 500, "
          f"{len(fx)} FX and {len(ua_cpi)}/{len(us_cpi)} monthly CPI rows")
    print(f"Price history: {min(row[0] for row in btc)} – {max(row[0] for row in btc)}")


if __name__ == "__main__":
    fetch_all()
