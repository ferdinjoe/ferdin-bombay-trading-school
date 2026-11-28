# Does an unstandardised log-PRICE target give the validation curve a real valley?
# With standardised RETURNS the best answer is "predict zero", so val loss bottoms at
# epoch 1-2 and only rises - the epoch selector can never sit in a valley.
# A log-price target has to learn persistence first, which should dip the curve.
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
FEAT = ["ret_1", "ret_3", "ret_5", "ret_10", "vol_10", "vol_20", "vol_regime",
        "atr_pct", "hl_range", "gap", "close_loc", "sma_ratio_5_20", "sma_ratio_20_50",
        "close_z_50", "rsi_14", "vol_z", "dow", "month"]
N_STEPS, HORIZONS = 60, [1, 5, 21]

x = prices.copy()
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
x["day_of_week"] = pd.Series(x.index.day_of_week, index=x.index).astype(float)
x["month"] = pd.Series(x.index.month, index=x.index).astype(float)
FEAT = [f.replace("dow", "day_of_week") for f in FEAT]
feat = x
print("bars", len(feat), "| finite rows", int(feat[FEAT].notna().all(axis=1).sum()))

arr = feat[FEAT].to_numpy(float)
logc = np.log(feat["close"].to_numpy(float))
X, Ylvl = [], []
for p in range(N_STEPS - 1, len(arr) - max(HORIZONS)):
    w = arr[p - N_STEPS + 1: p + 1]
    if np.isfinite(w).all():
        X.append(w)
        Ylvl.append([logc[p + hh] for hh in HORIZONS])
X, Ylvl = np.asarray(X), np.asarray(Ylvl)
n_tr, n_va = int(len(X) * 0.70), int(len(X) * 0.85)


def run(name, yscale, lr, huber):
    fx = StandardScaler().fit(X[:n_tr].reshape(-1, X.shape[2]))

    def sx(a):
        return fx.transform(a.reshape(-1, X.shape[2])).reshape(a.shape)

    ys = None if yscale == "raw" else StandardScaler().fit(Ylvl[:n_tr])
    ytr = Ylvl[:n_tr] if ys is None else ys.transform(Ylvl[:n_tr])
    yva = Ylvl[n_tr:n_va] if ys is None else ys.transform(Ylvl[n_tr:n_va])
    keras.utils.set_random_seed(7)
    inp = keras.Input(shape=(N_STEPS, X.shape[2]))
    z = keras.layers.LSTM(96, return_sequences=True)(inp)
    z = keras.layers.Dropout(0.2)(z)
    z = keras.layers.LSTM(48)(z)
    z = keras.layers.Dropout(0.2)(z)
    z = keras.layers.Dense(24, activation="relu")(z)
    m = keras.Model(inp, keras.layers.Dense(3)(z))
    m.compile(optimizer=keras.optimizers.Adam(learning_rate=lr),
              loss=keras.losses.Huber(delta=huber) if huber else "mse")
    m.fit(sx(X[:n_tr]), ytr, batch_size=64, epochs=40, shuffle=False, verbose=0,
          validation_data=(sx(X[n_tr:n_va]), yva))
    v = np.asarray(m.history.history["val_loss"])
    amin = int(v.argmin())
    print("%-34s argmin=%2d | first %.4f -> min %.4f -> last %.4f | valley: %s"
          % (name, amin + 1, v[0], v[amin], v[-1],
             "REAL" if 3 <= amin <= 35 and v[0] > v[amin] * 1.05 and v[-1] > v[amin] * 1.02 else "no"))
    print("   ", " ".join("%.3f" % q for q in v[::4]))


run("raw log price, huber d=1", "raw", 1e-3, 1.0)
run("raw log price, mse", "raw", 1e-3, None)
