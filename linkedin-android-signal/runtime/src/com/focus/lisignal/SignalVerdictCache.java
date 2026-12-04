package com.focus.lisignal;

import android.content.ContentValues;
import android.content.Context;
import android.content.SharedPreferences;
import android.database.Cursor;
import android.database.sqlite.SQLiteDatabase;
import android.database.sqlite.SQLiteOpenHelper;
import android.util.Log;

import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;

final class SignalVerdictCache {
    private static final String TAG = "LiSignalFilter";
    private static final String DB_NAME = "li_signal_verdicts.db";
    private static final int DB_VERSION = 1;
    private static final String PREFS_NAME = "li_signal_meta";
    private static final String KEY_CONFIG_HASH = "config_hash";
    private static final long TTL_MS = 30L * 24L * 60L * 60L * 1000L;

    static final class CachedVerdict {
        final boolean allow;
        final String topic;

        CachedVerdict(boolean allow, String topic) {
            this.allow = allow;
            this.topic = topic != null ? topic : "";
        }
    }

    private final ConcurrentHashMap<String, CachedVerdict> memory = new ConcurrentHashMap<>();
    private volatile DbHelper dbHelper;
    private volatile boolean initialized;

    void ensureInitialized(Context context) {
        if (initialized || context == null) return;
        synchronized (this) {
            if (initialized) return;
            try {
                Context appCtx = context.getApplicationContext();
                if (appCtx == null) appCtx = context;
                dbHelper = new DbHelper(appCtx);

                SharedPreferences prefs = appCtx.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE);
                String prevHash = prefs.getString(KEY_CONFIG_HASH, null);
                SQLiteDatabase db = dbHelper.getWritableDatabase();
                if (!SignalConfig.CONFIG_HASH.equals(prevHash)) {
                    db.delete("verdict_cache", null, null);
                    prefs.edit().putString(KEY_CONFIG_HASH, SignalConfig.CONFIG_HASH).apply();
                    Log.i(TAG, "Rubric changed; cleared SQLite verdict cache (hash=" + SignalConfig.CONFIG_HASH + ")");
                } else {
                    long cutoff = System.currentTimeMillis() - TTL_MS;
                    db.delete("verdict_cache", "created_at < ?", new String[]{String.valueOf(cutoff)});
                    loadAllIntoMemory(db);
                }
                initialized = true;
            } catch (Throwable t) {
                Log.w(TAG, "Cache init failed (falling back to in-memory cache): " + t.getMessage());
                initialized = true;
            }
        }
    }

    private void loadAllIntoMemory(SQLiteDatabase db) {
        try (Cursor c = db.query(
                "verdict_cache",
                new String[]{"item_id", "allow", "topic"},
                null,
                null,
                null,
                null,
                "created_at DESC",
                "5000"
        )) {
            int count = 0;
            while (c.moveToNext()) {
                String id = c.getString(0);
                boolean allow = c.getInt(1) != 0;
                String topic = c.getString(2);
                if (id != null) {
                    memory.put(id, new CachedVerdict(allow, topic));
                    count++;
                }
            }
            Log.i(TAG, "Loaded " + count + " cached verdicts into L1 memory");
        } catch (Throwable t) {
            Log.w(TAG, "Failed preloading verdict cache: " + t.getMessage());
        }
    }

    CachedVerdict get(String itemId) {
        if (itemId == null) return null;
        return memory.get(itemId);
    }

    void putBatch(Map<String, SignalClassifierClient.Verdict> verdicts) {
        if (verdicts == null || verdicts.isEmpty()) return;
        long now = System.currentTimeMillis();
        for (Map.Entry<String, SignalClassifierClient.Verdict> e : verdicts.entrySet()) {
            SignalClassifierClient.Verdict v = e.getValue();
            if (v != null && v.persistable) {
                memory.put(e.getKey(), new CachedVerdict(v.allow, v.topic));
            }
        }
        DbHelper helper = dbHelper;
        if (helper == null) return;
        synchronized (this) {
            SQLiteDatabase db = null;
            try {
                db = helper.getWritableDatabase();
                db.beginTransaction();
                for (Map.Entry<String, SignalClassifierClient.Verdict> e : verdicts.entrySet()) {
                    SignalClassifierClient.Verdict v = e.getValue();
                    if (v == null || !v.persistable) continue;
                    ContentValues cv = new ContentValues();
                    cv.put("item_id", e.getKey());
                    cv.put("allow", v.allow ? 1 : 0);
                    cv.put("topic", v.topic);
                    cv.put("relevance_prob", v.relevanceProb);
                    cv.put("created_at", now);
                    db.insertWithOnConflict("verdict_cache", null, cv, SQLiteDatabase.CONFLICT_REPLACE);
                }
                db.setTransactionSuccessful();
            } catch (Throwable t) {
                Log.w(TAG, "SQLite batch persist failed: " + t.getMessage());
            } finally {
                if (db != null) {
                    try {
                        db.endTransaction();
                    } catch (Throwable ignored) {
                    }
                }
            }
        }
    }

    private static final class DbHelper extends SQLiteOpenHelper {
        DbHelper(Context context) {
            super(context, DB_NAME, null, DB_VERSION);
        }

        @Override
        public void onCreate(SQLiteDatabase db) {
            db.execSQL(
                    "CREATE TABLE IF NOT EXISTS verdict_cache ("
                            + "item_id TEXT PRIMARY KEY, "
                            + "allow INTEGER NOT NULL, "
                            + "topic TEXT, "
                            + "relevance_prob REAL, "
                            + "created_at INTEGER NOT NULL)"
            );
        }

        @Override
        public void onUpgrade(SQLiteDatabase db, int oldVersion, int newVersion) {
            db.execSQL("DROP TABLE IF EXISTS verdict_cache");
            onCreate(db);
        }
    }
}
