# Which target gives a real interior minimum on the validation curve:
# next-horizon RETURNS (what the notebook trains today) or next-horizon LOG PRICE?
# Uses the prices CSV the notebook already saved, so no network and no refit variance.
import math
import os

import numpy as np
import pandas as pd
from sklearn.preprocessing import StandardScaler
from tensorflow import keras

HERE = os.path.dirname(os.path.abspath(__file__))
prices = pd.read_csv(os.path.join(HERE, "..", "artifacts", "RELIANCE_NS_prices.csv"),
                     index_col=0, parse_dates=True)
prices.index = pd.to_datetime(prices.index).tz_localize(None)
print("bars", len(prices), prices.index[0].date(), prices.index[-1].date())

FEAT = ["ret_1", "ret_3", "ret_5", "ret_10", "vol_10", "vol_20", "vol_regime",
        "atr_pct", "hl_range", "gap", "close_loc", "sma_ratio_5_20", "sma_ratio_20_50",
        "close_z_50", "rsi_14", "vol_z", "dow", "month"]
N_STEPS, HORIZONS = 60, [1, 5, 21]


def build_features(d):
    x = d.copy()
    c, o, h, l, v = x["close"], x["open"], x["high"], x["low"], x["volume"]
    lc = c.shift(1)
    x["ret_1"] = np.log(c / lc)
    x["ret_3"] = np.log(c / c.shift(3))
    x["ret_5"] = np.log(c / c.shift(5))
    x["ret_10"] = np.log(c / c.shift(10))
    x["vol_10"] = x["ret_1"].rolling(10).std()
    x["vol_20"] = x["ret_1"].rolling(20).std()
    x["vol_regime"] = x["vol_10"] / x["vol_20"]
    tr = pd.concat([h - l, (h - lc).abs(), (l - lc).abs()], axis=1).max(axis=1)
    x["atr_14"] = tr.ewm(alpha=1 / 14, adjust=False).mean()
    x["atr_pct"] = x["atr_14"] / c
    x["hl_range"] = (h - l) / c
    x["gap"] = (o - lc) / lc
    x["close_loc"] = (c - l) / (h - l).replace(0, np.nan)
    sma5, sma20, sma50 = c.rolling(5).mean(), c.rolling(20).mean(), c.rolling(50).mean()
    x["sma_ratio_5_20"] = sma5 / sma20 - 1
    x["sma_ratio_20_50"] = sma20 / sma50 - 1
    x["close_z_50"] = (c - sma50) / c.rolling(50).std().replace(0, np.nan)
    diff = c - lc
    ru = diff.clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    rd = (-diff).clip(lower=0).ewm(alpha=1 / 14, adjust=False).mean()
    x["rsi_14"] = 100 - 100 / (1 + ru / rd.replace(0, np.nan))
    x["vol_z"] = (v - v.rolling(20).mean()) / v.rolling(20).std().replace(0, np.nan)
    x["dow"] = pd.Series(x.index.dayofweek, index=x.index).astype(float)
    x["month"] = pd.Series(x.index.month, index=x.index).astype(float)
    return x


feat = build_features(prices)
arr = feat[FEAT].to_numpy(float)
logc = np.log(feat["close"].to_numpy(float))
X, Yret, Ylvl = [], [], []
for p in range(N_STEPS - 1, len(arr) - max(HORIZONS)):
    w = arr[p - N_STEPS + 1: p + 1]
    if not np.isfinite(w).all():
        continue
    X.append(w)
    Yret.append([math.log(feat["close"].to_numpy(float)[p + hh] / feat["close"].to_numpy(float)[p]) for hh in HORIZONS])
    Ylvl.append([logc[p + hh] for hh in HORIZONS])
X, Yret, Ylvl = np.asarray(X), np.asarray(Yret), np.asarray(Ylvl)
n_tr = int(len(X) * 0.70)
n_va = int(len(X) * 0.85)
print("X", X.shape, "train", n_tr, "val", n_va - n_tr, "test", len(X) - n_va)


def run(name, Y, lr):
    fx = StandardScaler().fit(X[:n_tr].reshape(-1, X.shape[2]))
    fy = StandardScaler().fit(Y[:n_tr])

    def sx(a):
        return fx.transform(a.reshape(-1, X.shape[2])).reshape(a.shape)

    keras.utils.set_random_seed(7)
    inp = keras.Input(shape=(N_STEPS, X.shape[2]))
    z = keras.layers.LSTM(96, return_sequences=True)(inp)
    z = keras.layers.Dropout(0.2)(z)
    z = keras.layers.LSTM(48)(z)
    z = keras.layers.Dropout(0.2)(z)
    z = keras.layers.Dense(24, activation="relu")(z)
    out = keras.layers.Dense(3)(z)
    m = keras.Model(inp, out)
    m.compile(optimizer=keras.optimizers.Adam(learning_rate=lr), loss=keras.losses.Huber(delta=1.0))
    m.fit(sx(X[:n_tr]), fy.transform(Y[:n_tr]), batch_size=64, epochs=60, shuffle=False,
          validation_data=(sx(X[n_tr:n_va]), fy.transform(Y[n_tr:n_va])), verbose=0)
    h = pd.DataFrame(m.history.history)
    v = h["val_loss"].to_numpy()
    amin = int(v.argmin()) + 1
    lo_ = v[:10].mean()
    mid = v[max(0, amin - 3):amin + 4].mean()
    print("%-22s val argmin=%3d/60 | val start %.4f -> min %.4f -> end %.4f | dip %.1f%% | U-shaped: %s"
          % (name, amin, lo_, v[amin], v[-1], 100 * (lo_ / mid - 1),
             "YES" if (lo_ / mid - 1) > 0.002 and v[-1] > v[amin] * 1.001 else "no"))
    print("   curve:", " ".join("%.3f" % q for q in v[::6]))


run("returns, lr 2e-3", Yret, 2e-3)
run("returns, lr 1e-3", Yret, 1e-3)
run("log price, lr 2e-3", Ylvl, 2e-3)
run("log price, lr 1e-3", Ylvl, 1e-3)
