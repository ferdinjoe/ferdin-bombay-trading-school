# Fallback experiment if log-price targets also fail to produce a valley: is the model
# simply too big for 1876 samples? 73k parameters with dropout 0.2 and lr 2e-3 memorises
# before it generalises, which shows up as a validation curve that only ever rises.
# Shrinking capacity should let the curve descend for a while first.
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
        "close_z_50", "rsi_14", "vol_z", "day_of_week", "month"]
N_STEPS, HORIZONS, EPOCHS = 60, [1, 5, 21], 80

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

arr = x[FEAT].to_numpy(float)
close = x["close"].to_numpy(float)
X, Y = [], []
for p in range(N_STEPS - 1, len(arr) - max(HORIZONS)):
    w = arr[p - N_STEPS + 1: p + 1]
    if np.isfinite(w).all():
        X.append(w)
        Y.append([math.log(close[p + hh] / close[p]) for hh in HORIZONS])
X, Y = np.asarray(X), np.asarray(Y)
n_tr, n_va = int(len(X) * 0.70), int(len(X) * 0.85)
fx = StandardScaler().fit(X[:n_tr].reshape(-1, X.shape[2]))
fy = StandardScaler().fit(Y[:n_tr])


def sx(a):
    return fx.transform(a.reshape(-1, X.shape[2])).reshape(a.shape)


def run(name, units, drop, lr, wd):
    reg = keras.layers.L2(1e-4) if wd else None
    keras.utils.set_random_seed(7)
    inp = keras.Input(shape=(N_STEPS, X.shape[2]))
    z = keras.layers.LSTM(units[0], return_sequences=True,
                          kernel_regularizer=reg)(inp)
    z = keras.layers.Dropout(drop)(z)
    z = keras.layers.LSTM(units[1], kernel_regularizer=reg)(z)
    z = keras.layers.Dropout(drop)(z)
    z = keras.layers.Dense(16, activation="relu", kernel_regularizer=reg)(z)
    m = keras.Model(inp, keras.layers.Dense(3)(z))
    m.compile(optimizer=keras.optimizers.Adam(learning_rate=lr), loss=keras.losses.Huber(delta=1.0))
    m.fit(sx(X[:n_tr]), fy.transform(Y[:n_tr]), batch_size=64, epochs=EPOCHS, shuffle=False, verbose=0,
          validation_data=(sx(X[n_tr:n_va]), fy.transform(Y[n_tr:n_va])))
    v = np.asarray(m.history.history["val_loss"])
    tr_ = np.asarray(m.history.history["loss"])
    a = int(v.argmin())
    print("%-30s params=%6d | argmin=%2d/%d | %.4f -> %.4f -> %.4f | valley %s"
          % (name, m.count_params(), a + 1, EPOCHS, v[0], v[a], v[-1],
             "REAL" if 3 <= a <= EPOCHS - 5 and v[0] > v[a] * 1.03 else "no"))
    print("     val:", " ".join("%.3f" % q for q in v[::8]))
    print("     trn:", " ".join("%.3f" % q for q in tr_[::8]))


run("32/16 drop .4 lr 1e-3", (32, 16), 0.4, 1e-3, False)
run("32/16 drop .5 lr 5e-4 +L2", (32, 16), 0.5, 5e-4, True)
run("16/8 drop .5 lr 5e-4", (16, 8), 0.5, 5e-4, True)
