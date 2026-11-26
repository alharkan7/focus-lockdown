package com.focus.signalbrowser

import android.content.ContentValues
import android.content.Context
import android.database.sqlite.SQLiteDatabase
import android.database.sqlite.SQLiteOpenHelper

data class CachedVerdict(
    val itemId: String,
    val platform: String,
    val allow: Boolean,
    val topic: String,
    val relevanceProb: Double,
)

class VerdictCache(context: Context) : SQLiteOpenHelper(context, DB_NAME, null, DB_VERSION) {

    override fun onCreate(db: SQLiteDatabase) {
        db.execSQL(
            """
            CREATE TABLE verdict_cache (
                item_id TEXT PRIMARY KEY,
                platform TEXT NOT NULL,
                allow INTEGER NOT NULL,
                topic TEXT,
                relevance_prob REAL,
                created_at INTEGER NOT NULL
            )
            """.trimIndent()
        )
        db.execSQL("CREATE INDEX idx_verdict_created_at ON verdict_cache(created_at)")
    }

    override fun onUpgrade(db: SQLiteDatabase, oldVersion: Int, newVersion: Int) {
        db.execSQL("DROP TABLE IF EXISTS verdict_cache")
        onCreate(db)
    }

    @Synchronized
    fun getBatch(ids: List<String>): Map<String, CachedVerdict> {
        if (ids.isEmpty()) return emptyMap()
        val result = mutableMapOf<String, CachedVerdict>()
        val placeholders = ids.joinToString(",") { "?" }
        val db = readableDatabase
        db.rawQuery(
            "SELECT item_id, platform, allow, topic, relevance_prob FROM verdict_cache WHERE item_id IN ($placeholders)",
            ids.toTypedArray()
        ).use { cursor ->
            while (cursor.moveToNext()) {
                val id = cursor.getString(0)
                result[id] = CachedVerdict(
                    itemId = id,
                    platform = cursor.getString(1),
                    allow = cursor.getInt(2) == 1,
                    topic = cursor.getString(3) ?: "Other",
                    relevanceProb = cursor.getDouble(4),
                )
            }
        }
        return result
    }

    @Synchronized
    fun put(verdict: CachedVerdict) {
        val values = ContentValues().apply {
            put("item_id", verdict.itemId)
            put("platform", verdict.platform)
            put("allow", if (verdict.allow) 1 else 0)
            put("topic", verdict.topic)
            put("relevance_prob", verdict.relevanceProb)
            put("created_at", System.currentTimeMillis())
        }
        writableDatabase.insertWithOnConflict("verdict_cache", null, values, SQLiteDatabase.CONFLICT_REPLACE)
    }

    @Synchronized
    fun pruneOlderThanDays(days: Int = 30) {
        val cutoff = System.currentTimeMillis() - days * 24L * 60L * 60L * 1000L
        writableDatabase.delete("verdict_cache", "created_at < ?", arrayOf(cutoff.toString()))
    }

    @Synchronized
    fun clearAll() {
        writableDatabase.delete("verdict_cache", null, null)
    }

    companion object {
        private const val DB_NAME = "signal_verdicts.db"
        private const val DB_VERSION = 1
    }
}
