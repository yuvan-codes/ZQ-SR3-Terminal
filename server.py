"""
Trading Dashboard — FastAPI Backend
Native API:  1M, 5M, 1H
Synthetic:   30M = 5M×6 | 4H = 1H×4 | 1D = 1H×24
"""
from fastapi import FastAPI, Query
from fastapi.responses import FileResponse
from fastapi.middleware.cors import CORSMiddleware
from fastapi.staticfiles import StaticFiles
import requests, time, os, warnings
import numpy as np
import pandas as pd
from datetime import datetime, timedelta
from collections import defaultdict
from typing import Optional

warnings.filterwarnings("ignore")

BASE_URL = "https://qh-api.corp.hertshtengroup.com/api"
TOKEN    = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJ0b2tlbl90eXBlIjoiYWNjZXNzIiwiZXhwIjoyMDkyNjYyNjI3LCJpYXQiOjE3NzczMDI2MjcsImp0aSI6ImI1MzBhYzdmYTI0NTRlNzU4NTMwYTdiOGRjMWE0MTYyIiwidXNlcl9pZCI6NDY3fQ.T4pjuIey9NF3FlN_DmGJDXOj1fArOvoySvSeyAsW7N4"
HDR      = {"accept":"application/json","Authorization":f"Bearer {TOKEN}"}

OUTRIGHT_ALL = ["FFJ26","FFK26","FFM26","FFN26","FFQ26","FFU26",
                "FFV26","FFX26","FFZ26","FFF27","FFG27","FFH27","FFJ27"]
OUTRIGHT_TAS = ["FFN26","FFQ26","FFV26","FFX26","FFF27"]
SPREADS      = ["FFN26-Q26","FFQ26-V26","FFX26-F27","FFG27-J27"]
SR3          = ["SRAU26"]
ALL_INST     = OUTRIGHT_ALL + SPREADS + SR3

LABELS = {
    "FFJ26":"Apr26","FFK26":"May26","FFM26":"Jun26","FFN26":"Jul26",
    "FFQ26":"Aug26","FFU26":"Sep26","FFV26":"Oct26","FFX26":"Nov26",
    "FFZ26":"Dec26","FFF27":"Jan27","FFG27":"Feb27","FFH27":"Mar27",
    "FFJ27":"Apr27","SRAU26":"SR3 Sep26",
    "FFN26-Q26":"Jul-Aug","FFQ26-V26":"Aug-Oct",
    "FFX26-F27":"Nov-Jan","FFG27-J27":"Feb-Apr",
}

# Synthetic intervals: target -> (base_interval, bars_to_merge, bars_to_fetch)
SYNTH = {
    "30M": ("5M",  6,  360),
    "4H":  ("1H",  4,  400),
    "1D":  ("1H", 24,  720),
}
# How many display bars to return for each interval
DISP = {"1M":300,"5M":300,"30M":120,"1H":200,"4H":100,"1D":60}

OFI_WIN = 30 * 60  # 30 minutes in seconds

# ─────────────────────────────────────────────────────────────────────────────
app = FastAPI()
app.add_middleware(CORSMiddleware,allow_origins=["*"],allow_methods=["*"],allow_headers=["*"])
HERE = os.path.dirname(os.path.abspath(__file__))

# Simple TTL cache
_C: dict = {}
_CT: dict = {}

def cached(key, fn, ttl=5):
    now = time.time()
    if key in _C and now - _CT.get(key, 0) < ttl:
        return _C[key]
    v = fn()
    if v is not None:
        _C[key] = v; _CT[key] = now
    return v

# ─── Candle normalization ─────────────────────────────────────────────────────
def norm(c):
    def g(*ks):
        for k in ks:
            v = c.get(k)
            if v is not None:
                try: return float(v)
                except: pass
        return None
    t  = g("time","timestamp","open_time")
    o  = g("open","Open","o")
    h  = g("high","High","h")
    l  = g("low","Low","l")
    cl = g("close","Close","c")
    v  = g("volume","Volume","v") or 1.0
    if None in (t, o, h, l, cl): return None
    return {"time":int(t),"open":o,"high":h,"low":l,"close":cl,"volume":v}

def aggregate(bars, n):
    """Merge every n consecutive bars into one OHLCV bar."""
    out = []
    for i in range(0, len(bars) - n + 1, n):
        ch = bars[i:i+n]
        out.append({
            "time":   ch[0]["time"],
            "open":   ch[0]["open"],
            "high":   max(c["high"]   for c in ch),
            "low":    min(c["low"]    for c in ch),
            "close":  ch[-1]["close"],
            "volume": sum(c["volume"] for c in ch),
        })
    return out

# ─── OHLC fetch ───────────────────────────────────────────────────────────────
def fetch_native(instruments, interval, count):
    url = (f"{BASE_URL}/v2/ohlc/?instruments={','.join(instruments)}"
           f"&interval={interval}&count={count}&end={int(time.time())}")
    try:
        r    = requests.get(url, headers=HDR, verify=False, timeout=15)
        data = r.json()
        bkts: dict = defaultdict(list)
        for e in data:
            p = e.get("product")
            if p in instruments:
                nc = norm(e)
                if nc: bkts[p].append(nc)
        out = {}
        for p, bars in bkts.items():
            bars.sort(key=lambda x: x["time"])
            seen = {}
            for b in bars: seen[b["time"]] = b
            out[p] = list(seen.values())
        return out
    except Exception as e:
        print(f"fetch_native({interval}) error:", e); return {}

def fetch_ohlc(instruments, interval):
    iv   = interval.upper()
    want = DISP.get(iv, 200)
    if iv in SYNTH:
        base, merge, fetch_n = SYNTH[iv]
        raw = fetch_native(instruments, base, fetch_n)
        out = {}
        for p, bars in raw.items():
            agg = aggregate(bars, merge)
            out[p] = agg[-want:] if agg else []
        return out
    return {p: bars[-want:] for p, bars in fetch_native(instruments, iv, want + 20).items()}

# ─── TAS fetch ────────────────────────────────────────────────────────────────
def fetch_tas(products):
    today = datetime.now().strftime("%Y-%m-%d")
    url   = (f"{BASE_URL}/tas/?products={','.join(products)}"
             f"&dates={','.join([today]*len(products))}")
    try:
        r    = requests.get(url, headers=HDR, verify=False, timeout=18)
        data = r.json()
        out  = {}
        for k, v in data.items():
            prod = k.split("_")[0]
            if prod not in products: continue
            df = pd.DataFrame(v["DATA"], columns=v["columns"])
            for col in ["Trade.Price","Trade.Volume","Trade.Type",
                        "Best.Bid","Best.Ask","Bid.Size","Ask.Size","Timestamp"]:
                if col in df.columns:
                    df[col] = pd.to_numeric(df[col], errors="coerce")
            df = df.dropna(subset=["Trade.Price","Trade.Volume"])
            out[prod] = df.to_dict(orient="records")
        return out
    except Exception as e:
        print("fetch_tas error:", e); return {}

# ─── Indicator math ───────────────────────────────────────────────────────────
def ema(prices, p):
    a = np.array(prices, dtype=float); al = 2/(p+1)
    o = np.full(len(a), np.nan)
    if len(a) < p: return o
    o[p-1] = float(np.nanmean(a[:p]))
    for i in range(p, len(a)):
        if not np.isnan(o[i-1]): o[i] = a[i]*al + o[i-1]*(1-al)
    return o

def calc_atr(H, L, C, p=14):
    h,l,c = np.array(H),np.array(L),np.array(C)
    if len(c) < 2: return np.full(len(c), np.nan)
    tr = np.maximum(h[1:]-l[1:], np.maximum(np.abs(h[1:]-c[:-1]), np.abs(l[1:]-c[:-1])))
    o  = np.full(len(tr), np.nan)
    if len(tr) >= p:
        o[p-1] = float(np.mean(tr[:p]))
        for i in range(p, len(tr)): o[i] = (o[i-1]*(p-1)+tr[i])/p
    return np.concatenate([[np.nan], o])

def calc_dch(H, L, p=20):
    h,l = np.array(H),np.array(L)
    U = np.full(len(h), np.nan); D = np.full(len(l), np.nan)
    for i in range(p-1, len(h)):
        U[i] = float(np.max(h[i-p+1:i+1]))
        D[i] = float(np.min(l[i-p+1:i+1]))
    return U, D

def calc_vwap(candles):
    cv=0.; ctv=0.; r=[]
    for c in candles:
        tp=(c["high"]+c["low"]+c["close"])/3.; v=c.get("volume",1) or 1
        cv+=v; ctv+=tp*v; r.append(ctv/cv)
    return np.array(r)

def calc_rsi(C, p=14):
    c = np.array(C, dtype=float)
    if len(c) < p+1: return np.full(len(c), np.nan)
    d=np.diff(c); g=np.where(d>0,d,0.); l=np.where(d<0,-d,0.)
    o = np.full(len(c), np.nan)
    if len(g) < p: return o
    ag=float(np.mean(g[:p])); al=float(np.mean(l[:p]))
    for i in range(p, len(d)):
        ag=(ag*(p-1)+g[i])/p; al=(al*(p-1)+l[i])/p
        rs=ag/al if al!=0 else np.inf
        o[i+1] = 100 - 100/(1+rs)
    return o

def calc_boll(C, p=20, s=2.0):
    c=np.array(C,dtype=float)
    M=np.full(len(c),np.nan); U=np.full(len(c),np.nan); D=np.full(len(c),np.nan)
    for i in range(p-1,len(c)):
        sl=c[i-p+1:i+1]; m=float(np.mean(sl)); sd=float(np.std(sl))
        M[i]=m; U[i]=m+s*sd; D[i]=m-s*sd
    return M, U, D

def calc_indicators(candles):
    if not candles or len(candles) < 25: return {}
    O=[c["open"]  for c in candles]; H=[c["high"]  for c in candles]
    L=[c["low"]   for c in candles]; C=[c["close"] for c in candles]
    T=[c["time"]  for c in candles]; n=len(C)

    e9=ema(C,9); e20=ema(C,20); e50=ema(C,50)
    mac=e9-e20; ms=ema(np.where(np.isnan(mac),0,mac),5); mh=mac-ms
    AT=calc_atr(H,L,C,14)
    DU,DD=calc_dch(H,L,20)
    VW=calc_vwap(candles)
    RS=calc_rsi(C,14)
    BM,BU,BD=calc_boll(C,20,2.0)

    def s(a): return [round(float(v),6) if v is not None and not np.isnan(v) else None for v in a]

    # Signal detection with reasons
    sigs = []
    for i in range(1, n):
        t=T[i]; p=C[i]
        nan9=np.isnan(e9[i]) or np.isnan(e9[i-1])
        nan20=np.isnan(e20[i]) or np.isnan(e20[i-1])
        if not (nan9 or nan20):
            if e9[i]>e20[i] and e9[i-1]<=e20[i-1]:
                sigs.append({"time":t,"price":round(p,6),"type":"BUY",
                    "label":"EMA9×20 Bullish Cross",
                    "reason":"EMA9 crossed above EMA20 — momentum shifting upward",
                    "strength":"medium"})
            elif e9[i]<e20[i] and e9[i-1]>=e20[i-1]:
                sigs.append({"time":t,"price":round(p,6),"type":"SELL",
                    "label":"EMA9×20 Bearish Cross",
                    "reason":"EMA9 crossed below EMA20 — momentum shifting downward",
                    "strength":"medium"})

        nan_mac=any(np.isnan(x) for x in [mac[i],ms[i],mac[i-1],ms[i-1]])
        if not nan_mac:
            if mac[i]>ms[i] and mac[i-1]<=ms[i-1]:
                sigs.append({"time":t,"price":round(p,6),"type":"BUY",
                    "label":"MACD Bullish Cross",
                    "reason":"MACD line crossed above signal line — bullish momentum building",
                    "strength":"weak"})
            elif mac[i]<ms[i] and mac[i-1]>=ms[i-1]:
                sigs.append({"time":t,"price":round(p,6),"type":"SELL",
                    "label":"MACD Bearish Cross",
                    "reason":"MACD line crossed below signal line — bearish momentum building",
                    "strength":"weak"})

        nan_rsi=np.isnan(RS[i]) or np.isnan(RS[i-1])
        if not nan_rsi:
            if RS[i-1]<30 and RS[i]>=30:
                sigs.append({"time":t,"price":round(p,6),"type":"BUY",
                    "label":"RSI Oversold Recovery",
                    "reason":f"RSI recovered above 30 from oversold ({RS[i]:.1f}) — potential reversal up",
                    "strength":"weak"})
            elif RS[i-1]>70 and RS[i]<=70:
                sigs.append({"time":t,"price":round(p,6),"type":"SELL",
                    "label":"RSI Overbought Reversal",
                    "reason":f"RSI dropped below 70 from overbought ({RS[i]:.1f}) — potential reversal down",
                    "strength":"weak"})

        if not np.isnan(DU[i]):
            if C[i]>=DU[i] and C[i-1]<DU[i]:
                sigs.append({"time":t,"price":round(p,6),"type":"BUY",
                    "label":"Donchian Upper Breakout",
                    "reason":f"Price broke above 20-bar high ({DU[i]:.4f}) — momentum breakout",
                    "strength":"strong"})
        if not np.isnan(DD[i]):
            if C[i]<=DD[i] and C[i-1]>DD[i]:
                sigs.append({"time":t,"price":round(p,6),"type":"SELL",
                    "label":"Donchian Lower Breakdown",
                    "reason":f"Price broke below 20-bar low ({DD[i]:.4f}) — momentum breakdown",
                    "strength":"strong"})

        if not np.isnan(BU[i]) and not np.isnan(BD[i]):
            if C[i]>BU[i] and C[i-1]<=BU[i] and (not nan9) and e9[i]>e20[i]:
                sigs.append({"time":t,"price":round(p,6),"type":"BUY",
                    "label":"BB Upper + EMA Confirm",
                    "reason":"Price broke above upper Bollinger Band with EMA9 > EMA20 confirmation",
                    "strength":"strong"})
            elif C[i]<BD[i] and C[i-1]>=BD[i] and (not nan9) and e9[i]<e20[i]:
                sigs.append({"time":t,"price":round(p,6),"type":"SELL",
                    "label":"BB Lower + EMA Confirm",
                    "reason":"Price broke below lower Bollinger Band with EMA9 < EMA20 confirmation",
                    "strength":"strong"})

    # Dedup: per bar keep strongest
    rank={"strong":3,"medium":2,"weak":1}; seen={}
    for sg in sigs:
        tt=sg["time"]
        if tt not in seen or rank[sg["strength"]]>rank[seen[tt]["strength"]]:
            seen[tt]=sg

    return {
        "times":T, "opens":s(O), "highs":s(H), "lows":s(L), "closes":s(C),
        "ema9":s(e9), "ema20":s(e20), "ema50":s(e50),
        "macd":s(mac), "macd_sig":s(ms), "macd_hist":s(mh),
        "atr":s(AT), "dch_upper":s(DU), "dch_lower":s(DD),
        "vwap":s(VW), "rsi":s(RS),
        "bb_upper":s(BU), "bb_mid":s(BM), "bb_lower":s(BD),
        "signals": sorted(seen.values(), key=lambda x: x["time"]),
    }

# ─── Flow / OFI ───────────────────────────────────────────────────────────────
def calc_flow(tas_records, ohlc_candles):
    if not tas_records: return {}
    df = pd.DataFrame(tas_records)
    for col in ["Trade.Price","Trade.Volume","Trade.Type","Best.Bid","Best.Ask",
                "Bid.Size","Ask.Size","Timestamp"]:
        if col in df.columns: df[col] = pd.to_numeric(df[col], errors="coerce")
    df = df.dropna(subset=["Trade.Price","Trade.Volume"])
    if len(df) < 5: return {}

    now_ts = time.time()
    df["dv"]        = df["Trade.Price"] * df["Trade.Volume"]
    df["delta"]     = np.where(df["Trade.Type"]==1, df["Trade.Volume"], -df["Trade.Volume"])
    df["cum_delta"] = df["delta"].cumsum()

    vw = float(df["dv"].sum() / df["Trade.Volume"].sum())
    lp = float(df["Trade.Price"].iloc[-1])
    cd = float(df["cum_delta"].iloc[-1])

    # 30-min window
    rec = df[df["Timestamp"] >= now_ts - OFI_WIN] if "Timestamp" in df.columns else df
    if len(rec) < 5: rec = df.tail(400)

    bv=float(rec[rec["Trade.Type"]==1]["Trade.Volume"].sum())
    sv=float(rec[rec["Trade.Type"]==-1]["Trade.Volume"].sum())
    tv=bv+sv; ofi=(bv-sv)/tv if tv>0 else 0.

    r20=rec.tail(20); ds=0.
    if len(r20)>=5:
        x=np.arange(len(r20)); cd2=r20["delta"].cumsum().values
        ds=float(np.polyfit(x,cd2,1)[0])

    pc=float(rec["Trade.Price"].iloc[-1]-rec["Trade.Price"].iloc[0])
    div=0
    if abs(pc)>0.001 and abs(ds)>0:
        div = -1 if np.sign(pc)!=np.sign(ds) else 1

    p95 = float(df["Trade.Volume"].quantile(0.95))
    blk = rec[rec["Trade.Volume"]>=p95]
    bb2 = float(blk[blk["Trade.Type"]==1]["Trade.Volume"].sum())
    bs2 = float(blk[blk["Trade.Type"]==-1]["Trade.Volume"].sum())
    bt  = bb2+bs2; bdr=(bb2-bs2)/bt if bt>0 else 0.

    last=df.iloc[-1]
    bid=float(last.get("Best.Bid",0) or 0); ask=float(last.get("Best.Ask",0) or 0)
    bsz=float(last.get("Bid.Size",0) or 0); asz=float(last.get("Ask.Size",0) or 0)
    mid=(bid+ask)/2.; den=bsz+asz
    mp=(bid*asz+ask*bsz)/den if den>0 else mid
    spr=ask-bid

    l10=rec.tail(10); ab=0
    if len(l10)>=5:
        s2b=float(l10[l10["Trade.Type"]==-1]["Trade.Volume"].sum())
        b2a=float(l10[l10["Trade.Type"]==1]["Trade.Volume"].sum())
        pr=float(l10["Trade.Price"].max()-l10["Trade.Price"].min())
        if s2b>b2a*1.5 and pr<=0.005 and bsz>asz*1.3: ab=1
        elif b2a>s2b*1.5 and pr<=0.005 and asz>bsz*1.3: ab=-1

    ps=float(ohlc_candles[0]["open"]) if ohlc_candles else None

    vt=0
    if len(rec)>=30:
        t3=len(rec)//3
        v1=float(rec.iloc[:t3]["Trade.Volume"].sum())
        v2=float(rec.iloc[t3:2*t3]["Trade.Volume"].sum())
        v3=float(rec.iloc[2*t3:]["Trade.Volume"].sum())
        vt=1 if v3>v2>v1 else(-1 if v3<v2<v1 else 0)

    # Volume profile (20 buckets)
    pmn=float(rec["Trade.Price"].min()); pmx=float(rec["Trade.Price"].max())
    rng=pmx-pmn; vp=[]
    if rng>0:
        bk=rng/20
        for i in range(20):
            lo=pmn+i*bk; hi=lo+bk
            m=(rec["Trade.Price"]>=lo)&(rec["Trade.Price"]<hi); bkt=rec[m]
            bvol=float(bkt[bkt["Trade.Type"]==1]["Trade.Volume"].sum())
            svol=float(bkt[bkt["Trade.Type"]==-1]["Trade.Volume"].sum())
            vp.append({"price":round((lo+hi)/2,6),"buy":round(bvol,1),"sell":round(svol,1)})
    poc=max(vp,key=lambda x:x["buy"]+x["sell"])["price"] if vp else lp

    # Full tape (last 200 trades)
    tape=[]
    for _,row in df.tail(200).iterrows():
        tape.append({
            "price": round(float(row["Trade.Price"]),6),
            "vol":   int(row["Trade.Volume"]),
            "side":  int(row["Trade.Type"]),
            "ts":    int(row.get("Timestamp",0) or 0),
        })

    def pv(x,r): d=x-r; return 1 if d>0.001 else(-1 if d<-0.001 else 0)

    return {
        "last_price":  round(lp,6),    "vwap":         round(vw,6),
        "vwap_dev":    round(lp-vw,6), "cum_delta":    round(cd,1),
        "ofi":         round(ofi,4),   "delta_slope":  round(ds,4),
        "divergence":  int(div),        "block_buy":    round(bb2,1),
        "block_sell":  round(bs2,1),   "block_dr":     round(bdr,4),
        "n_blocks":    int(len(blk)),  "absorption":   int(ab),
        "bid":         round(bid,6),   "ask":          round(ask,6),
        "mid":         round(mid,6),   "microprice":   round(mp,6),
        "mp_vs_mid":   round(mp-mid,6),"spread":       round(spr,6),
        "bid_sz":      round(bsz,1),   "ask_sz":       round(asz,1),
        "buy_vol_30":  round(bv,1),    "sell_vol_30":  round(sv,1),
        "vol_trend":   int(vt),
        "prior_settle":round(ps,6) if ps else None,
        "price_vs_vwap":   pv(lp,vw),
        "price_vs_settle": pv(lp,ps) if ps else 0,
        "vol_profile": vp, "poc": round(poc,6), "tape": tape,
        "block_threshold": round(p95,1),
    }

# ─── Scoring ──────────────────────────────────────────────────────────────────
def calc_score(feat, ind, sup=False):
    if not feat: return {"score":0,"max":19,"label":"NO DATA","breakdown":{}}
    sc=0; bd={}

    ofi=feat.get("ofi",0)
    if   ofi> 0.20: sc+=2; bd["OFI"]=f"+2 ({ofi:+.3f})"
    elif ofi> 0.08: sc+=1; bd["OFI"]=f"+1 ({ofi:+.3f})"
    elif ofi<-0.20: sc-=2; bd["OFI"]=f"-2 ({ofi:+.3f})"
    elif ofi<-0.08: sc-=1; bd["OFI"]=f"-1 ({ofi:+.3f})"
    else:           bd["OFI"]=f" 0 ({ofi:+.3f})"

    ds=feat.get("delta_slope",0); thr=max(abs(ds)*0.3,1.0)
    if   ds> thr: sc+=2; bd["Δ Slope"]=f"+2 ({ds:+.2f})"
    elif ds>  0:  sc+=1; bd["Δ Slope"]=f"+1 ({ds:+.2f})"
    elif ds<-thr: sc-=2; bd["Δ Slope"]=f"-2 ({ds:+.2f})"
    elif ds<  0:  sc-=1; bd["Δ Slope"]=f"-1 ({ds:+.2f})"
    else:         bd["Δ Slope"]=f" 0 ({ds:+.2f})"

    div=feat.get("divergence",0)
    if   div== 1: sc+=1;  bd["Divergence"]="+1 (confirm)"
    elif div==-1: sc-=2;  bd["Divergence"]="-2 (diverge)"
    else:                  bd["Divergence"]=" 0"

    bdr=feat.get("block_dr",0); nb=feat.get("n_blocks",0)
    if nb==0: bd["Block Flow"]=" 0 (none)"
    elif bdr> 0.30: sc+=2; bd["Block Flow"]=f"+2 ({bdr:+.3f})"
    elif bdr> 0.10: sc+=1; bd["Block Flow"]=f"+1 ({bdr:+.3f})"
    elif bdr<-0.30: sc-=2; bd["Block Flow"]=f"-2 ({bdr:+.3f})"
    elif bdr<-0.10: sc-=1; bd["Block Flow"]=f"-1 ({bdr:+.3f})"
    else:            bd["Block Flow"]=f" 0 ({bdr:+.3f})"

    ab=feat.get("absorption",0)
    if   ab== 1: sc+=1; bd["Absorption"]="+1 (bid holding)"
    elif ab==-1: sc-=1; bd["Absorption"]="-1 (ask holding)"
    else:               bd["Absorption"]=" 0"

    mp=feat.get("mp_vs_mid",0)
    if   mp> 0.001: sc+=1; bd["Microprice"]=f"+1 ({mp:+.5f})"
    elif mp<-0.001: sc-=1; bd["Microprice"]=f"-1 ({mp:+.5f})"
    else:                   bd["Microprice"]=f" 0 ({mp:+.5f})"

    pvw=feat.get("price_vs_vwap",0); sc+=pvw
    bd["vs VWAP"]=f"{pvw:+d} ({feat.get('vwap_dev',0):+.5f})"

    pvs=feat.get("price_vs_settle",0); sc+=pvs
    bd["vs Settle"]=f"{pvs:+d}"

    vt=feat.get("vol_trend",0); sc+=vt
    bd["Vol Trend"]=f"{vt:+d}"

    if ind:
        def lv(a):
            if not a: return None
            for v in reversed(a):
                if v is not None: return v
            return None
        e9=lv(ind.get("ema9",[])); e20=lv(ind.get("ema20",[]))
        mc=lv(ind.get("macd",[])); sg=lv(ind.get("macd_sig",[]))
        rs=lv(ind.get("rsi",[]))
        if e9 and e20:
            if e9>e20: sc+=1; bd["EMA Cross"]="+1 (9 > 20)"
            else:      sc-=1; bd["EMA Cross"]="-1 (9 < 20)"
        if mc and sg:
            if mc>sg: sc+=1; bd["MACD"]="+1 (bullish)"
            else:     sc-=1; bd["MACD"]="-1 (bearish)"
        if rs is not None:
            if   rs>60: sc+=1; bd["RSI"]=f"+1 ({rs:.0f})"
            elif rs<40: sc-=1; bd["RSI"]=f"-1 ({rs:.0f})"
            else:              bd["RSI"]=f" 0 ({rs:.0f})"

    sp=feat.get("spread",0)
    if sp>0.005: sc=int(sc*0.5); bd["Spread"]=f"WIDE ({sp:.4f}) → ½"
    else: bd["Spread"]=f"OK ({sp:.4f})"

    if sup: sc=0; bd["Session"]="SUPPRESSED (open/close)"

    if   sc>= 8: lbl="STRONG BUY"
    elif sc>= 4: lbl="BUY BIAS"
    elif sc<=-8: lbl="STRONG SELL"
    elif sc<=-4: lbl="SELL BIAS"
    else:        lbl="NEUTRAL"

    return {"score":sc,"max":19,"label":lbl,"breakdown":bd}

def is_suppressed():
    n=datetime.utcnow()-timedelta(hours=6); h,m=n.hour,n.minute
    mo=(h-17)*60+m if h>=17 else (h+7)*60+m
    if h<16: mc=(16-h-1)*60+(60-m)
    elif h==16: mc=60-m
    else: mc=(24-h+16)*60-m
    return mo<5 or mc<15

# ─── Routes ───────────────────────────────────────────────────────────────────
@app.get("/")
def root(): return FileResponse(os.path.join(HERE, "index.html"))

@app.get("/charts.js")
def serve_charts(): return FileResponse(os.path.join(HERE, "charts.js"))

@app.get("/app.js")
def serve_app(): return FileResponse(os.path.join(HERE, "app.js"))

@app.get("/api/instruments")
def api_instruments():
    return {"outrights":OUTRIGHT_ALL,"outright_tas":OUTRIGHT_TAS,
            "spreads":SPREADS,"sr3":SR3,"all":ALL_INST,"labels":LABELS,
            "intervals":["1M","5M","30M","1H","4H","1D"]}

@app.get("/api/ohlc")
def api_ohlc(instruments:str=Query(...), interval:str=Query("1M")):
    inst=[i.strip() for i in instruments.split(",") if i.strip()]
    iv=interval.upper()
    key=f"ohlc:{','.join(sorted(inst))}:{iv}"
    raw=cached(key, lambda: fetch_ohlc(inst,iv), ttl=5)
    out={}
    for p,candles in (raw or {}).items():
        out[p]={"candles":candles,"indicators":calc_indicators(candles),"label":LABELS.get(p,p)}
    return out

@app.get("/api/signals")
def api_signals(products:str=Query(...), interval:str=Query("1M")):
    prods=[p.strip() for p in products.split(",") if p.strip()]
    sup=is_suppressed(); iv=interval.upper()
    ok=f"ohlc:{','.join(sorted(prods))}:{iv}"
    od=cached(ok, lambda: fetch_ohlc(prods,iv), ttl=5)
    tk=f"tas:{','.join(sorted(prods))}"
    td=cached(tk, lambda: fetch_tas(prods), ttl=8)
    out={}
    for p in prods:
        candles=(od or {}).get(p,[])
        tas=(td or {}).get(p,[])
        ind=calc_indicators(candles)
        fl=calc_flow(tas,candles)
        sg=calc_score(fl,ind,sup)
        out[p]={"label":LABELS.get(p,p),"flow":fl,"ohlc_ind":ind,"signal":sg,"suppressed":sup}
    return out

@app.get("/api/curve")
def api_curve(interval:str=Query("1M")):
    iv=interval.upper()
    key=f"curve:{iv}"
    raw=cached(key, lambda: fetch_ohlc(OUTRIGHT_ALL,iv), ttl=5)
    return [{"instrument":i,"label":LABELS.get(i,i),
             "price":(raw or {}).get(i,[None])[-1]["close"] if (raw or {}).get(i) else None}
            for i in OUTRIGHT_ALL]

if __name__=="__main__":
    import uvicorn
    print("→  http://localhost:8765")
    uvicorn.run(app, host="0.0.0.0", port=8765, log_level="warning")